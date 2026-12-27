import { actorOf, boardCard, COMMAND_STOP_DEADLINE_MS, inboxItemOf, JOB_LIMITS, reportMoveId, RepoFullName, type RunStatus, SandboxId, SnapshotId, type TaskStarter, type TurnId } from "@factory/core";
import { type Claimed, claimJob, commandIdOf, createDatabase, type Database, dispatchTurn, endLostTurn, insertEvents, loadBoardRow, loadJobProgress, loadTurnProgress, readStream, recordIntent, recordTurnFact, schema, seedRepo, type TurnFact } from "@factory/db";
import { migrate } from "@factory/db/migrate";
import { reactorRecovered } from "@factory/events";
import { moveStageNow } from "@factory/db/testing";
import { describeDb, freshDatabase, NO_LIMIT, started, type Started, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { advanceJob } from "./advance-job";
import { noJobCrash } from "./crash";
import type { JobDeps } from "./deps";
import { sourceLinks } from "../sources/links";

const OWNER = { actor: actorOf("owner"), role: "owner" } as const;
const sandboxId = SandboxId.parse("sbx-stopdead1");
const MINUTE = 60_000;

describeDb("a stop that cannot finish has a deadline (#57)", () => {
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

  let now = new Date();
  const render = (status: () => RunStatus): TaskStarter => ({ start: async (_t, _a, key) => ({ runId: key.startsWith("runCommand") ? "trn-cmd" : "trn-turn" }), status: async () => status(), cancel: async () => "canceled" });
  const deps = (over: Partial<JobDeps>): JobDeps => ({
    db: pg.db,
    runId: "trn-reactor",
    tasks: render(() => "running"),
    maxRunning: NO_LIMIT,
    keptSandboxMs: JOB_LIMITS.keptSandboxMs,
    llmSettleMs: 0,
    sandboxes: { terminate: async () => {} },
    deliverControl: async () => {},
    stopCommand: async () => {},
    followTurn: async () => {},
    publicUrl: async () => null,
    prReader: async () => null,
    links: sourceLinks(pg.db, { github: async () => null, linear: async () => null }),
    crash: noJobCrash,
    clock: () => now,
    sleep: async () => {},
    log: () => {},
    ...over,
  });
  const claim = () => claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Create hello.txt", repo: RepoFullName.parse("acme/web"), claimedBy: "owner" }, NO_LIMIT).then(started);
  const record = async (turn: TurnId, facts: TurnFact[]) => {
    for (const fact of facts) expect(await recordTurnFact(pg.db, await loadTurnProgress(pg.db, turn), fact)).toBe("recorded");
  };
  const attached: TurnFact[] = [
    { kind: "sandbox_reserved", name: "fx-stopdead", recipeHash: null, baseBranch: "main" },
    { kind: "sandbox_attached", name: "fx-stopdead", sandboxId, snapshotId: SnapshotId.parse("snp-stopdead1"), credential: "proxy" },
    { kind: "workspace_prepared", path: "/workspace/stopdead", baseSha: "e".repeat(40), mode: "clone" },
    { kind: "turn_started", runId: "trn-turn", sandboxId, deadline: new Date(Date.now() + 3_600_000), credential: "proxy" },
  ];
  const facts = async (stream: string, type: string) => (await readStream(pg.db, stream)).filter((e) => e.type === type).map((e) => e.payload as Record<string, unknown>);
  const jobRow = async (c: Started<Claimed>) => (await pg.db.select({ stage: schema.jobs.stage, eventId: schema.jobs.stageEventId }).from(schema.jobs).where(eq(schema.jobs.id, c.job)))[0];

  test("a stop the sandbox's file API keeps refusing ends the turn cancelled and terminates the sandbox after the abandon time", async () => {
    const c = await claim();
    const tasks = render(() => "running");
    await dispatchTurn(pg.db, tasks, c.turn);
    await record(c.turn, attached);
    expect(await recordIntent(pg.db, OWNER, c.job, { kind: "stop", requestId: randomUUID(), reason: "owner" })).toMatchObject({ ok: true });
    const terminated: SandboxId[] = [];
    const d = deps({ tasks, sandboxes: { terminate: async (id) => void terminated.push(id) }, deliverControl: async () => Promise.reject(new Error("PUT /files: 409 Conflict")) });
    now = new Date();
    await expect(advanceJob(d, { job: c.job })).rejects.toThrow("409 Conflict");
    expect(terminated).toEqual([]);

    now = new Date(Date.now() + JOB_LIMITS.stoppedTurnAbandonMs + MINUTE);
    expect(await advanceJob(d, { job: c.job }), "a released sandbox leaves nothing to keep").toMatchObject({ waiting: "settled" });
    expect(terminated, "the driver never got the stop, so the sandbox goes").toEqual([sandboxId]);
    expect((await facts(`attempt:${c.job}#1`, "turn.ended")).map((f) => f.outcome)).toEqual(["cancelled"]);
    expect(await facts(`job:${c.job}`, "sandbox.released")).toHaveLength(1);
    expect(await jobRow(c)).toEqual({ stage: "failed", eventId: `stop:${c.job}#1` });
  }, 60_000);

  test("the turn is ended before its sandbox goes, so a runTurn follow that sees the sandbox gone cannot end it failed_sandbox", async () => {
    const c = await claim();
    const tasks = render(() => "running");
    await dispatchTurn(pg.db, tasks, c.turn);
    await record(c.turn, attached);
    expect(await recordIntent(pg.db, OWNER, c.job, { kind: "stop", requestId: randomUUID(), reason: "owner" })).toMatchObject({ ok: true });
    const endedAtTerminate: unknown[][] = [];
    const followSeesGone = async () => {
      endedAtTerminate.push((await facts(`attempt:${c.job}#1`, "turn.ended")).map((f) => f.outcome));
      // What runTurn's follow does when the sandbox vanishes under it: end the turn as the sandbox's failure.
      await endLostTurn(pg.db, c.turn, { settleMs: 0, otherwise: "failed_sandbox" });
    };
    const d = deps({ tasks, sandboxes: { terminate: followSeesGone }, deliverControl: async () => Promise.reject(new Error("PUT /files: 409 Conflict")) });
    now = new Date(Date.now() + JOB_LIMITS.stoppedTurnAbandonMs + MINUTE);
    await advanceJob(d, { job: c.job });
    expect(endedAtTerminate, "the stop's outcome is on record when the sandbox goes").toEqual([["cancelled"]]);
    expect((await facts(`attempt:${c.job}#1`, "turn.ended")).map((f) => f.outcome)).toEqual(["cancelled"]);
  }, 60_000);

  test("a terminate that fails after the stop's turn ended is retried by a later run until sandbox.released lands", async () => {
    const c = await claim();
    const tasks = render(() => "running");
    await dispatchTurn(pg.db, tasks, c.turn);
    await record(c.turn, attached);
    expect(await recordIntent(pg.db, OWNER, c.job, { kind: "stop", requestId: randomUUID(), reason: "owner" })).toMatchObject({ ok: true });
    const terminated: SandboxId[] = [];
    let down = true;
    const d = deps({
      tasks,
      keptSandboxMs: JOB_LIMITS.keptSandboxMs,
      sandboxes: { terminate: async (id) => (down ? Promise.reject(new Error("DELETE /sandboxes: 503 Service Unavailable")) : void terminated.push(id)) },
      deliverControl: async () => Promise.reject(new Error("PUT /files: 409 Conflict")),
    });
    now = new Date(Date.now() + JOB_LIMITS.stoppedTurnAbandonMs + MINUTE);
    await expect(advanceJob(d, { job: c.job })).rejects.toThrow("503");
    expect((await facts(`attempt:${c.job}#1`, "turn.ended")).map((f) => f.outcome), "the turn ended before the terminate failed").toEqual(["cancelled"]);
    expect(await facts(`job:${c.job}`, "sandbox.release_requested")).toMatchObject([{ sandbox_id: sandboxId, reason: "stop_undelivered" }]);
    expect(await facts(`job:${c.job}`, "sandbox.released")).toEqual([]);

    down = false;
    now = new Date(now.getTime() + 10 * MINUTE);
    expect(await advanceJob(d, { job: c.job }), "no live turn, no stop to act on, and still the sandbox goes before its kept window").toMatchObject({ waiting: "settled" });
    expect(terminated).toEqual([sandboxId]);
    expect(await facts(`job:${c.job}`, "sandbox.released")).toHaveLength(1);
    expect(await jobRow(c)).toEqual({ stage: "failed", eventId: `stop:${c.job}#1` });
  }, 60_000);

  test("a sandbox.released fenced out by another job-stream write is written again, never left unrecorded", async () => {
    const c = await claim();
    const tasks = render(() => "running");
    await dispatchTurn(pg.db, tasks, c.turn);
    await record(c.turn, attached);
    expect(await recordIntent(pg.db, OWNER, c.job, { kind: "stop", requestId: randomUUID(), reason: "owner" })).toMatchObject({ ok: true });
    let raced = 0;
    const racingWrite = async () => {
      raced++;
      await pg.db.transaction((tx) => insertEvents(tx, `job:${c.job}`, [{ type: reactorRecovered, source: "workflows", payload: { attempt: 1, n: 1 }, idempotencyKey: `race:${c.job}` }]));
    };
    const d = deps({ tasks, sandboxes: { terminate: racingWrite }, deliverControl: async () => Promise.reject(new Error("PUT /files: 409 Conflict")) });
    now = new Date(Date.now() + JOB_LIMITS.stoppedTurnAbandonMs + MINUTE);
    await advanceJob(d, { job: c.job });
    expect(raced).toBe(1);
    expect(await facts(`job:${c.job}`, "sandbox.released")).toHaveLength(1);
    expect((await loadJobProgress(pg.db, c.job, NO_LIMIT)).attempt.released).toBe(true);
  }, 60_000);

  test("a lost command whose stop-command keeps failing ends lost and terminates the sandbox once the stop deadline passes", async () => {
    const c = await claim();
    await record(c.turn, [...attached, { kind: "turn_ended", outcome: "failed_agent", lastSeq: 0, costUsd: null }]);
    await pg.db.transaction((tx) => moveStageNow(tx, c.job, { stage: "failed", eventId: reportMoveId(c.turn, 1) }));
    const requestId = randomUUID();
    expect(await recordIntent(pg.db, OWNER, c.job, { kind: "run_command", text: "sleep 1000", requestId })).toMatchObject({ ok: true });
    let over = false;
    const terminated: SandboxId[] = [];
    let stops = 0;
    const d = deps({
      tasks: render(() => (over ? "failed" : "running")),
      sandboxes: { terminate: async (id) => void terminated.push(id) },
      stopCommand: async () => {
        stops++;
        throw new Error("stop-command exited 1: processes of the command still run after SIGKILL");
      },
    });
    now = new Date();
    expect(await advanceJob(d, { job: c.job })).toMatchObject({ waiting: "command" });
    over = true;
    for (const minutes of [5, 7]) {
      now = new Date(Date.now() + minutes * MINUTE);
      await expect(advanceJob(d, { job: c.job })).rejects.toThrow("still run after SIGKILL");
    }
    expect(stops).toBe(2);
    expect(terminated).toEqual([]);

    now = new Date(Date.now() + COMMAND_STOP_DEADLINE_MS + MINUTE);
    expect(await advanceJob(d, { job: c.job })).toMatchObject({ waiting: "settled" });
    expect(stops, "past the deadline no stop is tried again").toBe(2);
    expect(terminated).toEqual([sandboxId]);
    const id = commandIdOf(c.job, c.attempt, requestId);
    expect(await facts(`attempt:${c.job}#1`, "command.ended")).toEqual([{ id, outcome: "lost", exit_code: null, bytes: 0, truncated: false }]);
    const p = await loadJobProgress(pg.db, c.job, NO_LIMIT);
    expect([p.commands.open, p.attempt.released, p.reactorFailure]).toEqual([null, true, null]);
  }, 60_000);

  test("on a job a person holds, the same command ends lost without terminating the sandbox, and the job says so", async () => {
    const c = await claim();
    await record(c.turn, [...attached, { kind: "turn_ended", outcome: "interrupted", lastSeq: 0, costUsd: null }]);
    expect(await recordIntent(pg.db, OWNER, c.job, { kind: "take_over", displaces: null, requestId: randomUUID() })).toMatchObject({ ok: true });
    const requestId = randomUUID();
    expect(await recordIntent(pg.db, OWNER, c.job, { kind: "run_command", text: "sleep 1000", requestId })).toMatchObject({ ok: true });
    let over = false;
    const terminated: SandboxId[] = [];
    let stops = 0;
    const d = deps({
      tasks: render(() => (over ? "failed" : "running")),
      sandboxes: { terminate: async (id) => void terminated.push(id) },
      stopCommand: async () => {
        stops++;
        throw new Error("stop-command exited 1");
      },
    });
    now = new Date();
    expect(await advanceJob(d, { job: c.job })).toMatchObject({ waiting: "command" });
    over = true;
    now = new Date(Date.now() + 5 * MINUTE);
    await expect(advanceJob(d, { job: c.job })).rejects.toThrow("stop-command exited 1");

    now = new Date(Date.now() + COMMAND_STOP_DEADLINE_MS + MINUTE);
    await advanceJob(d, { job: c.job });
    expect(stops, "past the deadline no stop is tried again").toBe(1);
    expect(terminated, "a held job's next turn and commands still need the sandbox").toEqual([]);
    const id = commandIdOf(c.job, c.attempt, requestId);
    expect(await facts(`attempt:${c.job}#1`, "command.ended")).toEqual([{ id, outcome: "lost", exit_code: null, bytes: 0, truncated: false }]);
    expect(await facts(`job:${c.job}`, "sandbox.released")).toEqual([]);
    expect((await facts(`job:${c.job}`, "reactor.failed")).map((f) => [f.step, f.retry_at === null])).toEqual([["end_lost_command", false], ["stop_command", true]]);
    const card = boardCard((await loadBoardRow(pg.db, c.job))!, now);
    expect(card.attention).toMatchObject({ kind: "stuck", gaveUp: true, text: "A command could not be stopped; the sandbox is left running: stop-command kept failing for 20 minutes after the command started, so whatever it started may still run." });
    expect(inboxItemOf(card, now)?.kind).toBe("stuck");
    const p = await loadJobProgress(pg.db, c.job, NO_LIMIT);
    expect([p.commands.open, p.attempt.released]).toEqual([null, false]);
  }, 60_000);
});
