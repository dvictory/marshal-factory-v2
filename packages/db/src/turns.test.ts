import { actorOf, attemptBranch, boardCard, type CredentialSource, factoryEventId, RecipeHash, RepoFullName, type RunStatus, SandboxId, SnapshotId, type TaskStarter, TURN_KINDS, type TurnId, type TurnProgress, turnPrompt } from "@factory/core";
import { type AgentEvent, MODEL_MAX, type ParsedLine, sandboxAttached, TASK_MAX, TEXT_MAX } from "@factory/events";
import { describeDb, freshDatabase, NO_LIMIT, started, type Started, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { asc, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pgDriver from "pg";
import { dispatchTurn, revivePr, reviveTurn } from "./dispatch";
import { type Claimed, claimJob } from "./jobs";
import { migrate } from "./migrate";
import { createDatabase, type Database, type Tx } from "./pool";
import { rebuild } from "./projections";
import { readStream } from "./read";
import { seedRepo } from "./repos";
import * as schemaModule from "./schema";
import { attempts, events, jobs, turns } from "./schema";
import { moveStage } from "./stage";
import { insertEvents, VersionConflict } from "./store";
import { attemptStream, jobStream, turnStream } from "./streams";
import { appendTurnLines, turnHead } from "./turn-log";
import { loadBoardRow } from "./board";
import { loadPrHandoff, recordPrResult } from "./pr";
import { requestTurn } from "./requests";
import { recordIntent } from "./intents";
import { loadJobProgress, recordJobFact } from "./job-progress";
import { loadTurnProgress, recordTurnFact, turnCostUsd, type TurnFact } from "./turns";
import { moveStageNow } from "./testing";

const OWNER = { actor: actorOf("owner"), role: "owner" } as const;

const repo = RepoFullName.parse("acme/web");
const usage = (cost: number): AgentEvent => ({ type: "agent.usage", payload: { session_cost_usd: cost, context_used: 1, context_size: 2 } });
const notice = (n: number): AgentEvent => ({ type: "driver.notice", payload: { level: "info", code: `n${n}`, message: "" } });
const line = (seq: number, event: AgentEvent = notice(seq)): ParsedLine => ({ kind: "event", seq, event });
const lines = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => line(from + i));
const sandboxId = SandboxId.parse("sbx-test1");
const snapshotId = SnapshotId.parse("snp-test1");

describeDb("turn storage on Postgres", () => {
  let database: TestDatabase;
  let pg: Database;

  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 6);
    await seedRepo(pg.db, RepoFullName.parse("acme/web"));
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  const claim = () => claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Create hello.txt", repo, claimedBy: "owner" }, NO_LIMIT).then(started);
  const ingest = (c: Started<Claimed>, batch: readonly ParsedLine[]) => pg.db.transaction((tx) => appendTurnLines(tx, { job: c.job, turn: c.turn }, batch));
  const keysOf = async (turn: TurnId) => (await readStream(pg.db, turnStream(turn))).map((e) => e.idempotencyKey);

  async function hold<T>(work: (tx: Tx) => Promise<T>) {
    const { promise: released, resolve: release } = Promise.withResolvers<void>();
    const { promise: result, resolve: ready } = Promise.withResolvers<T>();
    const done = pg.db.transaction(async (tx) => {
      ready(await work(tx));
      await released;
    });
    return { result: await result, release, done };
  }

  describe("appendTurnLines", () => {
    test("a re-ingested range stores nothing twice: 1..10 then 5..15 gives versions 1..15, each key once", async () => {
      const c = await claim();
      await ingest(c, lines(1, 10));
      const again = await ingest(c, lines(5, 15));
      expect(again.filter((r) => !r.inserted).map((r) => r.seq)).toEqual([5, 6, 7, 8, 9, 10]);
      expect(again.filter((r) => r.inserted).map((r) => r.seq)).toEqual([11, 12, 13, 14, 15]);
      expect((await readStream(pg.db, turnStream(c.turn))).map((e) => e.streamVersion)).toEqual(lines(1, 15).map((l) => l.seq));
      expect(new Set(await keysOf(c.turn)).size).toBe(15);
    });

    test("a skipped line is a VersionConflict, and the head stays where it was", async () => {
      const c = await claim();
      await ingest(c, lines(1, 3));
      await expect(ingest(c, [line(5)])).rejects.toBeInstanceOf(VersionConflict);
      expect(await turnHead(pg.db, c.turn)).toBe(3);
    });

    test("two transactions ingesting 1..50 at once insert each line exactly once between them", async () => {
      const c = await claim();
      const first = await hold((tx) => appendTurnLines(tx, { job: c.job, turn: c.turn }, lines(1, 20)));
      const second = ingest(c, lines(1, 50));
      await Bun.sleep(100);
      const firstInserted = first.result.filter((r) => r.inserted).map((r) => r.seq);
      first.release();
      await first.done;
      const late = await pg.db.transaction((tx) => appendTurnLines(tx, { job: c.job, turn: c.turn }, lines(21, 30)));
      const secondRows = await second;
      const inserted = [...firstInserted, ...late.filter((r) => r.inserted).map((r) => r.seq), ...secondRows.filter((r) => r.inserted).map((r) => r.seq)].sort((a, b) => a - b);
      expect(inserted).toEqual(lines(1, 50).map((l) => l.seq));
      expect((await readStream(pg.db, turnStream(c.turn))).map((e) => e.streamVersion)).toEqual(inserted);
    });

    test("a line another build stored as line.rejected stays the truth when this build parses it", async () => {
      const c = await claim();
      await ingest(c, [line(1), { kind: "rejected", seq: 2, type: "agent.future", reason: "unknown_type", detail: "agent.future is not a line event" }]);
      const [replayed] = await ingest(c, [line(2)]);
      expect(replayed).toMatchObject({ seq: 2, inserted: false, event: { type: "line.rejected", payload: { type: "agent.future" } } });
    });
  });

  describe("moveStage", () => {
    const at = (s: number) => new Date(Date.now() + s * 1_000);
    const stageEvents = async (c: Started<Claimed>) => (await readStream(pg.db, jobStream(c.job))).map((e) => e.type);
    const move = (c: Started<Claimed>, stage: "triage" | "implementing" | "verifying" | "merged", when: Date, eventId: string, attempt = 1) =>
      pg.db.transaction(async (tx) => moveStage(tx, c.job, { stage, at: when, eventId, branch: attemptBranch((await jobRow(c)).key, attempt) }));
    const jobRow = async (c: Started<Claimed>) => (await pg.db.select().from(jobs).where(eq(jobs.id, c.job)))[0]!;

    test("apply, each skip and a refusal record exactly the right event", async () => {
      const c = await claim();
      expect(await move(c, "implementing", at(1), "report:t:1")).toEqual({ outcome: "apply", cause: "report" });
      expect(await move(c, "implementing", at(2), "report:t:1")).toMatchObject({ outcome: "skip", reason: "already applied" });
      expect(await move(c, "triage", new Date(0), "report:other:2")).toMatchObject({ outcome: "skip", reason: "stale" });
      expect(await move(c, "triage", at(3), "report:t:3", 2)).toMatchObject({ outcome: "skip", reason: "earlier attempt" });
      expect(await move(c, "merged", at(4), "report:t:4")).toMatchObject({ outcome: "refuse" });
      expect(await stageEvents(c)).toEqual(["job.claimed", "job.stage_changed", "job.stage_refused"]);
      expect(await jobRow(c)).toMatchObject({ stage: "implementing", stageEventId: "report:t:1" });
    });

    test("an old report replayed after a newer one moves nothing", async () => {
      const c = await claim();
      await move(c, "implementing", at(1), "report:t:7");
      await move(c, "verifying", at(2), "report:t:12");
      expect(await move(c, "implementing", at(1), "report:t:7")).toMatchObject({ outcome: "skip" });
      expect(await jobRow(c)).toMatchObject({ stage: "verifying" });
    });
  });

  describe("recordTurnFact", () => {
    const facts: TurnFact[] = [
      { kind: "sandbox_reserved", name: "fx-x", recipeHash: null, baseBranch: "main" },
      { kind: "sandbox_attached", name: "fx-x", sandboxId, snapshotId, credential: "proxy" },
      { kind: "workspace_prepared", path: "/workspace/x", baseSha: "a".repeat(40), mode: "scratch" },
      { kind: "turn_started", runId: "trn-1", sandboxId, deadline: new Date("2026-11-24T15:00:00Z"), credential: "proxy" },
      { kind: "turn_ended", outcome: "failed_lost", lastSeq: 0, costUsd: null },
      { kind: "pr_dispatched", requestSeq: null, runId: "trn-2", generation: 1 },
    ];

    test("a sandbox attached before sandboxes recorded their credential reads as proxy for claude and unknown for another harness", async () => {
      for (const [harness, expected] of [["claude", "proxy"], ["codex", null]] as const) {
        const c = await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Create hello.txt", repo, claimedBy: "owner", harness }, NO_LIMIT).then(started);
        const p = await loadTurnProgress(pg.db, c.turn);
        await pg.db.transaction((tx) =>
          insertEvents(tx, attemptStream(c.job, c.attempt), [{ type: sandboxAttached, source: "workflows", payload: { name: "fx-legacy", sandbox_id: sandboxId, snapshot_id: snapshotId } }], { expectedVersion: p.attemptVersion }),
        );
        const after = await loadTurnProgress(pg.db, c.turn);
        expect(after.sandbox, harness).toMatchObject({ state: "attached", credential: expected });
      }
    });

    test("each fact twice is recorded once, and the failing end moves the job to failed once", async () => {
      const c = await claim();
      for (const fact of facts) {
        const p = await loadTurnProgress(pg.db, c.turn);
        expect(await recordTurnFact(pg.db, p, fact), fact.kind).toBe("recorded");
        expect(await recordTurnFact(pg.db, p, fact), `${fact.kind} again`).toBe("already");
        expect(await recordTurnFact(pg.db, await loadTurnProgress(pg.db, c.turn), fact), `${fact.kind} after a reload`).toBe("already");
      }
      const p = await loadTurnProgress(pg.db, c.turn);
      expect(p.turn.life).toEqual({ phase: "ended", outcome: "failed_lost" });
      expect(p.turn.prSettled).toBe(true);
      expect((await readStream(pg.db, jobStream(c.job))).map((e) => [e.type, (e.payload as { move_id?: string }).move_id])).toEqual([
        ["job.claimed", undefined],
        ["job.stage_changed", factoryEventId("turn_failed", c.turn)],
      ]);
      expect((await pg.db.select().from(jobs).where(eq(jobs.id, c.job)))[0]?.stage).toBe("failed");
    });

    test("a cancelled turn moves with stop:<job>#<attempt>, and job_settled then skips as already applied, with no job.stage_refused", async () => {
      const c = await claim();
      for (const fact of [...facts.slice(0, 4), { kind: "turn_ended", outcome: "cancelled", lastSeq: 0, costUsd: null } as const]) {
        expect(await recordTurnFact(pg.db, await loadTurnProgress(pg.db, c.turn), fact), fact.kind).toBe("recorded");
      }
      const stopMove = `stop:${c.job}#${c.attempt}`;
      expect((await pg.db.select().from(jobs).where(eq(jobs.id, c.job)))[0]).toMatchObject({ stage: "failed", stageEventId: stopMove });
      const p = await loadJobProgress(pg.db, c.job, NO_LIMIT);
      expect(await recordJobFact(pg.db, p, { kind: "job_settled", cause: "stop" }), "the reactor's own stop move is the turn's move").toBe("already");
      expect((await readStream(pg.db, jobStream(c.job))).map((e) => [e.type, (e.payload as { move_id?: string }).move_id])).toEqual([
        ["job.claimed", undefined],
        ["job.stage_changed", stopMove],
      ]);
    });

    test("the reserved sandbox pins the recipe, its setup result is folded once, and a failed setup fails the job with its step on the board", async () => {
      const c = await claim();
      const recipe = RecipeHash.parse("b".repeat(64));
      const failed = { ok: false, exitCode: 20, step: "a setup command failed", excerpt: "== setup 1 exited 1" } as const;
      const record = async (fact: TurnFact) => recordTurnFact(pg.db, await loadTurnProgress(pg.db, c.turn), fact);
      expect(await record({ kind: "sandbox_reserved", name: "fx-setup", recipeHash: recipe, baseBranch: "main" })).toBe("recorded");
      expect((await loadTurnProgress(pg.db, c.turn)).setup).toEqual({ state: "pending", recipe });
      for (const fact of facts.slice(1, 3)) expect(await record(fact)).toBe("recorded");
      expect(await record({ kind: "workspace_set_up", result: failed })).toBe("recorded");
      expect(await record({ kind: "workspace_set_up", result: { ok: true } }), "the first result stands").toBe("already");
      expect((await loadTurnProgress(pg.db, c.turn)).setup).toEqual({ state: "failed", recipe });
      expect(await record({ kind: "turn_ended", outcome: "failed_setup", lastSeq: 0, costUsd: null })).toBe("recorded");
      expect((await pg.db.select().from(jobs).where(eq(jobs.id, c.job)))[0]).toMatchObject({ stage: "failed", stageEventId: factoryEventId("turn_failed", c.turn) });
      const row = await loadBoardRow(pg.db, c.job);
      expect(row?.setupFailure).toEqual({ step: failed.step, exitCode: 20 });
      expect(row && boardCard(row).attention).toEqual({ kind: "failed", outcome: "failed_setup", setup: { step: failed.step, exitCode: 20 } });
    });

    test("a repo with no recipe pins none, so its attempt has no setup", async () => {
      const c = await claim();
      expect(await recordTurnFact(pg.db, await loadTurnProgress(pg.db, c.turn), facts[0]!)).toBe("recorded");
      expect((await loadTurnProgress(pg.db, c.turn)).setup).toEqual({ state: "none" });
      expect((await loadBoardRow(pg.db, c.job))?.setupFailure).toBeNull();
    });

    test("a stale attempt version is a conflict and writes nothing", async () => {
      const c = await claim();
      const stale = await loadTurnProgress(pg.db, c.turn);
      expect(await recordTurnFact(pg.db, stale, facts[0]!)).toBe("recorded");
      expect(await recordTurnFact(pg.db, stale, facts[1]!)).toBe("conflict");
      expect((await loadTurnProgress(pg.db, c.turn)).sandbox).toEqual({ state: "reserved", name: "fx-x" });
    });
  });

  describe("claimJob", () => {
    test("twice, and concurrently, claims one job, one attempt and one turn with the same ids", async () => {
      const draft = { source: "dashboard" as const, externalId: randomUUID(), task: "Create hello.txt", repo, claimedBy: "owner" };
      const [a, b] = await Promise.all([claimJob(pg.db, draft, NO_LIMIT).then(started), claimJob(pg.db, draft, NO_LIMIT).then(started)]);
      const c = await claimJob(pg.db, draft, NO_LIMIT).then(started);
      expect(b).toEqual(a);
      expect(c).toEqual(a);
      const rows = await pg.db.select({ type: events.type, stream: events.stream }).from(events).where(eq(events.job, a.job)).orderBy(asc(events.seq));
      expect(rows.map((r) => r.type)).toEqual(["job.claimed", "attempt.started", "turn.requested"]);
      expect(await pg.db.select().from(turns).where(eq(turns.job, a.job))).toHaveLength(1);
    });

    test("refuses a task whose prompt would not fit the driver's input and a model name the driver refuses, and claims the longest task that fits", async () => {
      const draft = { source: "dashboard" as const, repo, claimedBy: "owner" };
      const tooLong = randomUUID();
      await expect(claimJob(pg.db, { ...draft, externalId: tooLong, task: "x".repeat(TASK_MAX + 1) }, NO_LIMIT).then(started)).rejects.toThrow(/task/);
      await expect(claimJob(pg.db, { ...draft, externalId: tooLong, task: "ok", model: "m".repeat(MODEL_MAX + 1) }, NO_LIMIT).then(started)).rejects.toThrow(/model/);
      expect(await pg.db.select().from(jobs).where(eq(jobs.id, `dashboard:${tooLong}`))).toEqual([]);
      await claimJob(pg.db, { ...draft, externalId: randomUUID(), task: "x".repeat(TASK_MAX), model: "m".repeat(MODEL_MAX) }, NO_LIMIT).then(started);
      expect(TURN_KINDS.map((kind) => turnPrompt(kind, "x".repeat(TASK_MAX)).length <= TEXT_MAX)).toEqual(TURN_KINDS.map(() => true));
    });
  });

  describe("projections", () => {
    test("rebuild reproduces the attempts and turns rows of a full turn", async () => {
      const c = await claim();
      for (const fact of [
        { kind: "sandbox_reserved", name: "fx-y", recipeHash: null, baseBranch: "main" },
        { kind: "sandbox_attached", name: "fx-y", sandboxId, snapshotId, credential: "proxy" },
        { kind: "workspace_prepared", path: "/workspace/y", baseSha: "b".repeat(40), mode: "scratch" },
        { kind: "turn_started", runId: "trn-3", sandboxId, deadline: new Date("2026-11-24T15:00:00Z"), credential: "proxy" },
      ] satisfies TurnFact[]) {
        expect(await recordTurnFact(pg.db, await loadTurnProgress(pg.db, c.turn), fact)).toBe("recorded");
      }
      const ready: AgentEvent = { type: "session.ready", payload: { harness: "claude", harness_version: "0.110.1", session_id: "sess-1", resumed: false, mode: "bypassPermissions" } };
      await ingest(c, [line(1, ready), line(2, usage(0.0042)), line(3, { type: "driver.finished", payload: { stop: "end_turn", stopped_by: null, tokens: { input: 1, output: 2, cache_read: 0, cache_write: 0 }, error: null } })]);
      expect(await recordTurnFact(pg.db, await loadTurnProgress(pg.db, c.turn), { kind: "turn_ended", outcome: "done", lastSeq: 3, costUsd: 0.0042 })).toBe("recorded");

      const before = { attempts: await pg.db.select().from(attempts).where(eq(attempts.job, c.job)), turns: await pg.db.select().from(turns).where(eq(turns.job, c.job)) };
      expect(before.turns[0]).toMatchObject({ state: "done", sessionId: "sess-1", sessionCostUsd: 0.0042, outcome: "done", lastSeq: 3, costUsd: 0.0042, runId: "trn-3", credential: "proxy", inputTokens: 1, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 });
      expect(before.attempts[0]).toMatchObject({ sandboxName: "fx-y", sandboxId, snapshotId, workspacePath: "/workspace/y", sessionId: "sess-1" });
      await pg.db.update(turns).set({ state: "failed", sessionId: null, inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null });
      await rebuild(pg.db);
      expect({ attempts: await pg.db.select().from(attempts).where(eq(attempts.job, c.job)), turns: await pg.db.select().from(turns).where(eq(turns.job, c.job)) }).toEqual(before);
    });
    test("a driver that reports zero tokens leaves the turn's tokens unknown, and its last report wins", async () => {
      const c = await claim();
      const finished = (input: number): AgentEvent => ({ type: "driver.finished", payload: { stop: "error", stopped_by: null, tokens: { input, output: input, cache_read: 0, cache_write: 0 }, error: null } });
      const tokensOf = async () => (await pg.db.select({ input: turns.inputTokens, output: turns.outputTokens, cacheRead: turns.cacheReadTokens, cacheWrite: turns.cacheWriteTokens }).from(turns).where(eq(turns.id, c.turn)))[0];
      await ingest(c, [line(1, finished(0))]);
      expect(await tokensOf()).toEqual({ input: null, output: null, cacheRead: null, cacheWrite: null });
      await ingest(c, [line(2, finished(7))]);
      expect(await tokensOf()).toEqual({ input: 7, output: 7, cacheRead: 0, cacheWrite: 0 });
      await ingest(c, [line(3, finished(0))]);
      expect(await tokensOf()).toEqual({ input: null, output: null, cacheRead: null, cacheWrite: null });
    });
  });

  describe("dispatch and revive", () => {
    function fakeTasks(statuses: Map<string, RunStatus>): TaskStarter & { keys: string[] } {
      const runs = new Map<string, string>();
      const keys: string[] = [];
      return {
        keys,
        async start(_task, _args, key) {
          keys.push(key);
          const runId = runs.get(key) ?? `trn-${runs.size + 1}-${randomUUID().slice(0, 4)}`;
          runs.set(key, runId);
          statuses.set(runId, statuses.get(runId) ?? "running");
          return { runId };
        },
        status: async (runId) => statuses.get(runId) ?? "unknown",
        cancel: async () => "canceled" as const,
      };
    }

    test("revive dispatches generation 1, leaves a live run alone, replaces a dead one, and ignores a terminal turn", async () => {
      const c = await claim();
      const statuses = new Map<string, RunStatus>();
      const tasks = fakeTasks(statuses);
      const first = await reviveTurn(pg.db, tasks, c.turn);
      expect(first).toMatchObject({ dispatched: 1 });
      expect(await reviveTurn(pg.db, tasks, c.turn)).toBe("alive");
      statuses.set((first as { runId: string }).runId, "canceled");
      expect(await reviveTurn(pg.db, tasks, c.turn)).toMatchObject({ dispatched: 2 });
      expect(tasks.keys).toEqual([`runTurn:${c.turn}:1`, `runTurn:${c.turn}:2`]);
      const ended: TurnProgress = await loadTurnProgress(pg.db, c.turn);
      expect(await recordTurnFact(pg.db, ended, { kind: "turn_ended", outcome: "failed_start", lastSeq: 0, costUsd: null })).toBe("recorded");
      expect(await reviveTurn(pg.db, tasks, c.turn)).toBe("done");
    });

    test("a repeated dispatch of one generation records one turn.dispatched", async () => {
      const c = await claim();
      const tasks = fakeTasks(new Map());
      const a = await dispatchTurn(pg.db, tasks, c.turn);
      const b = await dispatchTurn(pg.db, tasks, c.turn);
      expect(b).toEqual(a);
      expect((await readStream(pg.db, `attempt:${c.job}#1`)).filter((e) => e.type === "turn.dispatched")).toHaveLength(1);
    });
  });

  describe("loadTurnProgress against a concurrent follower", () => {
    const finished: AgentEvent = { type: "driver.finished", payload: { stop: "end_turn", stopped_by: null, tokens: { input: 1, output: 2, cache_read: 0, cache_write: 0 }, error: null } };

    function dbRunningBefore(nthQuery: number, commit: () => Promise<unknown>) {
      const pool = new pgDriver.Pool({ connectionString: database.url, max: 1 });
      let n = 0;
      let fired = false;
      pool.on("connect", (client) => {
        const query = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
        client.query = (async (...args: unknown[]) => {
          if (n++ === nthQuery) {
            fired = true;
            await commit();
          }
          return query(...args);
        }) as unknown as typeof client.query;
      });
      return { db: drizzle({ client: pool, schema: schemaModule }), fired: () => fired, end: () => pool.end() };
    }

    test("a terminal line committed between any two of its reads is seen together with the head that holds it", async () => {
      const seen: { before: number; head: number; finished: boolean }[] = [];
      for (let before = 0; before < 10; before++) {
        const c = await claim();
        await ingest(c, lines(1, 2));
        const hooked = dbRunningBefore(before, () => ingest(c, [line(3, finished)]));
        const p = await loadTurnProgress(hooked.db, c.turn);
        await hooked.end();
        if (!hooked.fired()) break;
        seen.push({ before, head: p.turn.ingestedSeq, finished: p.turn.finished !== null });
      }
      expect(seen.length).toBeGreaterThan(1);
      expect(seen.filter((s) => s.finished !== (s.head === 3))).toEqual([]);
    });
  });

  describe("the end of a turn and its PR result", () => {
    const report = (stage: "waiting" | "implementing"): AgentEvent =>
      stage === "waiting"
        ? { type: "stage.reported", payload: { stage, summary: "edited hello.txt", question: { text: "Which greeting?", options: ["hi", "hello"] } } }
        : { type: "stage.reported", payload: { stage, summary: "back at it" } };

    async function doneTurn() {
      const c = await claim();
      for (const fact of [
        { kind: "sandbox_reserved", name: "fx-pr", recipeHash: null, baseBranch: "main" },
        { kind: "sandbox_attached", name: "fx-pr", sandboxId, snapshotId, credential: "proxy" },
        { kind: "workspace_prepared", path: "/workspace/pr", baseSha: "c".repeat(40), mode: "clone" },
      ] satisfies TurnFact[]) {
        expect(await recordTurnFact(pg.db, await loadTurnProgress(pg.db, c.turn), fact)).toBe("recorded");
      }
      return c;
    }
    const handoff = (c: Started<Claimed>) => loadPrHandoff(pg.db, { job: c.job, attempt: c.attempt, turn: c.turn, requestSeq: null });
    const prFacts = async (c: Started<Claimed>) =>
      (await readStream(pg.db, `attempt:${c.job}#1`)).filter((e) => e.type.startsWith("pr.")).map((e) => ({ type: e.type, reason: (e.payload as { reason?: string }).reason }));
    const stageOf = async (c: Started<Claimed>) => (await pg.db.select().from(jobs).where(eq(jobs.id, c.job)))[0]?.stage;

    test("loadTurnProgress folds the stage of the turn's last stage.reported line", async () => {
      const c = await doneTurn();
      expect((await loadTurnProgress(pg.db, c.turn)).turn.lastReport).toBeNull();
      await ingest(c, [line(1, report("waiting"))]);
      expect((await loadTurnProgress(pg.db, c.turn)).turn.lastReport).toBe("waiting");
      await ingest(c, [line(2, report("implementing"))]);
      expect((await loadTurnProgress(pg.db, c.turn)).turn.lastReport).toBe("implementing");
    });

    test("an empty change set records pr.failed no_changes and moves to waiting", async () => {
      const c = await doneTurn();
      const h = await handoff(c);
      await recordPrResult(pg.db, h, { kind: "empty" }, "trn-pr-1");
      await recordPrResult(pg.db, h, { kind: "empty" }, "trn-pr-1");
      expect(await prFacts(c)).toEqual([{ type: "pr.failed", reason: "no_changes" }]);
      expect(await stageOf(c)).toBe("waiting");
      expect((await loadTurnProgress(pg.db, c.turn)).turn.prSettled).toBe(true);
    });

    test("a PR result that lands after a stop failed the job is recorded and moves no stage, so no job.stage_refused", async () => {
      const c = await doneTurn();
      const h = await handoff(c);
      expect(await recordIntent(pg.db, OWNER, c.job, { kind: "stop", requestId: randomUUID(), reason: "owner" })).toMatchObject({ ok: true });
      await pg.db.transaction((tx) => moveStageNow(tx, c.job, { stage: "failed", eventId: `stop:${c.job}#${c.attempt}` }));
      await recordPrResult(pg.db, h, { kind: "opened", number: 9, url: "https://github.com/acme/web/pull/9", headSha: "d".repeat(40) }, "trn-pr-1");
      expect(await prFacts(c)).toEqual([{ type: "pr.opened", reason: undefined }]);
      expect(await stageOf(c)).toBe("failed");
      expect((await readStream(pg.db, jobStream(c.job))).filter((e) => e.type === "job.stage_refused")).toEqual([]);
    });

    async function endedTurn() {
      const c = await doneTurn();
      for (const fact of [
        { kind: "turn_started", runId: "trn-turn", sandboxId, deadline: new Date("2026-11-26T18:00:00Z"), credential: "proxy" },
        { kind: "turn_ended", outcome: "done", lastSeq: 0, costUsd: null },
      ] satisfies TurnFact[]) {
        expect(await recordTurnFact(pg.db, await loadTurnProgress(pg.db, c.turn), fact)).toBe("recorded");
      }
      return c;
    }
    const dispatchPr = async (c: Started<Claimed>, generation: number) =>
      expect(await recordTurnFact(pg.db, await loadTurnProgress(pg.db, c.turn), { kind: "pr_dispatched", requestSeq: null, runId: `trn-pr-${generation}`, generation })).toBe("recorded");
    const starter = (status: (runId: string) => Promise<RunStatus>): TaskStarter & { keys: string[] } => {
      const keys: string[] = [];
      return { keys, start: async (_task, _args, key) => (keys.push(key), { runId: `trn-${key}` }), status, cancel: async () => "canceled" as const };
    };

    test("revivePr refuses when the run it waited on recorded a reason a retry cannot fix, and starts no generation 3", async () => {
      const c = await endedTurn();
      const h = await handoff(c);
      await dispatchPr(c, 1);
      await recordPrResult(pg.db, h, { kind: "failed", reason: "not_installed", detail: "install the App" }, "trn-pr-1");
      await dispatchPr(c, 2);
      const tasks = starter(async (runId) => {
        if (runId === "trn-pr-2") await recordPrResult(pg.db, h, { kind: "failed", reason: "github_files", detail: ".github/workflows/ci.yml" }, "trn-pr-2");
        return "succeeded";
      });
      expect(await revivePr(pg.db, tasks, c.turn)).toEqual({ refused: "github_files" });
      expect(tasks.keys).toEqual([]);
      expect((await prFacts(c)).filter((f) => f.type === "pr.dispatched")).toHaveLength(2);
    });

    test("revivePr never opens a PR for a done turn whose last report is waiting", async () => {
      const c = await endedTurn();
      await ingest(c, [line(1, report("waiting"))]);
      const tasks = starter(async () => "succeeded");
      expect(await revivePr(pg.db, tasks, c.turn)).toBe("waiting");
      expect(tasks.keys).toEqual([]);
      expect(await prFacts(c)).toEqual([]);
    });

    test("revivePr refuses an older turn once a later turn was requested, even one requested while it waited on the run", async () => {
      const c = await endedTurn();
      const h = await handoff(c);
      await dispatchPr(c, 1);
      await recordPrResult(pg.db, h, { kind: "failed", reason: "not_installed", detail: "install the App" }, "trn-pr-1");
      const tasks = starter(async () => {
        const p = await loadTurnProgress(pg.db, c.turn);
        const at = { job: p.job, attempt: { n: p.attempt, version: p.attemptVersion } };
        const later = { kind: "steer", cause: { kind: "follow_up", after: c.turn }, prompt: "go on", model: null, resume: "previous" } as const;
        expect(await pg.db.transaction((tx) => requestTurn(tx, at, later, NO_LIMIT))).toMatchObject({ kind: "requested", n: 2 });
        return "succeeded";
      });
      expect(await revivePr(pg.db, tasks, c.turn)).toBe("superseded");
      expect(tasks.keys).toEqual([]);
      expect((await prFacts(c)).filter((f) => f.type === "pr.dispatched")).toHaveLength(1);
    });

    test("a Retry PR run that fails for the same reason records its own pr.failed, and a run that opens the PR moves the job to pr", async () => {
      const c = await doneTurn();
      const h = await handoff(c);
      const notInstalled = { kind: "failed", reason: "not_installed", detail: "install the App on acme/web" } as const;
      await recordPrResult(pg.db, h, notInstalled, "trn-pr-1");
      await recordPrResult(pg.db, h, notInstalled, "trn-pr-1");
      await recordPrResult(pg.db, h, notInstalled, "trn-pr-2");
      await recordPrResult(pg.db, h, { kind: "opened", number: 7, url: "https://github.com/acme/web/pull/7", headSha: "d".repeat(40) }, "trn-pr-3");
      expect(await prFacts(c)).toEqual([
        { type: "pr.failed", reason: "not_installed" },
        { type: "pr.failed", reason: "not_installed" },
        { type: "pr.opened", reason: undefined },
      ]);
      expect(await stageOf(c)).toBe("pr");
    });
  });

  describe("a turn's cost", () => {
    const ready = (sessionId: string, resumed: boolean): AgentEvent => ({ type: "session.ready", payload: { harness: "codex", harness_version: "1", session_id: sessionId, resumed, mode: "full-access" } });
    const waiting: AgentEvent = { type: "stage.reported", payload: { stage: "waiting", summary: "asked", question: { text: "Which greeting?", options: ["hi", "hello"] } } };
    const finished: AgentEvent = { type: "driver.finished", payload: { stop: "end_turn", stopped_by: null, tokens: { input: 1, output: 2, cache_read: 0, cache_write: 0 }, error: null } };

    async function runTurnOf(c: Started<Claimed>, turn: TurnId, session: AgentEvent, ...reports: number[]) {
      return runTurnOn("api_key", c, turn, session, ...reports);
    }

    async function runTurnOn(credential: CredentialSource, c: Started<Claimed>, turn: TurnId, session: AgentEvent, ...reports: number[]) {
      const p = await loadTurnProgress(pg.db, turn);
      expect(await recordTurnFact(pg.db, p, { kind: "turn_started", runId: `trn-${turn}`, sandboxId, deadline: new Date(Date.now() + 3_600_000), credential })).toBe("recorded");
      await pg.db.transaction((tx) => appendTurnLines(tx, { job: c.job, turn }, [session, ...reports.map(usage), waiting, finished].map((event, i) => line(i + 1, event))));
      const live = (await loadJobProgress(pg.db, c.job, NO_LIMIT)).spend.jobUsd;
      const ended = await loadTurnProgress(pg.db, turn);
      const costUsd = await turnCostUsd(pg.db, ended, 0);
      expect(await recordTurnFact(pg.db, ended, { kind: "turn_ended", outcome: "done", lastSeq: reports.length + 3, costUsd })).toBe("recorded");
      return { turn, costUsd, live, total: (await loadJobProgress(pg.db, c.job, NO_LIMIT)).spend.jobUsd };
    }

    async function nextTurn(c: Started<Claimed>, after: TurnId, resume: "previous" | { sessionId: string }) {
      const p = await loadTurnProgress(pg.db, after);
      const at = { job: p.job, attempt: { n: p.attempt, version: p.attemptVersion } };
      const requested = await pg.db.transaction((tx) => requestTurn(tx, at, { kind: "steer", cause: { kind: "follow_up", after }, prompt: "go on", model: null, resume }, NO_LIMIT));
      if (requested.kind !== "requested") throw new Error(`expected requested, got ${requested.kind}`);
      return requested.turn;
    }

    test("a non-Claude turn records its own share of the agent's cumulative session cost, and a new session starts from 0", async () => {
      const c = await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Create hello.txt", repo, claimedBy: "owner", harness: "codex" }, NO_LIMIT).then(started);
      for (const fact of [
        { kind: "sandbox_reserved", name: "fx-cost", recipeHash: null, baseBranch: "main" },
        { kind: "sandbox_attached", name: "fx-cost", sandboxId, snapshotId, credential: "api_key" },
        { kind: "workspace_prepared", path: "/workspace/cost", baseSha: "b".repeat(40), mode: "scratch" },
      ] satisfies TurnFact[]) {
        expect(await recordTurnFact(pg.db, await loadTurnProgress(pg.db, c.turn), fact)).toBe("recorded");
      }
      const first = await runTurnOf(c, c.turn, ready("sess-a", false), 0.2, 0.5);
      expect(first).toEqual({ turn: c.turn, costUsd: 0.5, live: 0.5, total: 0.5 });

      const resumed = await runTurnOf(c, await nextTurn(c, first.turn, "previous"), ready("sess-a", true), 0.65, 0.8);
      expect(resumed.costUsd, "the resumed session's report minus the previous turn's").toBeCloseTo(0.3, 10);
      expect(resumed.live, "a live turn counts only its own share too").toBeCloseTo(0.8, 10);
      expect(resumed.total).toBeCloseTo(0.8, 10);

      const fresh = await runTurnOf(c, await nextTurn(c, resumed.turn, { sessionId: "sess-gone" }), ready("sess-b", false), 0.25);
      expect(fresh.costUsd, "the agent could not load the session and started a new one").toBe(0.25);
      expect(fresh.total).toBeCloseTo(1.05, 10);

      const reset = await runTurnOf(c, await nextTurn(c, fresh.turn, "previous"), ready("sess-b", true), 0.1);
      expect(reset.costUsd, "a report below the previous turn's is never a negative cost").toBe(0);
    });

    test("a subscription turn records no cost and is left out of every dollar sum even while the agent reports an estimate, and keeps its tokens", async () => {
      const c = await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Create hello.txt", repo, claimedBy: "owner", harness: "codex" }, NO_LIMIT).then(started);
      for (const fact of [
        { kind: "sandbox_reserved", name: "fx-sub", recipeHash: null, baseBranch: "main" },
        { kind: "sandbox_attached", name: "fx-sub", sandboxId, snapshotId, credential: "subscription" },
        { kind: "workspace_prepared", path: "/workspace/sub", baseSha: "b".repeat(40), mode: "scratch" },
      ] satisfies TurnFact[]) {
        expect(await recordTurnFact(pg.db, await loadTurnProgress(pg.db, c.turn), fact)).toBe("recorded");
      }
      const metered = await runTurnOn("api_key", c, c.turn, ready("sess-a", false), 0.4);
      expect(metered.costUsd).toBe(0.4);

      const sub = await runTurnOn("subscription", c, await nextTurn(c, metered.turn, "previous"), ready("sess-a", true), 0.9, 1.5);
      expect(sub.costUsd, "the agent's own estimate is never recorded").toBeNull();
      expect(sub.live, "the live estimate is never summed").toBeCloseTo(0.4, 10);
      expect(sub.total).toBeCloseTo(0.4, 10);
      const [row] = await pg.db.select({ credential: turns.credential, costUsd: turns.costUsd }).from(turns).where(eq(turns.id, sub.turn));
      expect(row).toEqual({ credential: "subscription", costUsd: null });

      expect((await loadJobProgress(pg.db, c.job, NO_LIMIT)).spend).toEqual({ usd: 0.4, jobUsd: 0.4 });
      expect((await loadBoardRow(pg.db, c.job))?.spend.model, "only the key turn has a price").toMatchObject({ usd: 0.4, unpricedTokens: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }, unmeteredTurns: 0 });
    });

    test("a job whose turns all ran on a subscription shows no dollars on the board, never $0", async () => {
      const c = await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Create hello.txt", repo, claimedBy: "owner", harness: "claude" }, NO_LIMIT).then(started);
      for (const fact of [
        { kind: "sandbox_reserved", name: "fx-sub-only", recipeHash: null, baseBranch: "main" },
        { kind: "sandbox_attached", name: "fx-sub-only", sandboxId, snapshotId, credential: "subscription" },
        { kind: "workspace_prepared", path: "/workspace/sub-only", baseSha: "b".repeat(40), mode: "scratch" },
      ] satisfies TurnFact[]) {
        expect(await recordTurnFact(pg.db, await loadTurnProgress(pg.db, c.turn), fact)).toBe("recorded");
      }
      const sub = await runTurnOn("subscription", c, c.turn, ready("sess-c", false), 2);
      expect(sub.costUsd).toBeNull();
      const tokens = { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 };
      expect((await loadBoardRow(pg.db, c.job))?.spend.model).toEqual({ usd: null, tokens, unpricedTokens: tokens, unmeteredTurns: 0 });
      const before = await pg.db.select().from(turns).where(eq(turns.job, c.job));
      await pg.db.update(turns).set({ credential: null }).where(eq(turns.job, c.job));
      await rebuild(pg.db);
      expect(await pg.db.select().from(turns).where(eq(turns.job, c.job)), "db:rebuild reproduces the recorded credential").toEqual(before);
    });
  });
});
