import { actorOf, AttemptNumber, COMMAND_LIMITS, CommandId, RepoFullName, reportMoveId, type RunStatus, SandboxId, SnapshotId, type TaskName, type TaskStarter } from "@factory/core";
import { attemptStream, type Claimed, claimJob, commandIdOf, commandStream, createDatabase, type Database, insertEvents, loadTurnProgress, readStream, recordIntent, recordTurnFact, seedRepo, type TurnFact } from "@factory/db";
import { migrate } from "@factory/db/migrate";
import { commandRequested } from "@factory/events";
import { describeDb, freshDatabase, NO_LIMIT, started, type Started, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { advanceJob } from "../job/advance-job";
import { noJobCrash } from "../job/crash";
import type { JobDeps } from "../job/deps";
import { type CommandCrashHook, noCommandCrash } from "./crash";
import { type CommandDeps, type CommandExec, type CommandStop, RunCommandInput, runCommand } from "./run-command";
import { moveStageNow } from "@factory/db/testing";
import { NO_LINKS } from "../sources/links";

const OWNER = { actor: actorOf("owner"), role: "owner" } as const;
const sandboxId = SandboxId.parse("sbx-command1");
const WORKSPACE = "/workspace/command";
const RLO = String.fromCodePoint(0x202e);

const attached: TurnFact[] = [
  { kind: "sandbox_reserved", name: "fx-command", recipeHash: null, baseBranch: "main" },
  { kind: "sandbox_attached", name: "fx-command", sandboxId, snapshotId: SnapshotId.parse("snp-command1"), credential: "proxy" },
  { kind: "workspace_prepared", path: WORKSPACE, baseSha: "e".repeat(40), mode: "clone" },
  { kind: "turn_started", runId: "trn-turn", sandboxId, deadline: new Date(Date.now() + 3_600_000), credential: "proxy" },
  { kind: "turn_ended", outcome: "failed_agent", lastSeq: 0, costUsd: null },
];

class Crash extends Error {
  override readonly name = "Crash";
}

type Step = { after: number; stream: "stdout" | "stderr"; data: string };

/** Emits each step after its delay, then exits with `exit`; records every exec it was asked for. */
function scripted(steps: Step[], exit = 0) {
  const calls: { sandboxId: SandboxId; workspace: string; text: string }[] = [];
  const exec: CommandExec = async (sandbox, command, onData) => {
    calls.push({ sandboxId: sandbox, workspace: command.workspace, text: command.text });
    for (const step of steps) {
      await Bun.sleep(step.after);
      onData(step.stream, step.data);
    }
    return exit;
  };
  return { exec, calls };
}

function stopper(fails: () => boolean = () => false) {
  const stops: string[] = [];
  const stop: CommandStop = async (sandbox, command) => {
    stops.push(`${sandbox} ${command}`);
    if (fails()) throw new Error("the sandbox did not answer");
  };
  return { stop, stops };
}

function fakeRender(status: (runId: string) => RunStatus = () => "running") {
  const runs = new Map<string, string>();
  const starts: { task: TaskName; args: unknown[]; key: string }[] = [];
  const tasks: TaskStarter = {
    async start(task, args, key) {
      starts.push({ task, args, key });
      if (!runs.has(key)) runs.set(key, `trn-${runs.size + 1}`);
      return { runId: runs.get(key)! };
    },
    status: async (runId) => status(runId),
    cancel: async () => "canceled" as const,
  };
  return { tasks, starts };
}

describeDb("runCommand against Postgres", () => {
  let database: TestDatabase;
  let pg: Database;
  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 8);
    await seedRepo(pg.db, RepoFullName.parse("acme/web"));
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  const commandDeps = (exec: CommandExec, tasks: TaskStarter, opts: { crash?: CommandCrashHook; stop?: CommandStop } = {}): CommandDeps => ({
    db: pg.db,
    tasks,
    exec,
    stop: opts.stop ?? (async () => {}),
    crash: opts.crash ?? noCommandCrash,
    clock: () => new Date(),
    log: () => {},
  });

  const jobDeps = (tasks: TaskStarter, stopCommand: CommandStop = async () => {}): JobDeps => ({
    db: pg.db,
    runId: "trn-reactor",
    tasks,
    maxRunning: NO_LIMIT,
    keptSandboxMs: 3 * 86_400_000,
    llmSettleMs: 0,
    sandboxes: { terminate: async () => {} },
    deliverControl: async () => {},
    stopCommand,
    followTurn: async () => {},
    publicUrl: async () => null,
    prReader: async () => null,
    links: NO_LINKS,
    crash: noJobCrash,
    clock: () => new Date(),
    sleep: async () => {},
    log: () => {},
  });

  /** A failed job whose sandbox is kept: the owner may run a command in it without a hold. */
  async function failedJob(): Promise<Started<Claimed>> {
    const c = started(await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Fix the build", repo: RepoFullName.parse("acme/web"), claimedBy: "owner" }, NO_LIMIT));
    for (const fact of attached) expect(await recordTurnFact(pg.db, await loadTurnProgress(pg.db, c.turn), fact)).toBe("recorded");
    await pg.db.transaction((tx) => moveStageNow(tx, c.job, { stage: "failed", eventId: reportMoveId(c.turn, 1) }));
    return c;
  }

  async function ask(c: Started<Claimed>, text: string) {
    const requestId = randomUUID();
    expect(await recordIntent(pg.db, OWNER, c.job, { kind: "run_command", text, requestId })).toMatchObject({ ok: true });
    return commandIdOf(c.job, c.attempt, requestId);
  }

  const stored = async (c: Started<Claimed>, id: CommandId) =>
    (await readStream(pg.db, commandStream(c.job, c.attempt, id))).map((e) => e.payload as { seq: number; stream: "out" | "err"; text: string });
  const ended = async (c: Started<Claimed>) => (await readStream(pg.db, attemptStream(c.job, c.attempt))).filter((e) => e.type === "command.ended").map((e) => e.payload);

  test("output is sanitized and scrubbed before the database and capped at 256 KiB with truncated", async () => {
    const c = await failedJob();
    const id = await ask(c, "make check");
    const filler = `${"y".repeat(99)}\n`;
    const { exec, calls } = scripted([
      { after: 0, stream: "stdout", data: `\u001b[31mred\u001b[0m line\nadmin${RLO}gnp.exe\nkey sk-ant-api03-abcdefgh\npartial sk-an` },
      { after: 700, stream: "stdout", data: "t-api03-zzzzzzzz split\n-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEAfirstbodyline\n" },
      { after: 700, stream: "stdout", data: "MIIEsecondbodyline\n-----END RSA PRIVATE KEY-----\nafter the key\n" },
      { after: 0, stream: "stderr", data: filler.repeat(3_000) },
      { after: 0, stream: "stdout", data: "past the cap\n" },
    ]);
    const { tasks, starts } = fakeRender();

    const { stop, stops } = stopper();
    expect(await runCommand(commandDeps(exec, tasks, { stop }), RunCommandInput.parse({ job: c.job, attempt: c.attempt, id }))).toMatchObject({ outcome: "ok", truncated: true });
    expect(stops, "even a command that exited is stopped before its end, so nothing it left behind outlives the box").toEqual([`${sandboxId} ${id}`]);
    expect(calls).toEqual([{ sandboxId, workspace: WORKSPACE, text: "make check" }]);

    const chunks = await stored(c, id);
    expect(chunks.map((chunk) => chunk.seq)).toEqual(chunks.map((_, i) => i));
    expect(Math.max(...chunks.map((chunk) => chunk.text.length))).toBeLessThanOrEqual(COMMAND_LIMITS.chunkBytes);
    const bytes = chunks.reduce((sum, chunk) => sum + Buffer.byteLength(chunk.text), 0);
    expect(bytes).toBe(COMMAND_LIMITS.outputBytes);
    expect(await ended(c)).toEqual([{ id, outcome: "ok", exit_code: 0, bytes, truncated: true }]);

    const out = chunks.filter((chunk) => chunk.stream === "out").map((chunk) => chunk.text);
    expect(out.slice(0, 2), "the token split across two execs is whole, and the key's BEGIN went out before its END arrived").toEqual([
      "red line\nadmin⟦U+202E⟧gnp.exe\nkey [redacted]\n",
      "partial [redacted] split\n[redacted]\n[redacted]\n",
    ]);
    expect(out.join("")).toBe("red line\nadmin⟦U+202E⟧gnp.exe\nkey [redacted]\npartial [redacted] split\n[redacted]\n[redacted]\n[redacted]\n[redacted]\nafter the key\n");
    const all = chunks.map((chunk) => chunk.text).join("");
    for (const raw of ["\u001b", RLO, "sk-ant", "MIIE", "past the cap"]) expect(all).not.toContain(raw);
    expect(starts.map((s) => s.key)).toEqual([`advanceJob:${c.job}:command:${id}`]);
  });

  test("a killed run is not retried and ends lost", async () => {
    const c = await failedJob();
    const id = await ask(c, "for i in 1 2 3 4; do echo line $i; sleep 1; done");
    const over = new Set<string>();
    const { tasks, starts } = fakeRender((runId) => (over.has(runId) ? "failed" : "running"));

    expect(await advanceJob(jobDeps(tasks), { job: c.job })).toMatchObject({ waiting: "command" });
    const dispatched = starts.filter((s) => s.task === "runCommand");
    expect(dispatched).toEqual([{ task: "runCommand", args: [{ job: c.job, attempt: c.attempt, id }], key: `runCommand:${id}:1` }]);

    const lines = [1, 2, 3, 4].map((n): Step => ({ after: 600, stream: "stdout", data: `line ${n}\n` }));
    const kill: CommandCrashHook = (point, batch) => {
      if (point === "after-output-commit" && batch && batch.to >= 2) throw new Crash(`after-output-commit@seq2`);
    };
    const run = runCommand(commandDeps(scripted(lines).exec, tasks, { crash: kill }), RunCommandInput.parse(dispatched[0]?.args[0]));
    await expect(run).rejects.toBeInstanceOf(Crash);
    expect(await ended(c)).toEqual([]);

    over.add("trn-1");
    let down = true;
    const { stop, stops } = stopper(() => down);
    await expect(advanceJob(jobDeps(tasks, stop), { job: c.job })).rejects.toThrow("did not answer");
    expect(await ended(c), "the remote command may still run, so the box stays held").toEqual([]);
    down = false;
    expect(await advanceJob(jobDeps(tasks, stop), { job: c.job })).toMatchObject({ waiting: "kept_sandbox" });
    expect(stops, "lost is recorded only after the sandbox confirmed the command is stopped").toEqual([`${sandboxId} ${id}`, `${sandboxId} ${id}`]);
    expect(await ended(c)).toEqual([{ id, outcome: "lost", exit_code: null, bytes: 0, truncated: false }]);
    expect((await stored(c, id)).map((chunk) => chunk.text)).toEqual(["line 1\n", "line 2\n"]);

    await advanceJob(jobDeps(tasks), { job: c.job });
    expect(starts.filter((s) => s.task === "runCommand").map((s) => s.key)).toEqual([`runCommand:${id}:1`]);
  });

  test("a command with no sandbox ends refused without an exec, and an ended command is not run again", async () => {
    const c = started(await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "No sandbox", repo: RepoFullName.parse("acme/web"), claimedBy: "owner" }, NO_LIMIT));
    const id = CommandId.parse(`cmd_${"b".repeat(24)}`);
    const payload = { id, text: "ls", by: OWNER.actor, request_id: randomUUID() };
    await pg.db.transaction((tx) => insertEvents(tx, attemptStream(c.job, AttemptNumber.parse(1)), [{ type: commandRequested, source: "web", payload, idempotencyKey: `command-requested:${id}` }]));
    const { exec, calls } = scripted([]);
    const { tasks } = fakeRender();
    const input = RunCommandInput.parse({ job: c.job, attempt: 1, id });

    expect(await runCommand(commandDeps(exec, tasks), input)).toMatchObject({ outcome: "refused" });
    expect(await runCommand(commandDeps(exec, tasks), input)).toEqual({ id, skipped: "ended" });
    expect(await runCommand(commandDeps(exec, tasks), { ...input, id: CommandId.parse(`cmd_${"c".repeat(24)}`) })).toMatchObject({ skipped: "unknown" });
    expect(calls).toEqual([]);
    expect(await ended(c)).toEqual([{ id, outcome: "refused", exit_code: null, bytes: 0, truncated: false }]);
  });

  test("a failed exec stops the command in its sandbox before it records lost, and records nothing when the stop fails", async () => {
    const c = await failedJob();
    const { tasks } = fakeRender();
    const dropped: CommandExec = async (_sandbox, _command, onData) => {
      onData("stdout", "migrating\n");
      throw new Error("the exec stream was reset");
    };
    const first = await ask(c, "make migrate");
    const { stop, stops } = stopper();
    expect(await runCommand(commandDeps(dropped, tasks, { stop }), RunCommandInput.parse({ job: c.job, attempt: c.attempt, id: first }))).toMatchObject({ outcome: "lost" });
    expect(stops).toEqual([`${sandboxId} ${first}`]);

    const killed = await ask(c, "make migrate");
    const verbKilled: CommandExec = async (_sandbox, _command, onData) => {
      onData("stdout", "migrating\n");
      return -1;
    };
    const after = stopper();
    expect(await runCommand(commandDeps(verbKilled, tasks, { stop: after.stop }), RunCommandInput.parse({ job: c.job, attempt: c.attempt, id: killed })), "the sandbox host answers -1 when the driver verb itself was killed").toMatchObject({
      outcome: "lost",
      exitCode: null,
    });
    expect(after.stops).toEqual([`${sandboxId} ${killed}`]);

    const second = await ask(c, "make migrate");
    const down = stopper(() => true);
    await expect(runCommand(commandDeps(dropped, tasks, { stop: down.stop }), RunCommandInput.parse({ job: c.job, attempt: c.attempt, id: second }))).rejects.toThrow("did not answer");
    expect((await ended(c)).map((e) => (e as { id: string }).id), "the second stays open for the reactor to stop").toEqual([first, killed]);
  });

  test("a sandbox that is gone holds no command, so the reactor records lost", async () => {
    const c = await failedJob();
    const id = await ask(c, "sleep 100");
    const over = new Set<string>();
    const { tasks } = fakeRender((runId) => (over.has(runId) ? "failed" : "running"));
    expect(await advanceJob(jobDeps(tasks), { job: c.job })).toMatchObject({ waiting: "command" });
    const gone: CommandStop = async () => {
      throw Object.assign(new Error("sandbox not found"), { statusCode: 404 });
    };
    over.add("trn-1");
    await advanceJob(jobDeps(tasks, gone), { job: c.job });
    expect(await ended(c)).toEqual([{ id, outcome: "lost", exit_code: null, bytes: 0, truncated: false }]);
  });
});
