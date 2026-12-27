import { type Actor, actorOf, AttemptNumber, boardCard, CommandId, inboxItemOf, JOB_LIMITS, type JobId, kickKey, RepoFullName, type RunStatus, SandboxId, SnapshotId, type TaskName, type TaskStarter } from "@factory/core";
import { attemptStream, type Claimed, claimJob, commandIdOf, commandStream, createDatabase, type Database, type Db, type Intent, jobStream, loadBoardRow, loadPrHandoff, loadTurnProgress, readStream, recordIntent, recordPrResult, recordTurnFact, schema, seedRepo, submitIntent, type TurnFact } from "@factory/db";
import { seatMember } from "@factory/db/testing";
import { migrate } from "@factory/db/migrate";
import { prReader, supersededMarker } from "@factory/github";
import { describeDb, FakeGitHub, freshDatabase, NO_LIMIT, started, type Started, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { COMMAND_CRASH_POINTS, type CommandCrashHook, type CommandCrashPoint, commandKillAt, noCommandCrash, parseCommandKill } from "./command/crash";
import { type CommandDeps, type CommandExec, type CommandStop, RunCommandInput, runCommand } from "./command/run-command";
import { advanceJob } from "./job/advance-job";
import { JOB_CRASH_POINTS, type JobCrashHook, type JobCrashPoint, jobCrashAt, noJobCrash } from "./job/crash";
import type { JobDeps } from "./job/deps";
import { sourceLinks } from "./sources/links";

const PHASE_2_JOB_POINTS = ["after-dispatch", "after-revive-pr", "after-release", "after-cancel-run", "after-control-upload", "after-github-merge", "after-revert-created"] as const satisfies readonly JobCrashPoint[];

type Phase3JobPoint = Exclude<JobCrashPoint, (typeof PHASE_2_JOB_POINTS)[number]>;
type CommandKill = Exclude<CommandCrashPoint, "after-output-commit"> | "after-output-commit@seq3";
type Phase3CrashPoint = Phase3JobPoint | CommandKill | "between-close-and-open-attempt" | "deploy-mid-run-command";
type Phase3Intent = Exclude<Intent["kind"], "retry_pr" | "answer" | "approve_merge" | "retry_revert" | "steer" | "interrupt" | "stop">;

const OWNER = { actor: actorOf("owner"), role: "owner" } as const;
const ALICE = { actor: actorOf("alice"), role: "member" } as const;
const HEAD = "d".repeat(40);
const sandboxId = SandboxId.parse("sbx-crash1");
const repo = RepoFullName.parse("acme/web");
const LINES = [1, 2, 3, 4, 5].map((n) => `line ${n}\n`);

class Crashed extends Error {
  override readonly name = "Crashed";
}

async function sigkillThrowsCrashed<T>(body: () => Promise<T>): Promise<T> {
  const kill = spyOn(process, "kill").mockImplementation(() => {
    throw new Crashed("SIGKILL");
  });
  const quiet = spyOn(console, "error").mockImplementation(() => {});
  try {
    return await body();
  } finally {
    kill.mockRestore();
    quiet.mockRestore();
  }
}

function fakeQueue() {
  const runs = new Map<string, string>();
  const starts: { task: TaskName; key: string; runId: string }[] = [];
  const dead = new Set<string>();
  const stops: CommandId[] = [];
  const stop: CommandStop = async (_sandbox, id) => void stops.push(id);
  const tasks: TaskStarter = {
    async start(task, _args, key) {
      if (!runs.has(key)) runs.set(key, `trn-${runs.size + 1}`);
      const runId = runs.get(key)!;
      starts.push({ task, key, runId });
      return { runId };
    },
    status: async (runId): Promise<RunStatus> => (dead.has(runId) ? "failed" : "running"),
    cancel: async () => "canceled" as const,
  };
  return { tasks, starts, dead, stops, stop, runOf: (key: string) => runs.get(key) };
}

type Queue = ReturnType<typeof fakeQueue>;

interface World {
  c: Started<Claimed>;
  github: FakeGitHub;
  queue: Queue;
  deps: JobDeps;
}

describeDb("the Phase 3 crash suite", () => {
  let database: TestDatabase;
  let pg: Database;
  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 8);
    await seedRepo(pg.db, RepoFullName.parse("acme/web"));
    for (const member of ["alice", "bob"]) await seatMember(pg.db, actorOf(member));
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  const attached: TurnFact[] = [
    { kind: "sandbox_reserved", name: "fx-crash", recipeHash: null, baseBranch: "main" },
    { kind: "sandbox_attached", name: "fx-crash", sandboxId, snapshotId: SnapshotId.parse("snp-crash1"), credential: "proxy" },
    { kind: "workspace_prepared", path: "/workspace/crash", baseSha: "e".repeat(40), mode: "clone" },
    { kind: "turn_started", runId: "trn-turn", sandboxId, deadline: new Date(Date.now() + 3_600_000), credential: "proxy" },
    { kind: "turn_ended", outcome: "done", lastSeq: 0, costUsd: 1.5 },
    { kind: "pr_dispatched", requestSeq: null, runId: "trn-pr-1", generation: 1 },
  ];

  const jobDeps = (github: FakeGitHub, queue: Queue): JobDeps => ({
    db: pg.db,
    runId: "trn-advance-1",
    tasks: queue.tasks,
    stopCommand: queue.stop,
    maxRunning: NO_LIMIT,
    keptSandboxMs: JOB_LIMITS.keptSandboxMs,
    llmSettleMs: 0,
    sandboxes: { terminate: async () => {} },
    deliverControl: async () => {},
    followTurn: async () => {},
    publicUrl: async () => null,
    prReader: async () => prReader({ appId: github.appId, privateKey: github.privateKey }, github.fetch),
    links: sourceLinks(pg.db, { github: async () => prReader({ appId: github.appId, privateKey: github.privateKey }, github.fetch), linear: async () => null }),
    crash: noJobCrash,
    clock: () => new Date(),
    sleep: async () => {},
    log: () => {},
  });

  async function atPr(): Promise<World> {
    const c: Started<Claimed> = await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Create hello.txt", repo, claimedBy: "owner" }, NO_LIMIT).then(started);
    for (const fact of attached) expect(await recordTurnFact(pg.db, await loadTurnProgress(pg.db, c.turn), fact)).toBe("recorded");
    await recordPrResult(pg.db, await loadPrHandoff(pg.db, { job: c.job, attempt: c.attempt, turn: c.turn, requestSeq: null }), { kind: "opened", number: 1, url: "https://github.com/acme/web/pull/1", headSha: HEAD }, "trn-pr-1");
    const github = new FakeGitHub();
    github.seedRepo(repo, { "README.md": "hi\n" });
    github.refs.set(`${repo}#factory/pr-1`, HEAD);
    github.pulls.push({ repo, number: 1, head: "factory/pr-1", base: "main", title: "Create hello.txt", body: "", state: "open", merged: null, draft: false, mergeable: true, author: github.bot.name });
    github.checkRuns.set(HEAD, [{ id: 3, name: "test", status: "completed", conclusion: "success", app: "github-actions" }]);
    github.rules = { required: ["test"] };
    const queue = fakeQueue();
    const deps = jobDeps(github, queue);
    await advanceJob(deps, { job: c.job });
    return { c, github, queue, deps };
  }

  async function stopped(): Promise<World> {
    const world = await atPr();
    expect(await recordIntent(pg.db, OWNER, world.c.job, { kind: "stop", requestId: randomUUID(), reason: "owner" })).toMatchObject({ ok: true });
    await advanceJob(world.deps, { job: world.c.job });
    expect(await jobRow(world.c.job)).toMatchObject({ stage: "failed", attempt: 1 });
    return world;
  }

  const jobRow = async (job: JobId) => (await pg.db.select().from(schema.jobs).where(eq(schema.jobs.id, job)))[0]!;
  const facts = async (job: JobId, stream: "job" | AttemptNumber, type: string) => (await readStream(pg.db, stream === "job" ? jobStream(job) : attemptStream(job, stream))).filter((e) => e.type === type);
  const retry = (job: JobId) => recordIntent(pg.db, OWNER, job, { kind: "retry_job", from: AttemptNumber.parse(1), note: "Use the v2 API.", requestId: randomUUID(), reason: "owner" });
  const later = (deps: JobDeps): JobDeps => ({ ...deps, clock: () => new Date(Date.now() + 10 * 60_000) });
  const markersOf = (body: string) => body.match(/<!-- factory:[^ ]+ -->/g) ?? [];
  const countBy = (items: readonly string[]) => [...items.reduce((counts, item) => counts.set(item, (counts.get(item) ?? 0) + 1), new Map<string, number>())];

  async function expectNoDuplicates({ c, github, queue }: World) {
    const { attempt } = await jobRow(c.job);
    for (let n = 1; n <= attempt; n++) expect(await facts(c.job, AttemptNumber.parse(n), "attempt.started"), `attempt ${n} started exactly once`).toHaveLength(1);
    for (const [head, count] of countBy(github.pulls.filter((p) => p.repo === repo).map((p) => p.head))) expect(count, `one PR on ${head}`).toBe(1);
    for (const [marker, count] of countBy(github.comments.flatMap((cm) => markersOf(cm.body).map((m) => `#${cm.number} ${m}`)))) expect(count, `one comment for ${marker}`).toBe(1);
    const puts = github.calls.filter((call) => call.method === "PUT" && /\/pulls\/\d+\/merge$/.test(call.path)).map((call) => call.path);
    for (const [path, count] of countBy(puts)) expect(count, `at most one merge PUT to ${path}`).toBe(1);

    for (let n = 1; n <= attempt; n++) {
      const at = AttemptNumber.parse(n);
      for (const requested of await facts(c.job, at, "command.requested")) {
        const id = CommandId.parse((requested.payload as { id: string }).id);
        const of = async (type: string) => (await facts(c.job, at, type)).filter((e) => (e.payload as { id: string }).id === id);
        expect(queue.starts.filter((s) => s.task === "runCommand" && s.key.includes(id)), `command ${id} started its run exactly once`).toHaveLength(1);
        expect((await of("command.started")).length, "at most one command.started").toBeLessThanOrEqual(1);
        expect((await of("command.ended")).length, "at most one command.ended").toBeLessThanOrEqual(1);
        const seqs = (await readStream(pg.db, commandStream(c.job, at, id))).map((e) => (e.payload as { seq: number }).seq);
        expect(seqs, "output seqs strictly increase from 0 with no repeat").toEqual(seqs.map((_, i) => i));
      }
    }
  }

  async function dispatchedCommand(world: World) {
    const requestId = randomUUID();
    expect(await recordIntent(pg.db, OWNER, world.c.job, { kind: "run_command", text: "for i in 1 2 3 4 5; do echo line $i; sleep 1; done", requestId })).toMatchObject({ ok: true });
    const id = commandIdOf(world.c.job, world.c.attempt, requestId);
    expect(await advanceJob(world.deps, { job: world.c.job }), "the reactor dispatches the command").toMatchObject({ waiting: "command" });
    return { id, input: RunCommandInput.parse({ job: world.c.job, attempt: world.c.attempt, id }), runId: world.queue.runOf(`runCommand:${id}:1`)! };
  }

  function printing(holdBeforeThirdLine?: Promise<void>) {
    const execs: string[] = [];
    const exec: CommandExec = async (_sandbox, command, onData) => {
      execs.push(command.text);
      for (const [i, line] of LINES.entries()) {
        if (i === 2 && holdBeforeThirdLine) await holdBeforeThirdLine;
        await Bun.sleep(600);
        onData("stdout", line);
      }
      return 0;
    };
    return { exec, execs };
  }

  const commandDeps = (world: World, exec: CommandExec, crash: CommandCrashHook = noCommandCrash): CommandDeps => ({ db: pg.db, tasks: world.queue.tasks, exec, stop: world.queue.stop, crash, clock: () => new Date(), log: () => {} });

  const ended = async (world: World) => (await facts(world.c.job, world.c.attempt, "command.ended")).map((e) => e.payload);
  const chunks = async (world: World, id: CommandId) => (await readStream(pg.db, commandStream(world.c.job, world.c.attempt, id))).map((e) => (e.payload as { text: string }).text);

  async function killedCommand(kill: CommandKill, stored: number): Promise<World> {
    const world = await stopped();
    const { id, input, runId } = await dispatchedCommand(world);
    const { exec, execs } = printing();
    await expect(sigkillThrowsCrashed(() => runCommand(commandDeps(world, exec, commandKillAt(parseCommandKill(kill))), input))).rejects.toBeInstanceOf(Crashed);
    expect(execs, "the exec ran only if the kill came after it").toHaveLength(kill === "before-exec" ? 0 : 1);
    expect(await ended(world), "the dead run wrote no end").toEqual([]);

    world.queue.dead.add(runId);
    await advanceJob(world.deps, { job: world.c.job });
    await advanceJob(world.deps, { job: world.c.job });
    expect(await ended(world), "the reactor ends it lost once").toEqual([{ id, outcome: "lost", exit_code: null, bytes: 0, truncated: false }]);
    expect(new Set(world.queue.stops), "the command, and only it, was stopped in its sandbox before lost released the box").toEqual(new Set([id]));
    expect(await chunks(world, id), "the stored chunks stay").toEqual(LINES.slice(0, stored));
    return world;
  }

  const ROWS: Record<Phase3CrashPoint, () => Promise<World>> = {
    "after-source-note": async () => {
      const github = new FakeGitHub();
      github.seedRepo(repo, { "README.md": "hi\n" });
      github.seedIssue(repo, 4242);
      const c: Started<Claimed> = await claimJob(pg.db, { source: "github", externalId: `${repo}#4242`, task: "Fix the login bug", repo, claimedBy: "owner" }, NO_LIMIT).then(started);
      const queue = fakeQueue();
      const deps = jobDeps(github, queue);
      await expect(sigkillThrowsCrashed(() => advanceJob({ ...deps, crash: jobCrashAt("after-source-note") }, { job: c.job }))).rejects.toBeInstanceOf(Crashed);
      const onIssue = () => github.comments.filter((cm) => cm.number === 4242);
      expect(onIssue(), "the claim note reached the issue before the kill").toHaveLength(1);
      await advanceJob(later(deps), { job: c.job });
      await advanceJob(later(deps), { job: c.job });
      expect(onIssue(), "the replay edits the note it already wrote").toHaveLength(1);
      expect(await facts(c.job, "job", "effect.finished"), "the note is recorded once").toHaveLength(1);
      return { c, github, queue, deps };
    },
    "after-source-mark": async () => {
      const github = new FakeGitHub();
      github.seedRepo(repo, { "README.md": "hi\n" });
      const issue = github.seedIssue(repo, 4343);
      const c: Started<Claimed> = await claimJob(pg.db, { source: "github", externalId: `${repo}#4343`, task: "Fix the login bug", repo, claimedBy: "owner" }, NO_LIMIT).then(started);
      for (const fact of [...attached.slice(0, 4), { kind: "turn_ended", outcome: "failed_agent", lastSeq: 0, costUsd: null } satisfies TurnFact]) expect(await recordTurnFact(pg.db, await loadTurnProgress(pg.db, c.turn), fact)).toBe("recorded");
      const queue = fakeQueue();
      const deps = jobDeps(github, queue);
      const kill = jobCrashAt("after-source-mark");
      let marks = 0;
      const atFailureMark: JobCrashHook = (at) => (at === "after-source-mark" && ++marks === 2 ? kill(at) : undefined);
      await expect(sigkillThrowsCrashed(() => advanceJob({ ...deps, crash: atFailureMark }, { job: c.job })), "the claim's mark comes first and changes nothing on GitHub").rejects.toBeInstanceOf(Crashed);
      expect(issue.labels, "the failure's mark reached the issue before the kill").toEqual(["factory-failed"]);
      const labelWrites = () => github.writes().filter((call) => call.path.includes("/issues/4343/labels"));
      expect(labelWrites()).toHaveLength(2);
      await advanceJob(later(deps), { job: c.job });
      await advanceJob(later(deps), { job: c.job });
      expect(github.comments.filter((cm) => cm.number === 4343), "the claim and the failure, each once").toHaveLength(2);
      expect(labelWrites(), "the replay reads the issue and writes no label again").toHaveLength(2);
      expect(issue.labels).toEqual(["factory-failed"]);
      expect(await facts(c.job, "job", "effect.finished"), "both notes are recorded once").toHaveLength(2);
      return { c, github, queue, deps };
    },
    "after-close-comment": async () => {
      const world = await stopped();
      const { c, github, deps } = world;
      expect(await retry(c.job)).toMatchObject({ ok: true });
      await expect(sigkillThrowsCrashed(() => advanceJob({ ...deps, crash: jobCrashAt("after-close-comment") }, { job: c.job }))).rejects.toBeInstanceOf(Crashed);
      expect(github.comments.filter((cm) => cm.body.includes(supersededMarker(c.job))), "the superseded comment is posted").toHaveLength(1);
      expect(github.pulls[0]?.state, "the PR is still open").toBe("open");
      await advanceJob(later(deps), { job: c.job });
      await advanceJob(later(deps), { job: c.job });
      expect(github.pulls[0]?.state, "the rerun closes it").toBe("closed");
      expect(github.calls.filter((call) => call.method === "PATCH" && call.path.endsWith("/pulls/1")), "closed once").toHaveLength(1);
      expect(await jobRow(c.job)).toMatchObject({ stage: "queued", attempt: 2 });
      return world;
    },
    "between-close-and-open-attempt": async () => {
      const world = await stopped();
      const { c, github, deps } = world;
      expect(await retry(c.job)).toMatchObject({ ok: true });
      const dying = {
        ...deps,
        log: (msg: string, fields?: Record<string, unknown>) => {
          if (msg === "reactor finished an effect" && fields?.op === "close_pr") throw new Crashed("killed after the close");
        },
      };
      await expect(advanceJob(dying, { job: c.job })).rejects.toBeInstanceOf(Crashed);
      expect(github.pulls[0]?.state).toBe("closed");
      expect(await jobRow(c.job), "attempt 2 is not open yet").toMatchObject({ stage: "failed", attempt: 1 });
      await advanceJob(deps, { job: c.job });
      await advanceJob(deps, { job: c.job });
      expect(github.calls.filter((call) => call.method === "PATCH" && call.path.endsWith("/pulls/1")), "no second PATCH").toHaveLength(1);
      expect(await jobRow(c.job)).toMatchObject({ stage: "queued", attempt: 2 });
      return world;
    },
    "before-github-merge": async () => {
      const world = await atPr();
      const { c, github, deps } = world;
      expect(await recordIntent(pg.db, OWNER, c.job, { kind: "approve_merge", headSha: HEAD, requestId: randomUUID() })).toMatchObject({ ok: true });
      await expect(sigkillThrowsCrashed(() => advanceJob({ ...deps, crash: jobCrashAt("before-github-merge") }, { job: c.job }))).rejects.toBeInstanceOf(Crashed);
      expect(github.merges, "no PUT reached GitHub").toHaveLength(0);
      expect((await facts(c.job, "job", "effect.started")).filter((e) => (e.payload as { args: { op: string } }).args.op === "merge_pr"), "the merge effect started").toHaveLength(1);
      expect(await recordIntent(pg.db, ALICE, c.job, { kind: "take_over", displaces: null, requestId: randomUUID() }), "a take over is refused while merging").toEqual({ ok: false, refusal: "merging" });
      await advanceJob(deps, { job: c.job });
      await advanceJob(deps, { job: c.job });
      expect(github.merges, "the rerun merges once").toHaveLength(1);
      expect(await facts(c.job, "job", "merge.recorded")).toHaveLength(1);
      expect(await jobRow(c.job)).toMatchObject({ stage: "merged", merging: null });
      return world;
    },
    "before-exec": () => killedCommand("before-exec", 0),
    "after-output-commit@seq3": () => killedCommand("after-output-commit@seq3", 3),
    "after-exit": () => killedCommand("after-exit", LINES.length),
    "deploy-mid-run-command": async () => {
      const world = await stopped();
      const { id, input, runId } = await dispatchedCommand(world);
      let release = () => {};
      const { exec } = printing(new Promise<void>((resolve) => (release = resolve)));
      const old = runCommand(commandDeps(world, exec), input);
      while ((await chunks(world, id)).length < 2) await Bun.sleep(50);
      world.queue.dead.add(runId);
      await advanceJob(world.deps, { job: world.c.job });
      expect(await ended(world), "a deploy took the run: the reactor ends it lost").toEqual([{ id, outcome: "lost", exit_code: null, bytes: 0, truncated: false }]);
      expect(new Set(world.queue.stops), "the reactor stopped the command before it recorded lost").toEqual(new Set([id]));
      release();
      await old;
      await advanceJob(world.deps, { job: world.c.job });
      expect(await ended(world), "the old code's late end does not write a second").toHaveLength(1);
      expect((await chunks(world, id)).slice(0, 2), "the chunks stored before the deploy stay first").toEqual(LINES.slice(0, 2));
      return world;
    },
  };

  interface WebCase {
    me: Actor;
    prepare: () => Promise<World>;
    intent: (world: World) => Promise<Intent>;
    again?: (intent: Intent) => Intent;
    settled: (world: World, intent: Intent) => Promise<void>;
  }

  const held = async () => {
    const world = await atPr();
    expect(await recordIntent(pg.db, ALICE, world.c.job, { kind: "take_over", displaces: null, requestId: randomUUID() })).toMatchObject({ ok: true });
    return world;
  };

  const WEB: Record<Phase3Intent, WebCase> = {
    retry_job: {
      me: OWNER,
      prepare: stopped,
      intent: async () => ({ kind: "retry_job", from: AttemptNumber.parse(1), note: "Use the v2 API.", requestId: randomUUID(), reason: "owner" }),
      settled: async ({ c, github }) => {
        expect(await facts(c.job, "job", "attempt.retry_requested"), "one retry request").toHaveLength(1);
        expect(github.pulls[0]?.state).toBe("closed");
        expect(await jobRow(c.job)).toMatchObject({ stage: "queued", attempt: 2 });
      },
    },
    take_over: {
      me: ALICE,
      prepare: atPr,
      intent: async () => ({ kind: "take_over", displaces: null, requestId: randomUUID() }),
      settled: async ({ c, github }) => {
        expect(await facts(c.job, "job", "driver.changed"), "one take over").toHaveLength(1);
        expect(await jobRow(c.job)).toMatchObject({ stage: "pr", driver: ALICE.actor });
        expect(github.merges, "nothing merges while held").toHaveLength(0);
      },
    },
    hand_back: {
      me: ALICE,
      prepare: held,
      intent: async () => ({ kind: "hand_back", note: "Use the v2 API.", requestId: randomUUID(), reason: "owner" }),
      settled: async ({ c }) => {
        expect((await facts(c.job, "job", "driver.changed")).map((e) => (e.payload as { how: string }).how), "one hand back").toEqual(["take_over", "hand_back"]);
        expect(await facts(c.job, "job", "control.requested"), "one steer").toHaveLength(1);
        expect(await jobRow(c.job)).toMatchObject({ driver: null });
        const turns = (await facts(c.job, c.attempt, "turn.requested")).map((e) => (e.payload as { cause?: { kind: string } }).cause?.kind ?? "start");
        expect(turns, "the steer gets one turn").toEqual(["start", expect.not.stringMatching(/^start$/)]);
      },
    },
    dismiss: {
      me: OWNER,
      prepare: stopped,
      intent: async ({ c }) => ({ kind: "dismiss", itemKey: boardCard((await loadBoardRow(pg.db, c.job))!).acts.dismissible!, requestId: randomUUID() }),
      again: (intent) => (intent.kind === "dismiss" ? { ...intent, requestId: randomUUID() } : intent),
      settled: async ({ c }) => {
        expect(await facts(c.job, "job", "attention.dismissed"), "one dismissal").toHaveLength(1);
        expect(inboxItemOf(boardCard((await loadBoardRow(pg.db, c.job))!), new Date()), "the item is hidden").toBeNull();
      },
    },
    run_command: {
      me: OWNER,
      prepare: stopped,
      intent: async () => ({ kind: "run_command", text: "bun test", requestId: randomUUID() }),
      settled: async (world, intent) => {
        const { c } = world;
        expect(await facts(c.job, c.attempt, "command.requested"), "one command").toHaveLength(1);
        const id = commandIdOf(c.job, c.attempt, (intent as { requestId: string }).requestId);
        expect(await runCommand(commandDeps(world, printing().exec), RunCommandInput.parse({ job: c.job, attempt: c.attempt, id }))).toMatchObject({ outcome: "ok" });
        await advanceJob(world.deps, { job: c.job });
        expect(await ended(world)).toMatchObject([{ id, outcome: "ok" }]);
      },
    },
  };

  async function kicked(world: World, from: number) {
    const keys = new Set(world.queue.starts.slice(from).filter((s) => s.task === "advanceJob").map((s) => s.key));
    for (const _ of keys) await advanceJob(world.deps, { job: world.c.job });
    return keys;
  }

  const dyingBeforeCommit = (db: Db): Db =>
    new Proxy(db, {
      get: (target, property, receiver) =>
        property === "transaction"
          ? (body: (tx: unknown) => Promise<unknown>) =>
              target.transaction(async (tx) => {
                await body(tx);
                throw new Crashed("the Web Service died inside the transaction");
              })
          : Reflect.get(target, property, receiver),
    });

  const tasksOf = (world: World) => async () => world.queue.tasks;
  const streamsOf = async (job: JobId) => [...(await readStream(pg.db, jobStream(job))), ...(await readStream(pg.db, attemptStream(job, AttemptNumber.parse((await jobRow(job)).attempt))))].length;

  describe("each crash point, rerun to convergence", () => {
    test("every Phase 3 crash point has a row", () => {
      const rows = Object.keys(ROWS);
      for (const point of JOB_CRASH_POINTS.filter((p) => !(PHASE_2_JOB_POINTS as readonly string[]).includes(p))) expect(rows, point).toContain(point);
      for (const point of COMMAND_CRASH_POINTS) expect(rows.some((row) => row === point || row.startsWith(`${point}@`)), point).toBe(true);
    });

    test.each(Object.entries(ROWS))("%s", async (_, row) => {
      await expectNoDuplicates(await row());
    });
  });

  describe("the Web Service dies around a Phase 3 intent", () => {
    test.each(Object.entries(WEB))("%s: after the commit and before the reply, the browser presses again", async (_, web) => {
      const world = await web.prepare();
      const intent = await web.intent(world);
      const from = world.queue.starts.length;
      expect(await submitIntent(pg.db, tasksOf(world), web.me, world.c.job, intent), "the first press commits; its reply is lost").toMatchObject({ ok: true, kicked: true });
      const again = (web.again ?? ((i) => i))(intent);
      expect(await submitIntent(pg.db, tasksOf(world), web.me, world.c.job, again), "the second press answers ok").toMatchObject({ ok: true, kicked: true });
      const keys = await kicked(world, from);
      const requestIds = new Set([intent, again].map((i) => (i as { requestId: string }).requestId));
      expect([...keys], "one kick per press id, so the queue starts one run for a repeated press").toEqual([...requestIds].map((id) => kickKey(world.c.job, { cause: "intent", id })));
      await advanceJob(world.deps, { job: world.c.job });
      await web.settled(world, intent);
      await expectNoDuplicates(world);
    });

    test.each(Object.entries(WEB))("%s: inside the transaction, nothing commits and the next press records it once", async (_, web) => {
      const world = await web.prepare();
      const intent = await web.intent(world);
      const before = await streamsOf(world.c.job);
      const from = world.queue.starts.length;
      await expect(submitIntent(dyingBeforeCommit(pg.db), tasksOf(world), web.me, world.c.job, intent)).rejects.toBeInstanceOf(Crashed);
      expect(await streamsOf(world.c.job), "the rolled-back press wrote nothing").toBe(before);
      expect(world.queue.starts.length, "and kicked nothing").toBe(from);
      expect(await submitIntent(pg.db, tasksOf(world), web.me, world.c.job, intent)).toMatchObject({ ok: true, kicked: true });
      await kicked(world, from);
      await advanceJob(world.deps, { job: world.c.job });
      await web.settled(world, intent);
      await expectNoDuplicates(world);
    });
  });
});
