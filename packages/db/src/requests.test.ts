import { actorOf, controlIdOf, fingerprintOf, freshRunMemory, nextJobStep, snapshotOf, type PrObservation, RepoFullName, SandboxId, SnapshotId, TurnId, untrusted } from "@factory/core";
import { type AgentEvent, commandRequested, driverChanged, type ParsedLine, prPushing, turnRequested } from "@factory/events";
import { describeDb, freshDatabase, NO_LIMIT, started, type Started, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { loadBoardRow } from "./board";
import { recordCommandFact } from "./commands";
import { recordIntent } from "./intents";
import { loadJobProgress } from "./job-progress";
import { type Claimed, claimJob } from "./jobs";
import { migrate } from "./migrate";
import { loadPrHandoff, recordPrHead, recordPrResult, Superseded } from "./pr";
import { createDatabase, type Database } from "./pool";
import { readStream } from "./read";
import { seedRepo } from "./repos";
import { jobsAhead, requestTurn, type TurnRequest } from "./requests";
import * as schema from "./schema";
import { insertEvents } from "./store";
import { attemptStream, jobStream } from "./streams";
import { appendTurnLines } from "./turn-log";
import { loadTurnProgress, recordTurnFact, type TurnFact } from "./turns";

const sandboxId = SandboxId.parse("sbx-req1");

describeDb("requestTurn on Postgres", () => {
  let database: TestDatabase;
  let pg: Database;

  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 6);
    await seedRepo(pg.db, RepoFullName.parse("acme/web"));
    const foreign = await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Left waiting by another test", repo: RepoFullName.parse("acme/web"), claimedBy: "owner" }, 0);
    expect(foreign.turn, "every test here shares the queue with an older job it did not create").toBeNull();
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  const claim = () => claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Say the word", repo: RepoFullName.parse("acme/web"), claimedBy: "owner" }, NO_LIMIT).then(started);

  type Report = Extract<AgentEvent, { type: "stage.reported" }>["payload"];
  const WAITING: Report = { stage: "waiting", summary: "said the word", question: { text: "Anything else?", options: ["no", "yes"] } };

  /** Ends the turn done. By default it reported waiting, so it opens no PR and the next turn may start. */
  async function finish(turn: TurnId, sessionId: string, report: Report | null = WAITING) {
    for (const fact of [
      { kind: "sandbox_reserved", name: "fx-req", recipeHash: null, baseBranch: "main" },
      { kind: "sandbox_attached", name: "fx-req", sandboxId, snapshotId: SnapshotId.parse("snp-req1"), credential: "proxy" },
      { kind: "workspace_prepared", path: "/workspace/req", baseSha: "c".repeat(40), mode: "clone" },
    ] satisfies TurnFact[]) {
      await recordTurnFact(pg.db, await loadTurnProgress(pg.db, turn), fact);
    }
    const started = await loadTurnProgress(pg.db, turn);
    await recordTurnFact(pg.db, started, { kind: "turn_started", runId: "trn-1", sandboxId, deadline: new Date(Date.now() + 60_000), credential: "proxy" });
    const job = started.job.id;
    const ready = { type: "session.ready", payload: { harness: "claude", harness_version: "1", session_id: sessionId, resumed: false, mode: "m" } } as const;
    const lines: ParsedLine[] = [{ kind: "event", seq: 1, event: ready }];
    if (report) lines.push({ kind: "event", seq: 2, event: { type: "stage.reported", payload: report } });
    await pg.db.transaction((tx) => appendTurnLines(tx, { job, turn }, lines));
    await recordTurnFact(pg.db, await loadTurnProgress(pg.db, turn), { kind: "turn_ended", outcome: "done", lastSeq: lines.length, costUsd: null });
  }

  async function at(turn: TurnId) {
    const p = await loadTurnProgress(pg.db, turn);
    return { job: p.job, attempt: { n: p.attempt, version: p.attemptVersion } };
  }

  const followUp = (after: TurnId): TurnRequest => ({ kind: "steer", cause: { kind: "follow_up", after }, prompt: "what was the word?", model: null, resume: "previous" });
  const request = async (after: TurnId) => pg.db.transaction(async (tx) => requestTurn(tx, await at(after), followUp(after), NO_LIMIT));
  const requestedTurns = async (c: Started<Claimed>) => (await readStream(pg.db, attemptStream(c.job, c.attempt))).filter((e) => e.type === turnRequested.type).map((e) => turnRequested.payload.parse(e.payload));

  test("a new cause creates turn n + 1, resuming the latest earlier session", async () => {
    const c = await claim();
    await finish(c.turn, "sess-1");
    const result = await request(c.turn);
    expect(result).toMatchObject({ kind: "requested", n: 2, resume: { sessionId: "sess-1" } });
    expect((await requestedTurns(c)).map(({ n, cause, resume }) => ({ n, cause, resume }))).toEqual([
      { n: 1, cause: undefined, resume: undefined },
      { n: 2, cause: { kind: "follow_up", after: c.turn }, resume: { session_id: "sess-1" } },
    ]);
  });

  test("the same cause returns already, with the turn it produced", async () => {
    const c = await claim();
    await finish(c.turn, "sess-1");
    const first = await request(c.turn);
    if (first.kind !== "requested") throw new Error(`expected requested, got ${first.kind}`);
    await finish(first.turn, "sess-2");
    expect(await request(c.turn)).toEqual({ kind: "already", turn: first.turn });
    expect(await requestedTurns(c)).toHaveLength(2);
  });

  test("a live turn returns busy", async () => {
    const c = await claim();
    expect(await request(c.turn)).toEqual({ kind: "busy", turn: c.turn });
    expect(await requestedTurns(c)).toHaveLength(1);
  });

  test("a done turn that will open a PR returns busy until runTurn dispatches its openPr", async () => {
    const c = await claim();
    await finish(c.turn, "sess-1", { stage: "verifying", summary: "checks pass" });
    expect(await request(c.turn)).toEqual({ kind: "busy", turn: c.turn });
  });

  test("a done turn whose openPr is dispatched and unsettled returns busy, and a settled one does not", async () => {
    const c = await claim();
    await finish(c.turn, "sess-1");
    await recordTurnFact(pg.db, await loadTurnProgress(pg.db, c.turn), { kind: "pr_dispatched", requestSeq: null, runId: "trn-pr-1", generation: 1 });
    expect(await request(c.turn)).toEqual({ kind: "busy", turn: c.turn });
    const handoff = await loadPrHandoff(pg.db, { job: c.job, attempt: c.attempt, turn: c.turn, requestSeq: null });
    await recordPrResult(pg.db, handoff, { kind: "failed", reason: "not_installed", detail: "install the App" }, "trn-pr-1");
    expect(await request(c.turn)).toMatchObject({ kind: "requested", n: 2 });
  });

  test("a factory turn request while a driver is set returns conflict, and an owner's steer does not", async () => {
    const c = await claim();
    await finish(c.turn, "sess-1");
    const alice = actorOf("alice");
    await pg.db.transaction((tx) => insertEvents(tx, jobStream(c.job), [{ type: driverChanged, source: "web", payload: { attempt: 1, how: "take_over", driver: alice, previous: null, note: null, by: alice, request_id: randomUUID() } }]));
    expect(await request(c.turn), "a follow-up is the factory's").toEqual({ kind: "conflict" });
    expect(await requestedTurns(c)).toHaveLength(1);
    const control = controlIdOf("steer", new Date(), randomUUID());
    const steer: TurnRequest = { kind: "steer", cause: { kind: "steer", control }, prompt: "Use the v2 API.", model: null, resume: "previous" };
    expect(await pg.db.transaction(async (tx) => requestTurn(tx, await at(c.turn), steer, NO_LIMIT))).toMatchObject({ kind: "requested", n: 2 });
  });

  describe("a command and a turn on one attempt", () => {
    const alice = { actor: actorOf("alice"), role: "member" } as const;
    const steerOf = (): TurnRequest => ({ kind: "steer", cause: { kind: "steer", control: controlIdOf("steer", new Date(), randomUUID()) }, prompt: "Use the v2 API.", model: null, resume: "previous" });
    async function heldAfterTurn() {
      const c = await claim();
      await finish(c.turn, "sess-1");
      await pg.db.transaction((tx) => insertEvents(tx, jobStream(c.job), [{ type: driverChanged, source: "web", payload: { attempt: 1, how: "take_over", driver: alice.actor, previous: null, note: null, by: alice.actor, request_id: randomUUID() } }]));
      return c;
    }
    const runCommand = (c: Started<Claimed>) => recordIntent(pg.db, alice, c.job, { kind: "run_command", text: "bun test", requestId: randomUUID() });

    test("requestTurn is busy while a command is open, and requests the turn once it ended", async () => {
      const c = await heldAfterTurn();
      const loaded = await at(c.turn);
      const ran = await runCommand(c);
      expect(ran).toMatchObject({ ok: true });
      const opened = (await readStream(pg.db, attemptStream(c.job, c.attempt))).find((e) => e.type === commandRequested.type);
      const command = { job: c.job, attempt: c.attempt, id: commandRequested.payload.parse(opened?.payload).id };
      expect(await pg.db.transaction(async (tx) => requestTurn(tx, await at(c.turn), steerOf(), NO_LIMIT)), "requested, before a run").toEqual({ kind: "busy", command: command.id });
      expect(await pg.db.transaction((tx) => requestTurn(tx, loaded, steerOf(), NO_LIMIT)), "a load from before the command is busy too, not a turn beside it").toEqual({ kind: "busy", command: command.id });
      await recordCommandFact(pg.db, command, { kind: "started", runId: "trn-cmd" });
      expect(await pg.db.transaction(async (tx) => requestTurn(tx, await at(c.turn), steerOf(), NO_LIMIT)), "running").toEqual({ kind: "busy", command: command.id });
      await recordCommandFact(pg.db, command, { kind: "ended", outcome: "ok", exitCode: 0, bytes: 12, truncated: false });
      expect(await pg.db.transaction(async (tx) => requestTurn(tx, await at(c.turn), steerOf(), NO_LIMIT))).toMatchObject({ kind: "requested", n: 2 });
    });

    test("a steer's turn and a command that race get one winner", async () => {
      const c = await heldAfterTurn();
      const { promise: released, resolve: release } = Promise.withResolvers<void>();
      const { promise: inserted, resolve: turnInserted } = Promise.withResolvers<void>();
      const turn = pg.db.transaction(async (tx) => {
        const result = await requestTurn(tx, await at(c.turn), steerOf(), NO_LIMIT);
        turnInserted();
        await released;
        return result;
      });
      await inserted;
      const command = runCommand(c);
      const waiting = async () => (await pg.db.execute<{ n: number }>(sql`select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`)).rows[0]?.n ?? 0;
      for (let polls = 0; (await waiting()) < 1; polls++) {
        if (polls > 400) throw new Error("the command never waited on the turn's append");
        await Bun.sleep(5);
      }
      release();
      const [requested, ran] = await Promise.all([turn, command]);
      expect(requested).toMatchObject({ kind: "requested", n: 2 });
      expect(ran, "the command's append conflicts, and its retry sees the live turn").toEqual({ ok: false, refusal: "turn_live" });
      const types = (await readStream(pg.db, attemptStream(c.job, c.attempt))).map((e) => e.type);
      expect(types.filter((t) => t === commandRequested.type)).toHaveLength(0);

      const d = await heldAfterTurn();
      const stale = await at(d.turn);
      expect(await runCommand(d)).toMatchObject({ ok: true });
      expect(await pg.db.transaction((tx) => requestTurn(tx, stale, steerOf(), NO_LIMIT)), "a turn decided before the command lands is busy").toMatchObject({ kind: "busy" });
      expect((await requestedTurns(d)).map((t) => t.n)).toEqual([1]);
    });
  });

  test("a stale attempt version returns conflict and writes nothing", async () => {
    const c = await claim();
    const stale = await at(c.turn);
    await finish(c.turn, "sess-1");
    expect(await pg.db.transaction((tx) => requestTurn(tx, stale, followUp(c.turn), NO_LIMIT))).toEqual({ kind: "conflict" });
    expect(await requestedTurns(c)).toHaveLength(1);
  });

  test("an explicit session id is frozen as given", async () => {
    const c = await claim();
    await finish(c.turn, "sess-1");
    const result = await pg.db.transaction(async (tx) => requestTurn(tx, await at(c.turn), { ...followUp(c.turn), resume: { sessionId: "not-a-session" } }, NO_LIMIT));
    expect(result).toMatchObject({ kind: "requested", resume: { sessionId: "not-a-session" } });
  });

  test("two concurrent callers get one turn", async () => {
    const c = await claim();
    await finish(c.turn, "sess-1");
    const loaded = await at(c.turn);
    const { promise: released, resolve: release } = Promise.withResolvers<void>();
    const { promise: inserted, resolve: firstInserted } = Promise.withResolvers<void>();
    const first = pg.db.transaction(async (tx) => {
      const result = await requestTurn(tx, loaded, followUp(c.turn), NO_LIMIT);
      firstInserted();
      await released;
      return result;
    });
    await inserted;
    const sameCause = pg.db.transaction((tx) => requestTurn(tx, loaded, followUp(c.turn), NO_LIMIT));
    const otherCause = pg.db.transaction((tx) => requestTurn(tx, loaded, { ...followUp(c.turn), cause: { kind: "follow_up", after: TurnId.parse("turn_other") } }, NO_LIMIT));
    const waiting = async () => (await pg.db.execute<{ n: number }>(sql`select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`)).rows[0]?.n ?? 0;
    for (let polls = 0; (await waiting()) < 2; polls++) {
      if (polls > 400) throw new Error("the two later callers never waited on the first insert");
      await Bun.sleep(5);
    }
    release();
    const [won, same, other] = await Promise.all([first, sameCause, otherCause]);
    expect(won).toMatchObject({ kind: "requested", n: 2 });
    expect(same).toEqual({ kind: "already", turn: won.kind === "requested" ? won.turn : c.turn });
    expect(other, "the lock serializes the callers, so the second cause sees the first's live turn").toEqual({ kind: "busy", turn: won.kind === "requested" ? won.turn : c.turn });
    expect((await requestedTurns(c)).map((t) => t.n)).toEqual([1, 2]);
  });

  test("two transactions racing for the last slot give one requested and one no_slot", async () => {
    const live = async () => (await pg.db.execute<{ n: number }>(sql`select count(distinct job)::int as n from turns where state in ('pending', 'running')`)).rows[0]?.n ?? 0;
    const queued = async () => claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Wait for a slot", repo: RepoFullName.parse("acme/web"), claimedBy: "owner" }, await live());
    const liveBefore = await live();
    const [a, b] = [await queued(), await queued()];
    expect([a.turn, b.turn], "both claims found every slot taken").toEqual([null, null]);
    const max = (await jobsAhead(pg.db, a.job)) + 1;
    const start = (c: Claimed) => ({ job: { id: c.job }, attempt: { n: c.attempt, version: 1 } });
    const startTurn: TurnRequest = { kind: "start", cause: { kind: "start" }, prompt: "Wait for a slot", model: null, resume: "previous" };

    const { promise: released, resolve: release } = Promise.withResolvers<void>();
    const { promise: counted, resolve: firstCounted } = Promise.withResolvers<void>();
    const first = pg.db.transaction(async (tx) => {
      const result = await requestTurn(tx, start(a), startTurn, max);
      firstCounted();
      await released;
      return result;
    });
    await counted;
    const second = pg.db.transaction((tx) => requestTurn(tx, start(b), startTurn, max));
    const waitingOnLock = async () => (await pg.db.execute<{ n: number }>(sql`select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event = 'advisory'`)).rows[0]?.n ?? 0;
    for (let polls = 0; (await Promise.race([second.then(() => true), Bun.sleep(5).then(() => false)])) === false && (await waitingOnLock()) < 1; polls++) {
      if (polls > 400) throw new Error("the second request neither finished nor waited");
    }
    release();
    const results = await Promise.all([first, second]);
    expect(results.map((r) => r.kind)).toEqual(["requested", "no_slot"]);
    expect(await live(), "only the winner took a slot").toBe(liveBefore + 1);
    const turns = async (c: Claimed) => pg.db.select({ id: schema.turns.id }).from(schema.turns).where(eq(schema.turns.job, c.job));
    expect([(await turns(a)).length, (await turns(b)).length]).toEqual([1, 0]);
  });

  test("one CI-fix turn per head under two concurrent reactors", async () => {
    const c = await claim();
    const head = "d".repeat(40);
    await finish(c.turn, "sess-1", { stage: "verifying", summary: "checks pass" });
    await recordTurnFact(pg.db, await loadTurnProgress(pg.db, c.turn), { kind: "pr_dispatched", requestSeq: null, runId: "trn-pr-1", generation: 1 });
    await recordPrResult(pg.db, await loadPrHandoff(pg.db, { job: c.job, attempt: c.attempt, turn: c.turn, requestSeq: null }), { kind: "opened", number: 7, url: "https://github.com/acme/web/pull/7", headSha: head }, "trn-pr-1");
    const now = new Date(Date.now() + 20 * 60_000);
    const red: PrObservation = {
      at: now, number: 7, state: "open", draft: false, headSha: head, baseRef: "main", author: "factory[bot]", mergedSha: null, mergedBy: null, mergeable: "mergeable",
      checks: { kind: "read", value: { kind: "failure", failed: [{ name: "test", runId: 41 }] } }, bugbot: { state: "pending" }, reviews: [], files: [], filesTruncated: false,
    };
    const evidence = { key: `ci_fix:${head}`, read: { kind: "ci" as const, ci: { checks: [], unread: [untrusted("test", 200, 1)], unavailable: null } } };
    const reactor = async () => {
      const p = await loadJobProgress(pg.db, c.job, NO_LIMIT);
      const observed = { ...p, pr: p.pr && { ...p.pr, observed: { fingerprint: fingerprintOf(snapshotOf(red)), state: "open" as const, author: red.author } } };
      const step = nextJobStep(observed, { ...freshRunMemory(), pr: red, evidence }, now);
      if (step.kind !== "request_turn") throw new Error(`expected request_turn, got ${JSON.stringify(step)}`);
      return { p, step };
    };
    const [one, two] = [await reactor(), await reactor()];
    expect(one.p.job.stage).toBe("pr");
    expect(two.step).toEqual(one.step);
    const turnOf = (r: Awaited<ReturnType<typeof reactor>>) => ({ kind: r.step.kindOf, cause: r.step.cause, prompt: r.step.prompt, model: null, resume: "previous", move: r.step.move }) as const;

    const { promise: released, resolve: release } = Promise.withResolvers<void>();
    const { promise: inserted, resolve: firstInserted } = Promise.withResolvers<void>();
    const first = pg.db.transaction(async (tx) => {
      const result = await requestTurn(tx, one.p, turnOf(one), NO_LIMIT);
      firstInserted();
      await released;
      return result;
    });
    await inserted;
    const second = pg.db.transaction((tx) => requestTurn(tx, two.p, turnOf(two), NO_LIMIT));
    const waitingOnLock = async () => (await pg.db.execute<{ n: number }>(sql`select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event = 'advisory'`)).rows[0]?.n ?? 0;
    for (let polls = 0; (await waitingOnLock()) < 1; polls++) {
      if (polls > 400) throw new Error("the second reactor never waited on the first");
      await Bun.sleep(5);
    }
    release();
    const [won, lost] = await Promise.all([first, second]);
    expect(won).toMatchObject({ kind: "requested", n: 2 });
    expect(lost).toEqual({ kind: "already", turn: won.kind === "requested" ? won.turn : c.turn });
    const turns = await requestedTurns(c);
    expect(turns.map((t) => [t.n, t.kind, t.cause])).toEqual([
      [1, "start", undefined],
      [2, "ci_fix", { kind: "ci_fix", head, round: 1 }],
    ]);
    const [job] = await pg.db.select({ stage: schema.jobs.stage, stageEventId: schema.jobs.stageEventId, rounds: schema.jobs.rounds }).from(schema.jobs).where(eq(schema.jobs.id, c.job));
    expect(job).toEqual({ stage: "implementing", stageEventId: `ci_failed:${head}`, rounds: { ciFix: 1, conflict: 0, review: 0 } });
    const after = await reactor().catch((error: Error) => error.message);
    expect(after, "a third reactor dispatches the one turn and requests no other").toContain(`got {"kind":"dispatch_turn"`);
  });

  async function retriableFailure(c: Started<Claimed>) {
    await finish(c.turn, "sess-1", { stage: "verifying", summary: "checks pass" });
    await recordTurnFact(pg.db, await loadTurnProgress(pg.db, c.turn), { kind: "pr_dispatched", requestSeq: null, runId: "trn-pr-1", generation: 1 });
    const handoff = await loadPrHandoff(pg.db, { job: c.job, attempt: c.attempt, turn: c.turn, requestSeq: null });
    await recordPrResult(pg.db, handoff, { kind: "failed", reason: "not_installed", detail: "install the App" }, "trn-pr-1");
    return handoff;
  }

  test("recordPrHead refuses a turn that a later turn superseded after its openPr loaded the handoff, before the ref moves", async () => {
    const c = await claim();
    const handoff = await retriableFailure(c);
    expect(handoff.superseded).toBe(false);
    expect(await request(c.turn)).toMatchObject({ kind: "requested", n: 2 });
    await expect(recordPrHead(pg.db, handoff, "d".repeat(40))).rejects.toBeInstanceOf(Superseded);
    expect((await readStream(pg.db, attemptStream(c.job, c.attempt))).filter((e) => e.type === prPushing.type)).toEqual([]);
    expect((await loadPrHandoff(pg.db, { job: c.job, attempt: c.attempt, turn: c.turn, requestSeq: null })).superseded).toBe(true);
  });

  test("a pushing openPr of the latest turn returns busy, so no turn starts under its push", async () => {
    const c = await claim();
    const handoff = await retriableFailure(c);
    await recordPrHead(pg.db, handoff, "d".repeat(40));
    expect(await request(c.turn)).toEqual({ kind: "busy", turn: c.turn });
  });

  test("recordPrResult refuses a superseded turn's result and leaves the stage to the later turn", async () => {
    const c = await claim();
    const handoff = await retriableFailure(c);
    expect(await request(c.turn)).toMatchObject({ kind: "requested", n: 2 });
    const [before] = await pg.db.select({ stage: schema.jobs.stage }).from(schema.jobs).where(eq(schema.jobs.id, c.job));
    await expect(recordPrResult(pg.db, handoff, { kind: "opened", number: 7, url: "https://github.com/acme/web/pull/7", headSha: "d".repeat(40) }, "trn-pr-2")).rejects.toBeInstanceOf(Superseded);
    expect((await readStream(pg.db, attemptStream(c.job, c.attempt))).filter((e) => e.type === "pr.opened")).toEqual([]);
    expect(await pg.db.select({ stage: schema.jobs.stage }).from(schema.jobs).where(eq(schema.jobs.id, c.job))).toEqual(before ? [before] : []);
  });

  test("a pr.dispatched recorded after its run's pr.opened leaves the turn settled, and a requested turn wakes the job", async () => {
    const c = await claim();
    await finish(c.turn, "sess-1", { stage: "verifying", summary: "checks pass" });
    await recordPrResult(pg.db, await loadPrHandoff(pg.db, { job: c.job, attempt: c.attempt, turn: c.turn, requestSeq: null }), { kind: "opened", number: 7, url: "https://github.com/acme/web/pull/7", headSha: "d".repeat(40) }, "trn-pr-1");
    await recordTurnFact(pg.db, await loadTurnProgress(pg.db, c.turn), { kind: "pr_dispatched", requestSeq: null, runId: "trn-pr-1", generation: 1 });
    const woken = (await pg.db.select().from(schema.jobWakes).where(eq(schema.jobWakes.job, c.job)))[0]?.version ?? 0;
    expect(await request(c.turn)).toMatchObject({ kind: "requested", n: 2 });
    expect((await pg.db.select().from(schema.jobWakes).where(eq(schema.jobWakes.job, c.job)))[0]?.version).toBe(woken + 1);
  });

  test("a retried openPr that fails before its pr.dispatched is recorded leaves the turn settled, so the next turn may start", async () => {
    const c = await claim();
    const handoff = await retriableFailure(c);
    await recordPrResult(pg.db, handoff, { kind: "failed", reason: "not_installed", detail: "still not installed" }, "trn-pr-2");
    await recordTurnFact(pg.db, await loadTurnProgress(pg.db, c.turn), { kind: "pr_dispatched", requestSeq: null, runId: "trn-pr-2", generation: 2 });
    expect((await loadBoardRow(pg.db, c.job))?.prPushing, "the board agrees: no openPr is in flight for the Command box").toBe(false);
    expect(await request(c.turn)).toMatchObject({ kind: "requested", n: 2 });
  });

  test("the board row counts an openPr in flight until its run settles", async () => {
    const c = await claim();
    await finish(c.turn, "sess-1", { stage: "verifying", summary: "checks pass" });
    await recordTurnFact(pg.db, await loadTurnProgress(pg.db, c.turn), { kind: "pr_dispatched", requestSeq: null, runId: "trn-pr-1", generation: 1 });
    expect((await loadBoardRow(pg.db, c.job))?.prPushing).toBe(true);
    const handoff = await loadPrHandoff(pg.db, { job: c.job, attempt: c.attempt, turn: c.turn, requestSeq: null });
    await recordPrResult(pg.db, handoff, { kind: "failed", reason: "not_installed", detail: "install the App" }, "trn-pr-1");
    expect((await loadBoardRow(pg.db, c.job))?.prPushing).toBe(false);
  });

  test("a retried openPr that pushes and fails before its pr.dispatched is recorded leaves the turn settled", async () => {
    const c = await claim();
    const handoff = await retriableFailure(c);
    await recordPrHead(pg.db, handoff, "d".repeat(40));
    await recordPrResult(pg.db, handoff, { kind: "failed", reason: "not_installed", detail: "still not installed" }, "trn-pr-2");
    expect(await request(c.turn)).toMatchObject({ kind: "requested", n: 2 });
  });
});
