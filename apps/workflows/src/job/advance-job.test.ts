import { actorOf, agentQuestionId, checksKey, GITHUB_READS, type Recipe, type RecipeHash, JOB_LIMITS, RepoFullName, reportMoveId, type RunStatus, SandboxId, SnapshotId, type TaskName, type TaskStarter, type TurnId } from "@factory/core";
import { appendTurnLines, type Claimed, claimJob, commandIdOf, insertEvents, endLostTurn, jobsAhead, jobsWaitingForSlot, kickWaitingJobs, createDatabase, moveStage, type Database, dispatchTurn, loadPrHandoff, loadTurnProgress, otherLiveJobs, attemptStream, readStream, recordIntent, recordPrResult, recordRecipeRead, recordTurnFact, recipeHashOf, schema, seedRepo, type TurnFact } from "@factory/db";
import { migrate } from "@factory/db/migrate";
import type { ControlMessage } from "@factory/driver/host";
import { type ParsedLine, prOpened, turnRequested } from "@factory/events";
import { prReader } from "@factory/github";
import { describeDb, FakeGitHub, freshDatabase, NO_LIMIT, started, type Started, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { advanceJob } from "./advance-job";
import { noJobCrash } from "./crash";
import type { JobDeps } from "./deps";
import { moveStageNow } from "@factory/db/testing";
import { sourceLinks } from "../sources/links";

const OWNER = { actor: actorOf("owner"), role: "owner" } as const;

const sandboxId = SandboxId.parse("sbx-reactor1");

function fakeRender(status: (runId: string) => RunStatus = () => "failed"): TaskStarter & { starts: { task: TaskName; key: string }[]; cancels: string[] } {
  const runs = new Map<string, string>();
  const starts: { task: TaskName; key: string }[] = [];
  const cancels: string[] = [];
  return {
    starts,
    cancels,
    async start(task, _args, key) {
      starts.push({ task, key });
      await Bun.sleep(5);
      if (!runs.has(key)) runs.set(key, `trn-${runs.size + 1}`);
      return { runId: runs.get(key)! };
    },
    status: async (runId) => status(runId),
    cancel: async (runId) => (cancels.push(runId), "canceled" as const),
  };
}

describeDb("advanceJob against Postgres", () => {
  let database: TestDatabase;
  let pg: Database;
  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 8);
    await seedRepo(pg.db, RepoFullName.parse("acme/web"));
    const foreign = await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Left waiting by another test", repo: RepoFullName.parse("acme/web"), claimedBy: "owner" }, 0);
    expect(foreign.turn, "every test here shares the queue with an older job it did not create").toBeNull();
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  function deps(tasks = fakeRender(), prReader: JobDeps["prReader"] = async () => null) {
    const terminated: SandboxId[] = [];
    const delivered: { turn: TurnId; message: ControlMessage }[] = [];
    const d: JobDeps = {
      db: pg.db,
      runId: "trn-reactor",
      tasks,
      maxRunning: NO_LIMIT,
      keptSandboxMs: 0,
      llmSettleMs: 0,
      sandboxes: { terminate: async (id) => void terminated.push(id) },
      deliverControl: async (_sandbox, turn, message) => void delivered.push({ turn, message }),
      stopCommand: async () => {},
      followTurn: async () => {},
      publicUrl: async () => null,
      prReader,
      links: sourceLinks(pg.db, { github: prReader, linear: async () => null }),
      crash: noJobCrash,
      clock: () => new Date(),
      sleep: async () => {},
      log: () => {},
    };
    return { deps: d, tasks, terminated, delivered };
  }

  const claim = () => claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Create hello.txt", repo: RepoFullName.parse("acme/web"), claimedBy: "owner" }, NO_LIMIT).then(started);

  async function record(turn: TurnId, facts: TurnFact[]) {
    for (const fact of facts) expect(await recordTurnFact(pg.db, await loadTurnProgress(pg.db, turn), fact)).toBe("recorded");
  }

  const attached: TurnFact[] = [
    { kind: "sandbox_reserved", name: "fx-reactor", recipeHash: null, baseBranch: "main" },
    { kind: "sandbox_attached", name: "fx-reactor", sandboxId, snapshotId: SnapshotId.parse("snp-reactor1"), credential: "proxy" },
    { kind: "workspace_prepared", path: "/workspace/reactor", baseSha: "e".repeat(40), mode: "clone" },
    { kind: "turn_started", runId: "trn-turn", sandboxId, deadline: new Date(Date.now() + 3_600_000), credential: "proxy" },
  ];

  const jobFacts = async (c: Started<Claimed>, type: string) => (await readStream(pg.db, `job:${c.job}`)).filter((e) => e.type === type);
  const attemptFacts = async (c: Started<Claimed>, type: string) => (await readStream(pg.db, `attempt:${c.job}#1`)).filter((e) => e.type === type);

  test("two reactors kicked at once for a stopped job release its sandbox once and both wait settled", async () => {
    const c = await claim();
    await record(c.turn, [...attached, { kind: "turn_ended", outcome: "cancelled", lastSeq: 0, costUsd: null }]);
    const { deps: d, terminated } = deps();
    expect(await Promise.all([advanceJob(d, { job: c.job }), advanceJob(d, { job: c.job })])).toMatchObject([{ waiting: "settled" }, { waiting: "settled" }]);
    expect(new Set(terminated)).toEqual(new Set([sandboxId]));
    expect(await jobFacts(c, "sandbox.released")).toHaveLength(1);
    const [wake] = await pg.db.select().from(schema.jobWakes).where(eq(schema.jobWakes.job, c.job));
    expect(wake?.wakeAt).toBeNull();
  });

  test.each(["failed_agent", "cancelled"] as const)("a job whose turn ended %s keeps its sandbox and schedules its release at stage_at + 3 days", async (outcome) => {
    const c = await claim();
    await record(c.turn, [...attached, { kind: "turn_ended", outcome, lastSeq: 0, costUsd: null }]);
    const { deps: base, terminated } = deps();
    const d = { ...base, keptSandboxMs: JOB_LIMITS.keptSandboxMs };
    expect(await advanceJob(d, { job: c.job })).toMatchObject({ waiting: "kept_sandbox" });
    expect(terminated).toEqual([]);
    const [job] = await pg.db.select({ stageAt: schema.jobs.stageAt }).from(schema.jobs).where(eq(schema.jobs.id, c.job));
    const [wake] = await pg.db.select().from(schema.jobWakes).where(eq(schema.jobWakes.job, c.job));
    expect(wake?.wakeAt?.getTime()).toBe((job?.stageAt.getTime() ?? 0) + JOB_LIMITS.keptSandboxMs);
  });

  test("two kicks of a job whose pending turn has no dispatch start one runTurn run", async () => {
    const c = await claim();
    const { deps: d, tasks } = deps();
    expect(await Promise.all([advanceJob(d, { job: c.job }), advanceJob(d, { job: c.job })])).toMatchObject([{ waiting: "turn" }, { waiting: "turn" }]);
    expect(new Set(tasks.starts.map((s) => s.key))).toEqual(new Set([`runTurn:${c.turn}:1`]));
    expect(await attemptFacts(c, "turn.dispatched")).toHaveLength(1);
  });

  test("two Retry PR presses give one openPr run, generation 2, and a later kick starts nothing", async () => {
    const c = await claim();
    await record(c.turn, [...attached, { kind: "turn_ended", outcome: "done", lastSeq: 0, costUsd: null }, { kind: "pr_dispatched", requestSeq: null, runId: "trn-pr-1", generation: 1 }]);
    await recordPrResult(pg.db, await loadPrHandoff(pg.db, { job: c.job, attempt: c.attempt, turn: c.turn, requestSeq: null }), { kind: "failed", reason: "not_installed", detail: "install" }, "trn-pr-1");
    for (const requestId of ["r1", "r2"]) expect(await recordIntent(pg.db, OWNER, c.job, { kind: "retry_pr", turn: c.turn, requestId })).toMatchObject({ ok: true });

    const { deps: d, tasks } = deps();
    expect(await advanceJob(d, { job: c.job })).toMatchObject({ waiting: "settled" });
    expect(await advanceJob(d, { job: c.job })).toMatchObject({ waiting: "settled", steps: 0 });
    expect(tasks.starts.map((s) => s.key)).toEqual([`openPr:${c.turn}:2`]);
    expect((await attemptFacts(c, "pr.dispatched")).map((e) => (e.payload as { generation?: number }).generation ?? 1)).toEqual([1, 2]);
  });

  test("a queued job's reactor waits 30 s for a slot while every slot is taken, then requests turn 1 and dispatches it once one frees", async () => {
    const holder = await claim();
    const queued = await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Wait for a slot", repo: RepoFullName.parse("acme/web"), claimedBy: "owner" }, await otherLiveJobs(pg.db, null));
    expect(queued.turn).toBeNull();
    const max = await jobsAhead(pg.db, queued.job);

    const now = new Date();
    const { deps: full, tasks } = deps();
    expect(await advanceJob({ ...full, maxRunning: max, clock: () => now }, { job: queued.job })).toMatchObject({ waiting: "slot" });
    const [wake] = await pg.db.select().from(schema.jobWakes).where(eq(schema.jobWakes.job, queued.job));
    expect(wake?.wakeAt?.getTime()).toBe(now.getTime() + JOB_LIMITS.slotPollMs);
    expect(tasks.starts).toEqual([]);

    await record(holder.turn, [...attached, { kind: "turn_ended", outcome: "failed_agent", lastSeq: 0, costUsd: null }]);
    expect(await advanceJob({ ...full, maxRunning: max }, { job: queued.job })).toMatchObject({ waiting: "turn" });
    const [turn] = await pg.db.select({ id: schema.turns.id, n: schema.turns.n, prompt: schema.turns.prompt }).from(schema.turns).where(eq(schema.turns.job, queued.job));
    expect(turn).toMatchObject({ n: 1, prompt: "Wait for a slot" });
    expect(tasks.starts.map((s) => s.key)).toEqual([`runTurn:${turn?.id}:1`]);
  });

  test("a cancelled run is revived as the next generation once its turn is 2 min silent, and generation 5's loss fails the job turn_failed", async () => {
    const c = await claim();
    const cancelled = new Set(["trn-1"]);
    const { deps: d, tasks } = deps(fakeRender((runId) => (cancelled.has(runId) ? "canceled" : "running")));
    await dispatchTurn(pg.db, tasks, c.turn);
    await record(c.turn, attached);
    const later = { ...d, keptSandboxMs: JOB_LIMITS.keptSandboxMs, clock: () => new Date(Date.now() + JOB_LIMITS.silentTurnMs + 60_000) };

    expect(await advanceJob(d, { job: c.job }), "a turn that just spoke is left alone").toMatchObject({ waiting: "turn", steps: 0 });
    expect(await advanceJob(later, { job: c.job })).toMatchObject({ waiting: "turn" });
    expect(tasks.starts.map((s) => s.key)).toEqual([`runTurn:${c.turn}:1`, `runTurn:${c.turn}:2`]);

    for (const generation of [3, 4, 5]) cancelled.add((await dispatchTurn(pg.db, tasks, c.turn, { generation })).runId);
    expect(await advanceJob(later, { job: c.job })).toMatchObject({ waiting: "kept_sandbox" });
    expect(tasks.starts.map((s) => s.key).filter((k) => k.startsWith("runTurn:")), "no generation 6").toHaveLength(5);
    expect((await attemptFacts(c, "turn.ended")).map((e) => (e.payload as { outcome: string }).outcome)).toEqual(["failed_lost"]);
    const [job] = await pg.db.select({ stage: schema.jobs.stage }).from(schema.jobs).where(eq(schema.jobs.id, c.job));
    expect(job?.stage).toBe("failed");
    expect((await jobFacts(c, "job.stage_changed")).map((e) => (e.payload as { cause: string }).cause)).toContain("turn_failed");
  });

  test("a run that reads over and then alive to the revival waits another silent window instead of reviving again", async () => {
    const c = await claim();
    let reads = 0;
    const { deps: d, tasks } = deps(fakeRender(() => (reads++ === 0 ? "canceled" : "running")));
    await dispatchTurn(pg.db, tasks, c.turn);
    await record(c.turn, attached);
    const now = new Date(Date.now() + JOB_LIMITS.silentTurnMs + 60_000);

    expect(await advanceJob({ ...d, clock: () => now }, { job: c.job })).toMatchObject({ waiting: "turn", steps: 2 });
    expect(reads, "one check_run, one read inside the revival").toBe(2);
    expect(tasks.starts.map((s) => s.key)).toEqual([`runTurn:${c.turn}:1`]);
    const [wake] = await pg.db.select().from(schema.jobWakes).where(eq(schema.jobWakes.job, c.job));
    expect(wake?.wakeAt?.getTime()).toBe(now.getTime() + JOB_LIMITS.silentTurnMs);
  });

  test("generation 5's loss after its driver finished ends the turn with the driver's outcome", async () => {
    const c = await claim();
    const { deps: d, tasks } = deps(fakeRender(() => "canceled"));
    for (const generation of [1, 2, 3, 4, 5]) await dispatchTurn(pg.db, tasks, c.turn, { generation });
    await record(c.turn, attached);
    const finished = { type: "driver.finished", payload: { stop: "end_turn", stopped_by: null, tokens: { input: 1, output: 2, cache_read: 0, cache_write: 0 }, error: null } } as const;
    await pg.db.transaction((tx) => appendTurnLines(tx, { job: c.job, turn: c.turn }, [{ kind: "event", seq: 1, event: finished }]));

    await advanceJob({ ...d, clock: () => new Date(Date.now() + JOB_LIMITS.silentTurnMs + 60_000) }, { job: c.job });
    expect((await attemptFacts(c, "turn.ended")).map((e) => (e.payload as { outcome: string }).outcome)).toEqual(["done"]);
    expect(tasks.starts.map((s) => s.key), "the done turn opens its PR as runTurn would").toContain(`openPr:${c.turn}`);
    expect(await attemptFacts(c, "pr.dispatched")).toHaveLength(1);
  });

  test("a done turn whose run died before it started openPr gets its PR from the reactor, once", async () => {
    const c = await claim();
    const { deps: d, tasks } = deps();
    await record(c.turn, [...attached, { kind: "turn_ended", outcome: "done", lastSeq: 0, costUsd: null }]);
    await Promise.all([advanceJob(d, { job: c.job }), advanceJob(d, { job: c.job })]);
    expect(new Set(tasks.starts.map((s) => s.key))).toEqual(new Set([`openPr:${c.turn}`]));
    expect(await attemptFacts(c, "pr.dispatched")).toHaveLength(1);
  });

  test("a dispatched command whose run is over ends lost and is never dispatched again", async () => {
    const c = await claim();
    await record(c.turn, [...attached, { kind: "turn_ended", outcome: "failed_agent", lastSeq: 0, costUsd: null }]);
    await pg.db.transaction((tx) => moveStageNow(tx, c.job, { stage: "failed", eventId: reportMoveId(c.turn, 1) }));
    const requestId = randomUUID();
    expect(await recordIntent(pg.db, OWNER, c.job, { kind: "run_command", text: "git status", requestId })).toMatchObject({ ok: true });
    const id = commandIdOf(c.job, c.attempt, requestId);
    const over = new Set<string>();
    const { deps: base, tasks } = deps(fakeRender((runId) => (over.has(runId) ? "failed" : "running")));
    const d = { ...base, keptSandboxMs: JOB_LIMITS.keptSandboxMs };

    expect(await advanceJob(d, { job: c.job })).toMatchObject({ waiting: "command" });
    const [run] = tasks.starts.filter((s) => s.task === "runCommand");
    expect(run?.key).toBe(`runCommand:${id}:1`);
    expect((await attemptFacts(c, "command.started")).map((e) => e.payload)).toEqual([{ id, run_id: "trn-1" }]);
    expect(await advanceJob(d, { job: c.job }), "a running command is waited on").toMatchObject({ waiting: "command" });

    over.add("trn-1");
    expect(await advanceJob(d, { job: c.job })).toMatchObject({ waiting: "kept_sandbox" });
    expect((await attemptFacts(c, "command.ended")).map((e) => e.payload)).toEqual([{ id, outcome: "lost", exit_code: null, bytes: 0, truncated: false }]);
    await advanceJob(d, { job: c.job });
    expect(tasks.starts.filter((s) => s.task === "runCommand").map((s) => s.key)).toEqual([`runCommand:${id}:1`]);
    expect(await attemptFacts(c, "command.ended")).toHaveLength(1);
  });

  test("a job the agent reported failed while its turn ran frees its slot once the run is over", async () => {
    const c = await claim();
    const { deps: d, tasks } = deps(fakeRender(() => "canceled"));
    await dispatchTurn(pg.db, tasks, c.turn);
    await record(c.turn, attached);
    await pg.db.transaction((tx) => moveStageNow(tx, c.job, { stage: "failed", eventId: reportMoveId(c.turn, 1) }));
    const live = await otherLiveJobs(pg.db, null);

    expect(await advanceJob({ ...d, clock: () => new Date(Date.now() + JOB_LIMITS.silentTurnMs + 60_000) }, { job: c.job })).toMatchObject({ waiting: "settled" });
    expect((await attemptFacts(c, "turn.ended")).map((e) => (e.payload as { outcome: string }).outcome)).toEqual(["failed_lost"]);
    expect(await otherLiveJobs(pg.db, null)).toBe(live - 1);
    expect(tasks.starts.map((s) => s.key).filter((k) => k.startsWith("runTurn:")), "a failed job's turn is not revived").toEqual([`runTurn:${c.turn}:1`]);
  });

  async function waitingJob() {
    const c = await claim();
    await record(c.turn, attached);
    const lines = [
      { kind: "event", seq: 1, event: { type: "session.ready", payload: { harness: "claude", harness_version: "1", session_id: "ses-ask", resumed: false, mode: "m" } } },
      { kind: "event", seq: 2, event: { type: "stage.reported", payload: { stage: "waiting", summary: "two names fit", question: { text: "Which name?", options: ["max_items", "limit"] } } } },
    ] satisfies ParsedLine[];
    await pg.db.transaction(async (tx) => {
      const rows = await appendTurnLines(tx, { job: c.job, turn: c.turn }, lines);
      await moveStage(tx, c.job, { stage: "waiting", at: rows.at(-1)!.createdAt, eventId: reportMoveId(c.turn, 2) });
    });
    await record(c.turn, [{ kind: "turn_ended", outcome: "done", lastSeq: 2, costUsd: null }]);
    const question = agentQuestionId(c.turn, 2);
    expect(await recordIntent(pg.db, OWNER, c.job, { kind: "answer", questionId: question, option: 1, text: "", requestId: randomUUID() })).toMatchObject({ ok: true });
    return { ...c, question };
  }

  const turnsOf = (job: string) => pg.db.select({ id: schema.turns.id, n: schema.turns.n, kind: schema.turns.kind, prompt: schema.turns.prompt }).from(schema.turns).where(eq(schema.turns.job, job));

  test("an answer requests one answer turn, moves waiting to queued with cause resume, freezes the session, and dispatches it once", async () => {
    const w = await waitingJob();
    const { deps: d, tasks } = deps();
    await Promise.all([advanceJob(d, { job: w.job }), advanceJob(d, { job: w.job })]);
    await advanceJob(d, { job: w.job });

    const turn2 = (await turnsOf(w.job)).find((t) => t.n === 2);
    expect(turn2).toMatchObject({ kind: "answer" });
    expect(turn2?.prompt).toContain("Answer: option 2 (limit).");
    expect((await turnsOf(w.job)).map((t) => t.n).sort()).toEqual([1, 2]);
    const requested = (await attemptFacts(w, "turn.requested")).at(-1)?.payload;
    expect(requested).toMatchObject({ n: 2, cause: { kind: "answer", question: w.question }, resume: { session_id: "ses-ask" } });
    const moves = (await jobFacts(w, "job.stage_changed")).map((e) => e.payload as { to: string; cause: string; move_id: string });
    expect(moves.at(-1)).toEqual(expect.objectContaining({ to: "queued", cause: "resume", move_id: `resume:${w.question}` }));
    expect(new Set(tasks.starts.map((s) => s.key).filter((k) => k.startsWith("runTurn:")))).toEqual(new Set([`runTurn:${turn2?.id}:1`]));
    expect(await attemptFacts(w, "turn.dispatched")).toHaveLength(1);
  });

  test("an answer recorded while the asking turn still runs is not kicked for a freed slot", async () => {
    const c = await claim();
    await record(c.turn, attached);
    const report = { kind: "event", seq: 1, event: { type: "stage.reported", payload: { stage: "waiting", summary: "two fit", question: { text: "Which?", options: ["a", "b"] } } } } satisfies ParsedLine;
    await pg.db.transaction(async (tx) => {
      const [row] = await appendTurnLines(tx, { job: c.job, turn: c.turn }, [report]);
      await moveStage(tx, c.job, { stage: "waiting", at: row!.createdAt, eventId: reportMoveId(c.turn, 1) });
    });
    expect(await recordIntent(pg.db, OWNER, c.job, { kind: "answer", questionId: agentQuestionId(c.turn, 1), option: 0, text: "", requestId: randomUUID() })).toMatchObject({ ok: true });
    expect(await jobsWaitingForSlot(pg.db, Number.MAX_SAFE_INTEGER)).not.toContain(c.job);
  });

  test("an answer while every slot is taken waits for a slot and requests no turn", async () => {
    const w = await waitingJob();
    const { deps: d, tasks } = deps();
    const max = await otherLiveJobs(pg.db, w.job);
    expect(await advanceJob({ ...d, maxRunning: max }, { job: w.job })).toMatchObject({ waiting: "slot" });
    expect(await turnsOf(w.job)).toHaveLength(1);
    expect(tasks.starts.filter((s) => s.key.startsWith("runTurn:"))).toEqual([]);
    expect(await jobsWaitingForSlot(pg.db, Number.MAX_SAFE_INTEGER), "a freed slot kicks the answered job, not only queued ones").toContain(w.job);
  });

  test("an answered job takes a freed slot ahead of an older queued new job, since it already ran in this attempt", async () => {
    const older = await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Queue before the answer", repo: RepoFullName.parse("acme/web"), claimedBy: "owner" }, await otherLiveJobs(pg.db, null));
    expect(older.turn).toBeNull();
    const w = await waitingJob();
    const holder = await claim();
    const queue = await jobsWaitingForSlot(pg.db, Number.MAX_SAFE_INTEGER);
    expect(queue).toContain(older.job);
    expect(queue.indexOf(w.job), "the answered job queues ahead of the older new job").toBeLessThan(queue.indexOf(older.job));
    expect(queue.indexOf(w.job)).toBeGreaterThanOrEqual(0);

    await record(holder.turn, [...attached, { kind: "turn_ended", outcome: "failed_agent", lastSeq: 0, costUsd: null }]);
    const max = (await otherLiveJobs(pg.db, null)) + queue.indexOf(w.job) + 1;
    const { deps: d, tasks } = deps();
    await kickWaitingJobs(pg.db, tasks, max, holder.turn);
    const kicked = tasks.starts.map((s) => s.key);
    expect(kicked).toContain(`advanceJob:${w.job}:slot:${holder.turn}`);
    expect(kicked).not.toContain(`advanceJob:${older.job}:slot:${holder.turn}`);

    expect(await advanceJob({ ...d, maxRunning: max }, { job: older.job }), "the older new job's own poll leaves the slot to the answered job").toMatchObject({ waiting: "slot" });
    expect(await advanceJob({ ...d, maxRunning: max }, { job: w.job })).toMatchObject({ waiting: "turn" });
    expect((await turnsOf(w.job)).map((t) => t.n).sort()).toEqual([1, 2]);
    expect(await turnsOf(older.job)).toEqual([]);
  });

  test("a lost turn the reactor ends hands its slot to the oldest waiting job", async () => {
    const c = await claim();
    const { deps: d, tasks } = deps(fakeRender(() => "canceled"));
    for (const generation of [1, 2, 3, 4, 5]) await dispatchTurn(pg.db, tasks, c.turn, { generation });
    await record(c.turn, attached);
    const live = await otherLiveJobs(pg.db, null);
    const waiter = await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Wait for the lost slot", repo: RepoFullName.parse("acme/web"), claimedBy: "owner" }, live);
    expect(waiter.turn).toBeNull();
    const max = live + (await jobsWaitingForSlot(pg.db, Number.MAX_SAFE_INTEGER)).indexOf(waiter.job);

    await advanceJob({ ...d, maxRunning: max, clock: () => new Date(Date.now() + JOB_LIMITS.silentTurnMs + 60_000) }, { job: c.job });
    expect((await attemptFacts(c, "turn.ended")).map((e) => (e.payload as { outcome: string }).outcome)).toEqual(["failed_lost"]);
    expect(tasks.starts.map((s) => s.key)).toContain(`advanceJob:${waiter.job}:slot:${c.turn}`);
  });

  async function retryingPr(c: Started<Claimed>) {
    await record(c.turn, [...attached, { kind: "turn_ended", outcome: "done", lastSeq: 0, costUsd: null }, { kind: "pr_dispatched", requestSeq: null, runId: "trn-pr-1", generation: 1 }]);
    await recordPrResult(pg.db, await loadPrHandoff(pg.db, { job: c.job, attempt: c.attempt, turn: c.turn, requestSeq: null }), { kind: "failed", reason: "not_installed", detail: "install" }, "trn-pr-1");
    expect(await recordIntent(pg.db, OWNER, c.job, { kind: "retry_pr", turn: c.turn, requestId: "r0" })).toMatchObject({ ok: true });
    const tasks = fakeRender((runId) => (runId === "trn-1" ? "running" : "failed"));
    expect(await advanceJob(deps(tasks).deps, { job: c.job })).toMatchObject({ waiting: "settled" });
    for (let i = 1; i <= 20; i++) expect(await recordIntent(pg.db, OWNER, c.job, { kind: "retry_pr", turn: c.turn, requestId: `r${i}` })).toMatchObject({ ok: true });
    return tasks;
  }

  test("twenty retry presses during a live retry cost one step and advanceJob waits", async () => {
    const c = await claim();
    const tasks = await retryingPr(c);
    expect(await advanceJob(deps(tasks).deps, { job: c.job })).toEqual({ job: c.job, waiting: "settled", steps: 1 });
    expect(tasks.starts.map((s) => s.key)).toEqual([`openPr:${c.turn}:2`]);
  });

  test("retry presses left behind by a retry that failed for a reason a retry cannot fix leave the job waiting", async () => {
    const c = await claim();
    const tasks = await retryingPr(c);
    await recordPrResult(pg.db, await loadPrHandoff(pg.db, { job: c.job, attempt: c.attempt, turn: c.turn, requestSeq: null }), { kind: "failed", reason: "secret_in_changes", detail: "leak" }, "trn-1");
    for (let kick = 0; kick < 2; kick++) expect(await advanceJob(deps(fakeRender()).deps, { job: c.job }), "the refusal is the factory's open question").toEqual({ job: c.job, waiting: "answer", steps: 1 });
    expect(tasks.starts.map((s) => s.key)).toEqual([`openPr:${c.turn}:2`]);
    expect(await attemptFacts(c, "pr.dispatched")).toHaveLength(2);
  });

  const steerOf = (text: string) => ({ kind: "steer" as const, text, requestId: randomUUID() });
  const ownerStop = () => ({ kind: "stop" as const, requestId: randomUUID(), reason: "owner" as const });
  const controlIdOfJob = async (c: Started<Claimed>, kind: string) =>
    (await jobFacts(c, "control.requested")).map((e) => e.payload as { control_id: string; kind: string }).find((p) => p.kind === kind)!.control_id;
  const driverLines = (c: Started<Claimed>, lines: ParsedLine[]) => pg.db.transaction((tx) => appendTurnLines(tx, { job: c.job, turn: c.turn }, lines));

  test("a stop mid-turn cancels the run before the stop goes up, follows the turn to cancelled, fails the job once and releases the sandbox", async () => {
    const c = await claim();
    const { deps: d, tasks, terminated, delivered } = deps(fakeRender(() => "running"));
    const { runId } = await dispatchTurn(pg.db, tasks, c.turn);
    await record(c.turn, attached);
    expect(await recordIntent(pg.db, OWNER, c.job, ownerStop())).toMatchObject({ ok: true });
    const stopId = await controlIdOfJob(c, "stop");
    const order: string[] = [];
    const followed = {
      ...d,
      tasks: { ...tasks, cancel: async (id: string) => (order.push("cancel"), tasks.cancel(id)) },
      deliverControl: async (sandbox: SandboxId, turn: TurnId, message: ControlMessage) => (order.push("deliver"), d.deliverControl(sandbox, turn, message)),
      followTurn: async (turn: TurnId) => {
        order.push("follow");
        await driverLines(c, [{ kind: "event", seq: 1, event: { type: "control.received", payload: { control_id: stopId, control: "stop" } } }, { kind: "event", seq: 2, event: { type: "driver.finished", payload: { stop: "stopped", stopped_by: stopId, tokens: { input: 0, output: 0, cache_read: 0, cache_write: 0 }, error: null } } }]);
        await endLostTurn(pg.db, turn, { settleMs: 0 });
      },
    };

    expect(await advanceJob(followed, { job: c.job })).toMatchObject({ waiting: "settled" });
    expect(order, "runTurn's run is cancelled before the stop file goes up, so this run ends the turn").toEqual(["cancel", "deliver", "follow"]);
    expect(tasks.cancels).toEqual([runId]);
    expect(delivered).toEqual([{ turn: c.turn, message: { type: "stop", control_id: stopId, reason: "job_stopped" } }]);
    expect((await attemptFacts(c, "turn.ended")).map((e) => (e.payload as { outcome: string }).outcome)).toEqual(["cancelled"]);
    expect((await jobFacts(c, "job.stage_changed")).map((e) => (e.payload as { move_id: string }).move_id)).toEqual([`stop:${c.job}#1`]);
    expect(await jobFacts(c, "job.stage_refused")).toEqual([]);
    expect(await jobFacts(c, "control.delivered")).toHaveLength(1);
    expect(terminated).toEqual([sandboxId]);
    expect(await advanceJob(followed, { job: c.job }), "a second kick finds nothing to do").toMatchObject({ waiting: "settled", steps: 0 });
  });

  test("a stop right after the claim ends the pending turn cancelled, cancels its run, and frees the slot for a queued job", async () => {
    const c = await claim();
    const { deps: d, tasks, delivered } = deps(fakeRender(() => "pending"));
    const { runId } = await dispatchTurn(pg.db, tasks, c.turn);
    const live = await otherLiveJobs(pg.db, null);
    const queued = await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Wait for a slot", repo: RepoFullName.parse("acme/web"), claimedBy: "owner" }, live);
    expect(queued.turn).toBeNull();
    const max = await jobsAhead(pg.db, queued.job);
    expect(await recordIntent(pg.db, OWNER, c.job, ownerStop())).toMatchObject({ ok: true });

    expect(await advanceJob({ ...d, maxRunning: max }, { job: c.job })).toMatchObject({ waiting: "settled" });
    expect(tasks.cancels).toEqual([runId]);
    expect(delivered, "a pending turn has no driver to tell").toEqual([]);
    expect((await attemptFacts(c, "turn.ended")).map((e) => (e.payload as { outcome: string }).outcome)).toEqual(["cancelled"]);
    expect((await pg.db.select({ stage: schema.jobs.stage }).from(schema.jobs).where(eq(schema.jobs.id, c.job)))[0]?.stage).toBe("failed");
    expect(await otherLiveJobs(pg.db, null), "the slot is free").toBe(live - 1);
    expect(tasks.starts.map((s) => s.key), "the freed slot kicks the queued job").toContain(`advanceJob:${queued.job}:slot:${c.turn}`);
  });

  test("a stop on a queued job with no turn fails it with stop and starts nothing", async () => {
    const holder = await claim();
    const max = await otherLiveJobs(pg.db, null);
    const queued = started({ ...(await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Never runs", repo: RepoFullName.parse("acme/web"), claimedBy: "owner" }, max)), turn: holder.turn });
    expect(await recordIntent(pg.db, OWNER, queued.job, ownerStop())).toMatchObject({ ok: true });
    const { deps: d, tasks, terminated } = deps();
    expect(await advanceJob({ ...d, maxRunning: max }, { job: queued.job })).toMatchObject({ waiting: "settled" });
    expect((await jobFacts(queued, "job.stage_changed")).map((e) => (e.payload as { move_id: string }).move_id)).toEqual([`stop:${queued.job}#1`]);
    expect(await attemptFacts(queued, "turn.requested")).toEqual([]);
    expect(tasks.starts.filter((s) => s.task === "runTurn"), "no turn, no sandbox").toEqual([]);
    expect(terminated).toEqual([]);
    expect(await otherLiveJobs(pg.db, null), "the slot count is unchanged").toBe(max);
  });

  test("a steer reaches a running turn once, and a steer its turn ended without becomes a steer turn in the same attempt", async () => {
    const c = await claim();
    const { deps: d, tasks, delivered } = deps(fakeRender(() => "running"));
    await dispatchTurn(pg.db, tasks, c.turn);
    await record(c.turn, attached);
    expect(await recordIntent(pg.db, OWNER, c.job, steerOf("Use two spaces."))).toMatchObject({ ok: true });
    const steerId = await controlIdOfJob(c, "steer");

    expect(await advanceJob(d, { job: c.job })).toMatchObject({ waiting: "turn" });
    expect(await advanceJob(d, { job: c.job }), "a delivered steer is not sent again").toMatchObject({ waiting: "turn", steps: 0 });
    expect(delivered).toEqual([{ turn: c.turn, message: { type: "steer", control_id: steerId, message: "Use two spaces." } }]);

    await driverLines(c, [{ kind: "event", seq: 1, event: { type: "control.received", payload: { control_id: steerId, control: "steer" } } }]);
    await record(c.turn, [{ kind: "turn_ended", outcome: "interrupted", lastSeq: 1, costUsd: null }]);
    expect(await advanceJob(d, { job: c.job })).toMatchObject({ waiting: "turn" });
    const turns = await pg.db.select({ n: schema.turns.n, kind: schema.turns.kind, prompt: schema.turns.prompt }).from(schema.turns).where(eq(schema.turns.job, c.job)).orderBy(schema.turns.n);
    expect(turns.map((t) => [t.n, t.kind])).toEqual([
      [1, "start"],
      [2, "steer"],
    ]);
    expect(turns[1]?.prompt).toContain("> Use two spaces.");
    expect((await pg.db.select({ stage: schema.jobs.stage }).from(schema.jobs).where(eq(schema.jobs.id, c.job)))[0]?.stage, "a steer turn moves no stage").toBe("queued");
  });

  test.each([
    ["a 404", { statusCode: 404 }],
    ["the SDK's SandboxEndedError for a swept sandbox", { statusCode: 409, code: "sandbox_not_running", sandboxStatus: "terminated" }],
  ])("a stop whose sandbox is gone (%s) ends the turn cancelled instead of retrying the upload forever", async (_, answer) => {
    const c = await claim();
    const { deps: d, tasks } = deps(fakeRender(() => "running"));
    await dispatchTurn(pg.db, tasks, c.turn);
    await record(c.turn, attached);
    expect(await recordIntent(pg.db, OWNER, c.job, ownerStop())).toMatchObject({ ok: true });
    const gone = { ...d, deliverControl: async () => Promise.reject(Object.assign(new Error("sandbox not found"), answer)) };
    expect(await advanceJob(gone, { job: c.job })).toMatchObject({ waiting: "settled" });
    expect((await attemptFacts(c, "turn.ended")).map((e) => (e.payload as { outcome: string }).outcome)).toEqual(["cancelled"]);
    expect((await pg.db.select({ stage: schema.jobs.stage }).from(schema.jobs).where(eq(schema.jobs.id, c.job)))[0]?.stage).toBe("failed");
  });

  test("a cancel the queue refuses does not hold back the stop file", async () => {
    const c = await claim();
    const { deps: d, tasks, delivered } = deps(fakeRender(() => "running"));
    await dispatchTurn(pg.db, tasks, c.turn);
    await record(c.turn, attached);
    expect(await recordIntent(pg.db, OWNER, c.job, ownerStop())).toMatchObject({ ok: true });
    let follows = 0;
    const down = { ...d, tasks: { ...tasks, cancel: async () => Promise.reject(Object.assign(new Error("Service Unavailable"), { statusCode: 503 })) }, followTurn: async () => void follows++ };
    await advanceJob(down, { job: c.job });
    expect(delivered.map((x) => x.message.type), "the stop file went up after the cancel failed").toEqual(["stop"]);
    expect(follows).toBe(1);
  });

  test("a stop takes no Retry PR, and a retry pressed before the stop starts no openPr", async () => {
    const c = await claim();
    await record(c.turn, [...attached, { kind: "turn_ended", outcome: "done", lastSeq: 0, costUsd: null }, { kind: "pr_dispatched", requestSeq: null, runId: "trn-pr-1", generation: 1 }]);
    await recordPrResult(pg.db, await loadPrHandoff(pg.db, { job: c.job, attempt: c.attempt, turn: c.turn, requestSeq: null }), { kind: "failed", reason: "not_installed", detail: "install" }, "trn-pr-1");
    expect(await recordIntent(pg.db, OWNER, c.job, { kind: "retry_pr", turn: c.turn, requestId: "before-stop" })).toMatchObject({ ok: true });
    expect(await recordIntent(pg.db, OWNER, c.job, ownerStop())).toMatchObject({ ok: true });
    expect(await recordIntent(pg.db, OWNER, c.job, { kind: "retry_pr", turn: c.turn, requestId: "after-stop" })).toEqual({ ok: false, refusal: "already_stopped" });
    const { deps: d, tasks } = deps();
    expect(await advanceJob(d, { job: c.job })).toMatchObject({ waiting: "settled" });
    expect(tasks.starts.filter((s) => s.task === "openPr"), "no new effect after a stop").toEqual([]);
    expect((await pg.db.select({ stage: schema.jobs.stage }).from(schema.jobs).where(eq(schema.jobs.id, c.job)))[0]?.stage).toBe("failed");
  });

  const HEAD = "d".repeat(40);

  async function withPr({ recipeHash = null }: { recipeHash?: RecipeHash | null } = {}) {
    const c = await claim();
    const [reserved, ...rest] = attached;
    await record(c.turn, [{ ...reserved!, kind: "sandbox_reserved", name: "fx-reactor", recipeHash, baseBranch: "main" }, ...rest, { kind: "turn_ended", outcome: "done", lastSeq: 0, costUsd: null }, { kind: "pr_dispatched", requestSeq: null, runId: "trn-pr-1", generation: 1 }]);
    await recordPrResult(pg.db, await loadPrHandoff(pg.db, { job: c.job, attempt: c.attempt, turn: c.turn, requestSeq: null }), { kind: "opened", number: 1, url: "https://github.com/acme/web/pull/1", headSha: HEAD }, "trn-pr-1");
    const github = new FakeGitHub();
    github.seedRepo("acme/web", { "README.md": "hi\n" });
    github.refs.set("acme/web#factory/pr-1", HEAD);
    github.pulls.push({ repo: "acme/web", number: 1, head: "factory/pr-1", base: "main", title: "t", body: "", state: "open", merged: null, draft: false, mergeable: true, author: github.bot.name });
    const logs: { msg: string; fields: Record<string, unknown> | undefined }[] = [];
    const reader = async () => prReader({ appId: github.appId, privateKey: github.privateKey }, github.fetch);
    const made = deps(undefined, reader);
    return { c, github, logs, ...made, deps: { ...made.deps, log: (msg: string, fields?: Record<string, unknown>) => void logs.push({ msg, fields }) } };
  }

  const jobRow = async (c: Started<Claimed>) => (await pg.db.select().from(schema.jobs).where(eq(schema.jobs.id, c.job)))[0];

  test("an open PR's checks reach the jobs row as CI runs and passes, each change recorded once, within the read budget", async () => {
    const { c, github, deps: d, logs } = await withPr();
    github.rules = { required: ["test"] };
    github.checkRuns.set(HEAD, [{ id: 3, name: "test", status: "in_progress", conclusion: null, app: "github-actions" }]);
    expect(await advanceJob(d, { job: c.job })).toMatchObject({ waiting: "ci" });
    expect((await jobRow(c))?.checks).toEqual({ kind: "read", value: { kind: "pending", names: ["test"] } });
    expect(await advanceJob(d, { job: c.job }), "an identical read records nothing").toMatchObject({ waiting: "ci", steps: 1 });

    github.checkRuns.set(HEAD, [{ id: 3, name: "test", status: "completed", conclusion: "success", app: "github-actions" }]);
    await advanceJob(d, { job: c.job });
    expect((await jobRow(c))?.checks).toEqual({ kind: "read", value: { kind: "success", names: ["test"] } });
    expect(await jobFacts(c, "pr.observed")).toHaveLength(2);
    const reads = logs.filter((l) => l.msg === "github.reads").map((l) => l.fields?.gets as number);
    expect(reads).toHaveLength(3);
    expect(Math.max(...reads)).toBeLessThanOrEqual(8);
  });

  test("a check that failed and then passed on the same commit reads passed, and starts no fix turn", async () => {
    const { c, github, deps: d, logs, tasks } = await withPr();
    const review = (id: number, conclusion: string, suite: number) => ({ id, name: "claude-review", status: "completed", conclusion, app: "github-actions", suite }) as const;
    github.checkRuns.set(HEAD, [review(42, "success", 2), review(41, "failure", 1)]);
    github.workflowRuns.set(HEAD, [2, 1].map((suite) => ({ suite, workflow: 9, event: "pull_request", branch: "factory/FAC-1" })));
    github.rules = { required: ["claude-review"] };
    await advanceJob(d, { job: c.job });
    expect((await jobRow(c))?.checks).toEqual({ kind: "read", value: { kind: "success", names: ["claude-review"] } });
    expect(tasks.starts.filter((s) => s.task === "runTurn")).toHaveLength(0);
    const [gets] = logs.filter((l) => l.msg === "github.reads").map((l) => l.fields?.gets as number);
    expect(gets, "the dearest full read").toBe(GITHUB_READS.fullObserve + GITHUB_READS.workflowRuns);
  });

  test("red CI at the head starts one ci_fix turn whose prompt holds the failing test's log tail, within the evidence run's budget", async () => {
    const { c, github, deps: d, logs, tasks } = await withPr();
    github.checkRuns.set(HEAD, [{ id: 41, name: "test", status: "completed", conclusion: "failure", app: "github-actions" }]);
    github.jobLogs.set(41, "\u001b[31m(fail) hello > says hi\u001b[0m\nexpected 'hi' to be 'hello'");
    await advanceJob(d, { job: c.job });
    const [requested] = (await readStream(pg.db, attemptStream(c.job, c.attempt))).filter((e) => e.type === turnRequested.type).slice(1).map((e) => turnRequested.payload.parse(e.payload));
    expect(requested).toMatchObject({ n: 2, kind: "ci_fix", cause: { kind: "ci_fix", head: HEAD, round: 1 } });
    expect(requested?.prompt).toContain("(fail) hello > says hi\nexpected 'hi' to be 'hello'");
    expect(requested?.prompt).not.toContain("\u001b");
    expect((await jobRow(c))?.stage).toBe("implementing");
    expect(tasks.starts.filter((s) => s.task === "runTurn"), "the turn is dispatched in the same run").toHaveLength(1);
    const [gets] = logs.filter((l) => l.msg === "github.reads").map((l) => l.fields?.gets as number);
    expect(gets).toBeLessThanOrEqual(GITHUB_READS.fullObserve + GITHUB_READS.ciEvidence);
    expect(logs.find((l) => l.msg === "reactor collected loop evidence")?.fields).toMatchObject({ key: `ci_fix:${HEAD}`, gets: 3 });

    await advanceJob(d, { job: c.job });
    expect((await readStream(pg.db, attemptStream(c.job, c.attempt))).filter((e) => e.type === turnRequested.type), "a second run requests no second turn").toHaveLength(2);
  });

  test.each([
    ["a fresh head", 0, 2],
    ["a head past the no-CI grace, which also reads the rulesets and the branch", JOB_LIMITS.freshHeadMs, 0],
  ] as const)("a PR with nothing reported and mergeability GitHub never computes stays within 8 GETs per run: %s", async (_case, aheadMs, rereads) => {
    const { c, github, deps: d, logs } = await withPr();
    github.pull(1).mergeable = null;
    let t = Date.now() + aheadMs;
    const before = github.calls.length;
    expect(await advanceJob({ ...d, clock: () => new Date(t), sleep: async (ms) => void (t += ms) }, { job: c.job })).toMatchObject({ waiting: "mergeability" });
    const calls = github.calls.slice(before);
    const [logged] = logs.filter((l) => l.msg === "github.reads").map((l) => l.fields);
    expect(logged, "the log counts every request, the installation lookup and the mints included").toEqual({ job: c.job, gets: calls.filter((x) => x.method === "GET").length, posts: calls.filter((x) => x.method === "POST").length, requests: calls.length });
    expect(logged?.gets).toBe(8);
    expect(calls.filter((x) => x.method === "GET" && x.path.endsWith("/pulls/1")).length, "the full read's pull plus the re-reads the budget leaves").toBe(1 + rereads);
    expect(calls.filter((x) => x.path.endsWith("/installation")).length, "one installation lookup per run").toBe(1);
  });

  test("GitHub text Postgres would refuse (a pair split at the clip, NUL, a lone surrogate) is stored as pr.observed", async () => {
    const { c, github, deps: d } = await withPr();
    github.reviews.set(1, [{ id: 9, login: "reviewer[bot]", type: "Bot", state: "COMMENTED", body: `${"x".repeat(998)}😀${"y".repeat(10)}`, submittedAt: "2026-11-27T10:00:00Z" }]);
    github.files.set(1, [{ filename: "src/a\u0000b\ud83d.ts", additions: 1, deletions: 0 }]);
    github.checkRuns.set(HEAD, [{ id: 3, name: "test \udc00\u0000", status: "in_progress", conclusion: null, app: "github-actions" }]);
    expect(await advanceJob(d, { job: c.job })).toMatchObject({ waiting: "ci" });
    const [stored] = (await jobFacts(c, "pr.observed")).map((e) => e.payload as { observation: { reviews: { body: string }[]; files: { path: string }[] } });
    expect(stored?.observation.reviews[0]?.body).toBe(`${"x".repeat(998)}…`);
    expect(stored?.observation.files[0]?.path).toBe("src/ab.ts");
    expect((await jobRow(c))?.checks).toEqual({ kind: "read", value: { kind: "pending", names: ["test "] } });
  });

  test("a PR head with pinned checks starts one runChecks: two kicks start it once, a new head starts another, a repo without checks none", async () => {
    const recipe: Recipe = { setup: [], checks: { test: "bun test" } };
    await recordRecipeRead(pg.db, RepoFullName.parse("acme/web"), { branch: "main", mainSha: "f".repeat(40) }, { kind: "ok", recipe }, new Date(), null);
    const { c, github, deps: d, tasks } = await withPr({ recipeHash: recipeHashOf(recipe) });
    github.checkRuns.set(HEAD, [{ id: 3, name: "test", status: "completed", conclusion: "success", app: "github-actions" }]);
    await Promise.all([advanceJob(d, { job: c.job }), advanceJob(d, { job: c.job })]);
    const checksStarts = () => tasks.starts.filter((s) => s.task === "runChecks").map((s) => s.key);
    expect(new Set(checksStarts())).toEqual(new Set([checksKey(c.job, c.attempt, HEAD)]));
    expect(await attemptFacts(c, "checks.started"), "two kicks record one start").toHaveLength(1);
    const before = checksStarts().length;
    await advanceJob(d, { job: c.job });
    expect(checksStarts(), "a live run is not started again").toHaveLength(before);

    const NEXT = "e".repeat(40);
    github.refs.set("acme/web#factory/pr-1", NEXT);
    github.checkRuns.set(NEXT, [{ id: 4, name: "test", status: "completed", conclusion: "success", app: "github-actions" }]);
    await advanceJob({ ...d, clock: () => new Date(Date.now() + JOB_LIMITS.quietPrPollMs) }, { job: c.job });
    expect(new Set(checksStarts())).toEqual(new Set([checksKey(c.job, c.attempt, HEAD), checksKey(c.job, c.attempt, NEXT)]));
    expect((await attemptFacts(c, "checks.started")).map((e) => (e.payload as { sha: string }).sha)).toEqual([HEAD, NEXT]);

    const plain = await withPr();
    github.checkRuns.set(HEAD, [{ id: 3, name: "test", status: "completed", conclusion: "success", app: "github-actions" }]);
    await advanceJob(plain.deps, { job: plain.c.job });
    expect(plain.tasks.starts.filter((s) => s.task === "runChecks"), "no pinned recipe, no checks").toEqual([]);
  });

  test("a runChecks run that ended without a result is recorded lost once, and its head is not started again", async () => {
    const recipe: Recipe = { setup: [], checks: { lint: "true" } };
    await recordRecipeRead(pg.db, RepoFullName.parse("acme/web"), { branch: "main", mainSha: "f".repeat(40) }, { kind: "ok", recipe }, new Date(), null);
    const { c, github, deps: d, tasks } = await withPr({ recipeHash: recipeHashOf(recipe) });
    github.checkRuns.set(HEAD, [{ id: 3, name: "test", status: "completed", conclusion: "success", app: "github-actions" }]);
    await advanceJob(d, { job: c.job });
    const later = { ...d, clock: () => new Date(Date.now() + JOB_LIMITS.checksPollMs + 60_000) };
    await advanceJob(later, { job: c.job });
    await advanceJob(later, { job: c.job });
    const [lost, ...more] = await attemptFacts(c, "checks.finished");
    expect(more).toEqual([]);
    expect(lost?.payload).toMatchObject({ sha: HEAD, producer: "runner", checks: [], error: "The check run ended (failed) without recording a result." });
    expect(tasks.starts.filter((s) => s.task === "runChecks")).toHaveLength(1);
    expect((await jobRow(c))?.evidence).toMatchObject({ sha: HEAD, error: "The check run ended (failed) without recording a result." });
  });

  /** A reader whose every mint GitHub refuses the way it does for a suspended installation. */
  const suspended = (github: FakeGitHub) => async () =>
    prReader({ appId: github.appId, privateKey: github.privateKey }, async (url, init) =>
      url.endsWith("/access_tokens") ? Response.json({ message: "This installation has been suspended" }, { status: 403 }) : github.fetch(url, init),
    );

  test("a stopped job whose installation is suspended waits instead of throwing, and stops polling after its 30 days", async () => {
    const { c, github, deps: d } = await withPr();
    expect(await recordIntent(pg.db, OWNER, c.job, { kind: "stop", requestId: randomUUID(), reason: "owner" })).toMatchObject({ ok: true });
    expect(await advanceJob(d, { job: c.job })).toMatchObject({ waiting: "pr" });
    const refused = { ...d, prReader: suspended(github) };
    const now = new Date();
    expect(await advanceJob({ ...refused, clock: () => now }, { job: c.job })).toMatchObject({ waiting: "pr" });
    const [wake] = await pg.db.select().from(schema.jobWakes).where(eq(schema.jobWakes.job, c.job));
    expect(wake?.wakeAt?.getTime(), "a refusal waits the quiet poll").toBe(now.getTime() + JOB_LIMITS.quietPrPollMs);
    const later = new Date(now.getTime() + JOB_LIMITS.failedPrWatchMs + 24 * 3_600_000);
    expect(await advanceJob({ ...refused, clock: () => later }, { job: c.job })).toMatchObject({ waiting: "settled" });
    const [after] = await pg.db.select().from(schema.jobWakes).where(eq(schema.jobWakes.job, c.job));
    expect(after?.wakeAt).toBeNull();
  });

  test("a rate limit the retries outlasted is retried in a minute, not the quiet ten", async () => {
    const { c, github, deps: d } = await withPr();
    const limited = async () =>
      prReader({ appId: github.appId, privateKey: github.privateKey }, async (url, init) =>
        url.endsWith("/pulls/1") ? Response.json({ message: "API rate limit exceeded for installation." }, { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 3_600) } }) : github.fetch(url, init),
      );
    const now = new Date();
    await advanceJob({ ...d, prReader: limited, clock: () => now }, { job: c.job });
    const [wake] = await pg.db.select().from(schema.jobWakes).where(eq(schema.jobWakes.job, c.job));
    expect(wake?.wakeAt?.getTime()).toBe(now.getTime() + JOB_LIMITS.busyPrPollMs);
  });

  test("a real Bun network failure reading the PR is an outage retried in a minute", async () => {
    const { c, github, deps: d } = await withPr();
    const unreachable = async () => prReader({ appId: github.appId, privateKey: github.privateKey }, (url, init) => fetch(url.replace("https://api.github.com", "http://127.0.0.1:1"), init));
    const now = new Date();
    await advanceJob({ ...d, prReader: unreachable, clock: () => now }, { job: c.job });
    const [wake] = await pg.db.select().from(schema.jobWakes).where(eq(schema.jobWakes.job, c.job));
    expect(wake?.wakeAt?.getTime()).toBe(now.getTime() + JOB_LIMITS.busyPrPollMs);
  });

  test("a bug inside the PR read fails the run loudly instead of reading as unreadable", async () => {
    const { c, github, deps: d } = await withPr();
    const real = prReader({ appId: github.appId, privateKey: github.privateKey }, github.fetch);
    const broken = async () => ({ ...real, pull: async () => (undefined as unknown as { headSha: string }).headSha as never });
    await expect(advanceJob({ ...d, prReader: broken }, { job: c.job })).rejects.toBeInstanceOf(TypeError);
  });

  test("a waiting job with an answer starts its turn while its PR cannot be read", async () => {
    const w = await waitingJob();
    await pg.db.transaction((tx) =>
      insertEvents(tx, `attempt:${w.job}#1`, [{ type: prOpened, source: "test", payload: { turn_id: w.turn, number: 1, url: "https://github.com/acme/web/pull/1", head_sha: HEAD }, idempotencyKey: `pr-opened:${w.turn}` }]),
    );
    const github = new FakeGitHub();
    github.seedRepo("acme/web", { "README.md": "hi\n" });
    const { deps: d } = deps(undefined, suspended(github));
    await advanceJob(d, { job: w.job });
    expect((await turnsOf(w.job)).find((t) => t.n === 2)).toMatchObject({ kind: "answer" });
  });

  test("a checks grant the installation lacks reads missing_permission on the jobs row, never no CI", async () => {
    const { c, github, deps: d } = await withPr();
    github.installationPermissions.set(1, { contents: "write", pull_requests: "write", checks: "read", metadata: "read" });
    expect(await advanceJob(d, { job: c.job })).toMatchObject({ waiting: "owner" });
    expect((await jobRow(c))?.checks).toMatchObject({ kind: "missing_permission", grant: "checksRead", needs: ["statuses"] });
    expect((await jobRow(c))?.prState).toBe("open");
  });

  test("a stopped job's open PR merged by hand moves the job from failed to merged once", async () => {
    const { c, github, deps: d } = await withPr();
    expect(await recordIntent(pg.db, OWNER, c.job, { kind: "stop", requestId: randomUUID(), reason: "owner" })).toMatchObject({ ok: true });
    expect(await advanceJob(d, { job: c.job })).toMatchObject({ waiting: "pr" });
    expect((await jobRow(c))?.stage).toBe("failed");

    github.mergePull(1, "jan");
    expect(await advanceJob(d, { job: c.job })).toMatchObject({ waiting: "settled" });
    const row = await jobRow(c);
    expect([row?.stage, row?.prState]).toEqual(["merged", "merged"]);
    expect((await jobFacts(c, "merge.recorded")).map((e) => e.payload)).toEqual([{ attempt: 1, number: 1, sha: github.pull(1).merged?.sha, via: "human", by: "jan" }]);
    expect(await advanceJob(d, { job: c.job })).toMatchObject({ waiting: "settled", steps: 0 });
    expect(await pg.db.select().from(schema.merges).where(eq(schema.merges.job, c.job))).toHaveLength(1);
  });

  test("a PR closed on GitHub stops the job through the ladder: failed with cause closed, the sandbox released", async () => {
    const { c, github, deps: d, terminated } = await withPr();
    github.closePull(1);
    expect(await advanceJob(d, { job: c.job })).toMatchObject({ waiting: "settled" });
    const row = await jobRow(c);
    expect([row?.stage, row?.stageEventId, row?.prState]).toEqual(["failed", `closed:${c.job}#1`, "closed"]);
    expect((await jobFacts(c, "control.requested")).map((e) => (e.payload as { reason: string }).reason)).toEqual(["pr_closed"]);
    expect(terminated).toEqual([sandboxId]);
  });
});
