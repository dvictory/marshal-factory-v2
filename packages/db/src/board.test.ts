import { AttemptNumber, awakeSeconds, boardCard, CommandId, SandboxId, SnapshotId, INBOX_FAILED_MAX_AGE_MS, inboxOf, QuestionId, RepoFullName, TurnId } from "@factory/core";
import { commandEnded, commandRequested, type ParsedLine, prDispatched, prFailed, turnRequested } from "@factory/events";
import { describeDb, freshDatabase, type TestDatabase, NO_LIMIT, started } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq, inArray, sql } from "drizzle-orm";
import { BOARD_LIMIT, listBoard, loadBoardRow } from "./board";
import { loadJobProgress, recordJobFact } from "./job-progress";
import { claimJob } from "./jobs";
import { migrate } from "./migrate";
import { createDatabase, type Database } from "./pool";
import { boardFactsProjection, drainBoardFacts, repairBoardFacts } from "./board-facts";
import { NO_PR_FOLD } from "./pr-fold";
import { checkRebuild, project, PROJECTIONS, rebuild } from "./projections";
import { seedRepo } from "./repos";
import { attempts, events, jobs, merges, turns } from "./schema";
import { prStateOf } from "./pr";
import { EVENT_COLUMNS, readStream, streamHead } from "./read";
import { insertEvents, type NewEvent } from "./store";
import { attemptStream } from "./streams";
import { appendTurnLines } from "./turn-log";
import { loadTurnProgress, recordTurnFact, type TurnFact } from "./turns";

describeDb("the board read", () => {
  let database: TestDatabase;
  let pg: Database;

  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 2);
    await seedRepo(pg.db, RepoFullName.parse("acme/web"));
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  const claim = (task: string) => claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task, repo: RepoFullName.parse("acme/web"), claimedBy: "test" }, NO_LIMIT).then(started);

  test("listBoard sums each turn's cost, or a live turn's share of its session cost, one row per job", async () => {
    const a = await claim("Sort the list");
    const b = await claim("Fix the header");
    await pg.db.update(turns).set({ state: "done", outcome: "done", costUsd: 0.1, sessionCostUsd: 0.5 }).where(eq(turns.id, a.turn));
    const second = TurnId.parse(`turn_${"c".repeat(24)}`);
    await pg.db.insert(turns).values({ id: second, job: a.job, attempt: 1, n: 2, kind: "steer", prompt: "and by date", state: "running", sessionCostUsd: 0.3, requestedAt: new Date() });

    const board = await listBoard(pg.db);
    expect(board.map((row) => row.id).sort()).toEqual([a.job, b.job].sort());
    const rowA = board.find((row) => row.id === a.job)!;
    expect(rowA.spend.model.usd).toBeCloseTo(0.4, 10);
    expect(rowA.turn, "the latest turn of the current attempt").toMatchObject({ kind: "steer", state: "running", outcome: null });
    expect(board.find((row) => row.id === b.job), "a turn with no cost yet sums to null").toMatchObject({ spend: { model: { usd: null, tokens: null, unpricedTokens: null, unmeteredTurns: 0 }, awake: [] }, stage: "queued", pr: null, turn: { kind: "start", state: "pending" } });
  });

  test("listBoard shows the tokens of a turn with no price, counts a silent one as not metered, and estimates the sandbox's awake time from its facts", async () => {
    const run = async (job: Awaited<ReturnType<typeof claim>>, lines: readonly ParsedLine[]) => {
      const facts: TurnFact[] = [
        { kind: "sandbox_attached", name: `fx-${job.turn.slice(-6)}`, sandboxId: SandboxId.parse("sbx-board1"), snapshotId: SnapshotId.parse("snp-board1"), credential: "proxy" },
        { kind: "turn_started", runId: "trn-board", sandboxId: SandboxId.parse("sbx-board1"), deadline: new Date(Date.now() + 3_600_000), credential: "proxy" },
      ];
      for (const fact of facts) await recordTurnFact(pg.db, await loadTurnProgress(pg.db, job.turn), fact);
      await pg.db.transaction((tx) => appendTurnLines(tx, { job: job.job, turn: job.turn }, lines));
      await recordTurnFact(pg.db, await loadTurnProgress(pg.db, job.turn), { kind: "turn_ended", outcome: "done", lastSeq: lines.length, costUsd: null });
    };
    const finished = (input: number, output: number): ParsedLine => ({ kind: "event", seq: 1, event: { type: "driver.finished", payload: { stop: "end_turn", stopped_by: null, tokens: { input, output, cache_read: 0, cache_write: 0 }, error: null } } });
    const tokened = await claim("Count the tokens");
    const silent = await claim("Say nothing");
    await run(tokened, [finished(1200, 40)]);
    await run(silent, [finished(0, 0)]);

    const board = await listBoard(pg.db);
    const spendOf = (job: string) => board.find((row) => row.id === job)!.spend;
    const tokens = { input: 1200, output: 40, cacheRead: 0, cacheWrite: 0 };
    expect(spendOf(tokened.job).model).toEqual({ usd: null, tokens, unpricedTokens: tokens, unmeteredTurns: 0 });
    expect(spendOf(silent.job).model).toEqual({ usd: null, tokens: null, unpricedTokens: null, unmeteredTurns: 1 });
    const awake = spendOf(tokened.job).awake;
    const seconds = awakeSeconds(awake, Date.now() + 3_600_000);
    expect(seconds, "attach to turn end, plus the 15 minute idle tail").toBeGreaterThanOrEqual(900);
    expect(seconds).toBeLessThan(960);
    expect(awakeSeconds(awake, Date.now()), "the tail stops at now").toBeLessThan(60);
    expect((await listBoard(pg.db, undefined, new Date(Date.now() + 5_000))).find((row) => row.id === tokened.job)!.spend, "a later read with no new fact carries the same spend").toEqual(spendOf(tokened.job));
  });

  test("a clock row that fails its schema is skipped, and the board and the job's row still read", async () => {
    const job = await claim("Break the clock");
    const stream = attemptStream(job.job, AttemptNumber.parse(1));
    await pg.db.execute(sql`insert into events (stream, stream_version, job, type, version, source, payload) values (${stream}, ${(await streamHead(pg.db, stream)) + 1}, ${job.job}, 'command.started', 1, 'test', ${JSON.stringify({ id: 42 })}::jsonb)`);
    expect((await listBoard(pg.db)).find((row) => row.id === job.job)?.spend.awake).toEqual([]);
    expect((await loadBoardRow(pg.db, job.job))?.spend.awake).toEqual([]);
  });

  test("listBoard and loadBoardRow carry the job's model, and null for the harness default", async () => {
    const named = await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Use a named model", repo: RepoFullName.parse("acme/web"), claimedBy: "test", harness: "codex", model: "gpt-6.2-sol" }, NO_LIMIT).then(started);
    const plain = await claim("Use the default model");
    const board = new Map((await listBoard(pg.db)).map((row) => [row.id, row]));
    expect(board.get(named.job)).toMatchObject({ harness: "codex", model: "gpt-6.2-sol" });
    expect(board.get(plain.job)).toMatchObject({ harness: "claude", model: null });
    expect((await loadBoardRow(pg.db, named.job))?.model).toBe("gpt-6.2-sol");
  });

  test("listBoard carries the latest turn's PR failure until a later openPr run of that turn is dispatched", async () => {
    const a = await claim("Install first");
    const stream = attemptStream(a.job, AttemptNumber.parse(1));
    const record = (facts: NewEvent[]) => pg.db.transaction(async (tx) => insertEvents(tx, stream, facts, { expectedVersion: await streamHead(tx, stream) }));
    const prFailureOf = async () => (await listBoard(pg.db)).find((row) => row.id === a.job)?.prFailure;
    expect(await prFailureOf()).toBeNull();
    await record([{ type: prFailed, source: "workflows", payload: { turn_id: a.turn, reason: "not_installed", detail: "install the App" }, idempotencyKey: `f1:${a.turn}` }]);
    expect(await prFailureOf()).toBe("not_installed");
    await record([{ type: prDispatched, source: "factory", payload: { turn_id: a.turn, request_seq: null, run_id: "trn-2", generation: 2 }, idempotencyKey: `d2:${a.turn}` }]);
    expect(await prFailureOf()).toBeNull();
    await record([{ type: prFailed, source: "workflows", payload: { turn_id: a.turn, reason: "not_installed", detail: "install the App" }, idempotencyKey: `f2:${a.turn}` }]);
    expect(await prFailureOf()).toBe("not_installed");
    const second = TurnId.parse(`turn_${"d".repeat(24)}`);
    await pg.db.insert(turns).values({ id: second, job: a.job, attempt: 1, n: 2, kind: "answer", prompt: "go on", state: "pending", requestedAt: new Date() });
    expect(await prFailureOf(), "an earlier turn's failure").toBeNull();
  });

  test("the board row says whether the current attempt dispatched a PR, which a Retry job reads GitHub for", async () => {
    const a = await claim("Ask for a PR");
    const stream = attemptStream(a.job, AttemptNumber.parse(1));
    const dispatched = async () => [(await listBoard(pg.db)).find((row) => row.id === a.job)?.prDispatched, (await loadBoardRow(pg.db, a.job))?.prDispatched];
    expect(await dispatched()).toEqual([false, false]);
    await pg.db.transaction(async (tx) =>
      insertEvents(tx, stream, [{ type: prDispatched, source: "factory", payload: { turn_id: a.turn, request_seq: null, run_id: "trn-1" }, idempotencyKey: `d1:${a.turn}` }], { expectedVersion: await streamHead(tx, stream) }),
    );
    expect(await dispatched()).toEqual([true, true]);
  });

  test("a command stays unpushed on the board row after a later turn's open_failed, and is pushed by a settled empty diff", async () => {
    const a = await claim("Run the fixer");
    const stream = attemptStream(a.job, AttemptNumber.parse(1));
    const record = (facts: NewEvent[]) => pg.db.transaction(async (tx) => insertEvents(tx, stream, facts, { expectedVersion: await streamHead(tx, stream) }));
    const id = CommandId.parse(`cmd_${"e".repeat(24)}`);
    const requested = (turn: TurnId, n: number): NewEvent => ({ type: turnRequested, source: "factory", payload: { turn_id: turn, n, kind: "steer", prompt: "push it", model: null } });
    const failed = (turn: TurnId, reason: "open_failed" | "no_changes"): NewEvent => ({ type: prFailed, source: "workflows", payload: { turn_id: turn, reason, detail: reason } });
    const unpushed = async () => {
      const row = (await loadBoardRow(pg.db, a.job))!;
      return { row: row.commands.unpushed.length, acts: boardCard(row).acts.commandsUnpushed, progress: (await loadJobProgress(pg.db, a.job, NO_LIMIT)).commands.unpushed.length };
    };
    const T2 = TurnId.parse(`${a.turn}-2`);
    const T3 = TurnId.parse(`${a.turn}-3`);
    await record([
      { type: commandRequested, source: "web", payload: { id, text: "npm run fix", by: "user:owner", request_id: randomUUID() } },
      { type: commandEnded, source: "workflows", payload: { id, outcome: "ok", exit_code: 0, bytes: 0, truncated: false } },
      requested(T2, 2),
      failed(T2, "open_failed"),
    ]);
    expect(await unpushed(), "a retriable failure pushed nothing").toEqual({ row: 1, acts: 1, progress: 1 });
    await record([requested(T3, 3), failed(T3, "no_changes")]);
    expect(await unpushed(), "the tree had nothing left to push").toEqual({ row: 0, acts: 0, progress: 0 });
  });
});

describeDb("the board read past its limit", () => {
  let database: TestDatabase;
  let pg: Database;

  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 2);
    await seedRepo(pg.db, RepoFullName.parse("acme/web"));
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  const claim = (task: string) => claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task, repo: RepoFullName.parse("acme/web"), claimedBy: "test" }, NO_LIMIT).then(started);
  const now = new Date();
  const inboxJobs = async (limit?: number) => inboxOf((await listBoard(pg.db, limit, now)).map((row) => boardCard(row, now)), now).map((item) => item.card.id).sort();

  test("listBoard holds every older job with an inbox item, and leaves out a failed job past INBOX_FAILED_MAX_AGE_MS, so the inbox and its badge match an unlimited read", async () => {
    const old = new Date("2020-01-01T00:00:00Z");
    const [failed, asked, review, idle, revert, quiet] = [await claim("Old failure"), await claim("Old question"), await claim("Old review"), await claim("Old interruption"), await claim("Old failed revert"), await claim("Old and quiet")];
    const [held, busy] = [await claim("Old hold, idle past DRIVER_IDLE_MS"), await claim("Old hold, its driver just acted")];
    const [lastWeek, atTheAge] = [await claim("Failed six days ago"), await claim("Failed exactly INBOX_FAILED_MAX_AGE_MS ago")];
    for (let i = 0; i < BOARD_LIMIT; i++) await claim(`Recent ${i}`);
    const set = (job: string, values: Partial<typeof jobs.$inferInsert>) => pg.db.update(jobs).set({ stageAt: old, ...values }).where(eq(jobs.id, job));
    await set(failed.job, { stage: "failed", stageEventId: "turn_failed:old" });
    await set(lastWeek.job, { stage: "failed", stageEventId: "turn_failed:last-week", stageAt: new Date(now.getTime() - 6 * 24 * 3_600_000) });
    await set(atTheAge.job, { stage: "failed", stageEventId: "turn_failed:at-the-age", stageAt: new Date(now.getTime() - INBOX_FAILED_MAX_AGE_MS) });
    await set(asked.job, { stage: "waiting", question: { id: QuestionId.parse(`q:${asked.turn}:1`), source: "agent", text: "Which file?", options: [], turn: asked.turn, asked_at: old.toISOString() } });
    await set(review.job, { stage: "pr", prState: "open", checks: { kind: "read", value: { kind: "success", names: ["test"] } }, decision: { headSha: "a".repeat(40), outcome: "would_merge", blockers: [], reasons: [] } });
    await set(idle.job, { stage: "implementing" });
    await pg.db.update(turns).set({ state: "done", outcome: "interrupted" }).where(eq(turns.id, idle.turn));
    await set(revert.job, { stage: "merged" });
    await pg.db.insert(merges).values({ job: revert.job, attempt: 1, number: 7, sha: "b".repeat(40), via: "factory", at: old, watchState: "revert_failed", watchDetail: "conflict" });
    await set(quiet.job, { stage: "merged" });
    await set(held.job, { stage: "implementing", driver: "user:alice", driverSince: old, driverActiveAt: old });
    await set(busy.job, { stage: "implementing", driver: "user:alice", driverSince: old, driverActiveAt: new Date() });

    const expected = [asked, review, idle, revert, held, lastWeek, atTheAge].map((c) => c.job).sort();
    expect(await inboxJobs(10_000), "every item, read without a limit").toEqual(expected);
    expect(await inboxJobs(), "the same items under the board limit").toEqual(expected);
    const board = await listBoard(pg.db, BOARD_LIMIT, now);
    expect(board.length, "the newest rows plus the older rows with an item").toBe(BOARD_LIMIT + expected.length);
    expect(board.some((row) => row.id === failed.job), "an old failed job with nothing else for a person stays off").toBe(false);
    expect(board.some((row) => row.id === quiet.job), "an old job with nothing for a person stays off").toBe(false);
    expect(board.some((row) => row.id === busy.job), "a hold whose driver is active is not an item").toBe(false);
  }, 60_000);
});

describeDb("the board's projected facts", () => {
  let database: TestDatabase;
  let pg: Database;

  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 4);
    await seedRepo(pg.db, RepoFullName.parse("acme/web"));
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  const claim = (task: string) => claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task, repo: RepoFullName.parse("acme/web"), claimedBy: "test" }, NO_LIMIT).then(started);
  const sandboxId = SandboxId.parse("sbx-facts1");

  test("each card fact folds from its event into a column: the board reads the same after db:rebuild, and db:rebuild --check finds no difference", async () => {
    const a = await claim("Fold the facts");
    const record = async (fact: TurnFact) => recordTurnFact(pg.db, await loadTurnProgress(pg.db, a.turn), fact);
    const facts: TurnFact[] = [
      { kind: "sandbox_reserved", name: "fx-facts", recipeHash: null, baseBranch: "main" },
      { kind: "sandbox_attached", name: "fx-facts", sandboxId, snapshotId: SnapshotId.parse("snp-facts1"), credential: "proxy" },
      { kind: "workspace_prepared", path: "/workspace/facts", baseSha: "a".repeat(40), mode: "scratch" },
      { kind: "turn_started", runId: "trn-facts", sandboxId, deadline: new Date(Date.now() + 3_600_000), credential: "proxy" },
    ];
    for (const fact of facts) expect(await record(fact)).toBe("recorded");
    const stream = attemptStream(a.job, AttemptNumber.parse(1));
    await pg.db.transaction(async (tx) =>
      insertEvents(tx, stream, [{ type: commandRequested, source: "web", payload: { id: CommandId.parse(`cmd_${"f".repeat(24)}`), text: "ls", by: "user:owner", request_id: randomUUID() } }], { expectedVersion: await streamHead(tx, stream) }),
    );
    expect(await record({ kind: "turn_ended", outcome: "done", lastSeq: 0, costUsd: null })).toBe("recorded");
    expect(await record({ kind: "pr_dispatched", requestSeq: null, runId: "trn-pr", generation: 1 })).toBe("recorded");

    const live = (await loadBoardRow(pg.db, a.job))!;
    const [claimed] = await pg.db.execute<{ tx: string }>(sql`select tx::text as tx from events where stream = ${`job:${a.job}`} and type = 'job.claimed'`).then((r) => r.rows);
    const [ended] = await pg.db.select({ at: turns.endedAt }).from(turns).where(eq(turns.id, a.turn));
    expect(live).toMatchObject({ claimTx: claimed!.tx, lastActivityAt: ended!.at, sandboxLive: true, prPushing: true, prDispatched: true, commands: { open: { text: "ls" } } });

    expect(await recordJobFact(pg.db, await loadJobProgress(pg.db, a.job, NO_LIMIT), { kind: "sandbox_released", sandboxId })).toBe("recorded");
    expect((await loadBoardRow(pg.db, a.job))?.sandboxLive, "a released sandbox is no longer live").toBe(false);

    const check = await checkRebuild(pg.db);
    expect(check.tables.filter((t) => Object.keys(t.differing).length > 0)).toEqual([]);
    const before = await listBoard(pg.db);
    await rebuild(pg.db);
    expect(await listBoard(pg.db)).toEqual(before);
  });

  test("facts an older build left behind heal from the log: repairBoardFacts refolds every stream whose facts_version trails its head, and db:rebuild --check agrees again", async () => {
    const a = await claim("Survive the deploy");
    const record = async (fact: TurnFact) => recordTurnFact(pg.db, await loadTurnProgress(pg.db, a.turn), fact);
    for (const fact of [
      { kind: "sandbox_reserved", name: "fx-heal", recipeHash: null, baseBranch: "main" },
      { kind: "sandbox_attached", name: "fx-heal", sandboxId, snapshotId: SnapshotId.parse("snp-heal1"), credential: "proxy" },
      { kind: "workspace_prepared", path: "/workspace/heal", baseSha: "b".repeat(40), mode: "scratch" },
      { kind: "turn_started", runId: "trn-heal", sandboxId, deadline: new Date(Date.now() + 3_600_000), credential: "proxy" },
    ] satisfies TurnFact[])
      expect(await record(fact)).toBe("recorded");
    const before = (await loadBoardRow(pg.db, a.job))!;

    const olderBuild = PROJECTIONS.filter((projection) => projection !== boardFactsProjection);
    const appendAsOlderBuild = (stream: string, type: string, payload: unknown) =>
      pg.db.transaction(async (tx) => {
        const { rows } = await tx.execute<{ seq: string }>(
          sql`insert into events (stream, stream_version, job, type, version, source, payload) select ${stream}, coalesce(max(stream_version), 0) + 1, ${a.job}, ${type}, 1, 'older', ${JSON.stringify(payload)}::jsonb from events where stream = ${stream} returning seq`,
        );
        const [event] = await tx.select(EVENT_COLUMNS).from(events).where(eq(events.seq, Number(rows[0]!.seq)));
        await project(tx, event!, olderBuild);
      });
    const attempt = attemptStream(a.job, AttemptNumber.parse(1));
    await appendAsOlderBuild(attempt, "turn.ended", { turn_id: a.turn, outcome: "done", last_seq: 0, cost_usd: null });
    await appendAsOlderBuild(attempt, "pr.dispatched", { turn_id: a.turn, request_seq: null, run_id: "trn-heal-pr" });
    await appendAsOlderBuild(`job:${a.job}`, "sandbox.released", { attempt: 1, sandbox_id: sandboxId });

    const stale = (await loadBoardRow(pg.db, a.job))!;
    expect(stale, "the older build moved the turn but not the card facts").toMatchObject({ turn: { state: "done" }, sandboxLive: true, prPushing: false, prDispatched: false, lastActivityAt: before.lastActivityAt });
    expect((await checkRebuild(pg.db)).tables.filter((t) => Object.keys(t.differing).length > 0).map((t) => t.table).sort()).toEqual(["attempts", "jobs", "turns"]);

    expect(await repairBoardFacts(pg.db)).toEqual({ repaired: 2, busy: 0 });
    const healed = (await loadBoardRow(pg.db, a.job))!;
    const [ended] = await pg.db.select({ at: turns.endedAt }).from(turns).where(eq(turns.id, a.turn));
    expect(healed).toMatchObject({ sandboxLive: false, prPushing: true, prDispatched: true, lastActivityAt: ended!.at });
    expect((await checkRebuild(pg.db)).tables.filter((t) => Object.keys(t.differing).length > 0)).toEqual([]);
    expect(await repairBoardFacts(pg.db), "a healed log has nothing left to repair").toEqual({ repaired: 0, busy: 0 });

    expect(await record({ kind: "pr_dispatched", requestSeq: null, runId: "trn-heal-pr2", generation: 2 })).toBe("recorded");
    expect(await repairBoardFacts(pg.db), "this build's own appends keep facts_version at the head").toEqual({ repaired: 0, busy: 0 });
  });

  test("a pr.failed stored before its run's pr.dispatched keeps the turn failed, as prStateOf reads it, and db:rebuild --check agrees", async () => {
    const a = await claim("Fail fast");
    const stream = attemptStream(a.job, AttemptNumber.parse(1));
    const record = (facts: NewEvent[]) => pg.db.transaction(async (tx) => insertEvents(tx, stream, facts, { expectedVersion: await streamHead(tx, stream) }));
    await record([{ type: prFailed, source: "workflows", payload: { turn_id: a.turn, reason: "open_failed", detail: "boom" }, idempotencyKey: `pr-failed:${a.turn}:trn-fast:open_failed` }]);
    await record([{ type: prDispatched, source: "factory", payload: { turn_id: a.turn, request_seq: null, run_id: "trn-fast" }, idempotencyKey: `pr-dispatched:${a.turn}:trn-fast` }]);
    expect(prStateOf(await readStream(pg.db, stream, 0, 1_000), a.turn)).toBe("failed");
    expect(await loadBoardRow(pg.db, a.job)).toMatchObject({ prFailure: "open_failed", prPushing: false, prDispatched: true });
    expect((await checkRebuild(pg.db)).tables.filter((t) => Object.keys(t.differing).length > 0)).toEqual([]);
  });

  test("a refold never waits while it holds a lock: beside an open PR dispatch it leaves the stream busy, and many at once end consistent with no deadlock", async () => {
    const a = await claim("Race the repair");
    const stream = attemptStream(a.job, AttemptNumber.parse(1));
    const stale = () => pg.db.update(attempts).set({ factsVersion: 0 }).where(eq(attempts.job, a.job));
    const dispatch = (run: string, generation: number) =>
      pg.db.transaction(async (tx) => insertEvents(tx, stream, [{ type: prDispatched, source: "factory", payload: { turn_id: a.turn, request_seq: null, run_id: run, generation } }], { expectedVersion: await streamHead(tx, stream) }));

    await stale();
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let inserted!: () => void;
    const open = new Promise<void>((resolve) => (inserted = resolve));
    const writer = pg.db.transaction(async (tx) => {
      await insertEvents(tx, stream, [{ type: prDispatched, source: "factory", payload: { turn_id: a.turn, request_seq: null, run_id: "trn-held" } }], { expectedVersion: await streamHead(tx, stream) });
      inserted();
      await held;
    });
    await open;
    expect(await repairBoardFacts(pg.db), "the dispatch holds the attempt, so the refold steps aside").toEqual({ repaired: 0, busy: 1 });
    release();
    await writer;

    for (let generation = 2; generation <= 9; generation++) {
      await stale();
      const outcomes = await Promise.allSettled([dispatch(`trn-${generation}`, generation), repairBoardFacts(pg.db)]);
      expect(outcomes.filter((o) => o.status === "rejected").map((o) => String((o as PromiseRejectedResult).reason))).toEqual([]);
    }
    await repairBoardFacts(pg.db);
    expect(await repairBoardFacts(pg.db)).toEqual({ repaired: 0, busy: 0 });
    expect((await loadBoardRow(pg.db, a.job))?.prPushing).toBe(true);
    expect((await checkRebuild(pg.db)).tables.filter((t) => Object.keys(t.differing).length > 0)).toEqual([]);
  });

  test("drainBoardFacts refolds only the streams stale when it starts and stops at its budget, while an older build keeps making streams stale", async () => {
    const claimed = [await claim("Drain one"), await claim("Drain two"), await claim("Drain three")];
    const ids = claimed.map((c) => c.job);
    const makeStale = () => Promise.all([pg.db.update(attempts).set({ factsVersion: 0 }).where(inArray(attempts.job, ids)), pg.db.update(jobs).set({ factsVersion: 0 }).where(inArray(jobs.id, ids))]);
    await makeStale();
    let writing = true;
    const olderBuild = (async () => {
      while (writing) {
        await makeStale();
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    })();
    try {
      const started = performance.now();
      const drained = await drainBoardFacts(pg.db, 5_000);
      expect(performance.now() - started, "one pass over the start's stale streams, however many the writer makes stale meanwhile").toBeLessThan(5_000);
      expect(drained.repaired + drained.busy + drained.left).toBeGreaterThanOrEqual(ids.length * 2);
      expect(drained.left).toBe(0);
    } finally {
      writing = false;
      await olderBuild;
    }

    await makeStale();
    let now = 0;
    const tick = () => (now += 1_000);
    const bounded = await drainBoardFacts(pg.db, 2_500, tick);
    expect(bounded.repaired + bounded.busy, "the budget stops the pass, and reconcile takes the rest").toBe(2);
    expect(bounded.left).toBeGreaterThan(0);
    await drainBoardFacts(pg.db);
    expect((await checkRebuild(pg.db)).tables.filter((t) => Object.keys(t.differing).length > 0)).toEqual([]);
  });

  test("a turn outcome, watch state or PR failure this build does not know degrades its card, an unreadable row leaves the board, and every other card still reads", async () => {
    const [failed, merged, waiting, broken, plain] = [await claim("A newer outcome"), await claim("A newer watch"), await claim("A newer PR failure"), await claim("Unreadable"), await claim("Plain")];
    await pg.db.update(turns).set({ state: "failed", outcome: "failed_from_the_future" as never }).where(eq(turns.id, failed.turn));
    await pg.db.update(jobs).set({ stage: "failed", stageEventId: `report:${"z".repeat(2_000)}` }).where(eq(jobs.id, failed.job));
    await pg.db.update(jobs).set({ stage: "merged" }).where(eq(jobs.id, merged.job));
    await pg.db.insert(merges).values({ job: merged.job, attempt: 1, number: 7, via: "factory", at: new Date(), watchState: "a_watch_from_the_future" as never });
    await pg.db.update(turns).set({ prFold: { ...NO_PR_FOLD, state: "failed", failure: "a_failure_from_the_future" } }).where(eq(turns.id, waiting.turn));
    await pg.db.update(jobs).set({ stage: "waiting" }).where(eq(jobs.id, waiting.job));
    await pg.db.update(jobs).set({ driver: "not an actor", driverSince: new Date(), driverActiveAt: new Date() }).where(eq(jobs.id, broken.job));

    const now = new Date();
    const board = await listBoard(pg.db, undefined, now);
    const cards = new Map(board.map((row) => [row.id, boardCard(row, now)]));
    const ours = new Set<string>([failed.job, merged.job, waiting.job, broken.job, plain.job]);
    expect([...cards.keys()].filter((id) => ours.has(id)).sort(), "the unreadable row is left off, every other card reads").toEqual([failed.job, merged.job, waiting.job, plain.job].sort());
    expect(board.find((row) => row.id === failed.job)?.turn?.outcome, "an unknown outcome reads as none").toBeNull();
    expect(cards.get(failed.job)?.acts.dismissible, "a failed item whose key is too long for an ItemKey has no Dismiss").toBeNull();
    expect(board.find((row) => row.id === merged.job)?.watch, "an unknown watch state reads as no watch").toBeNull();
    expect(board.find((row) => row.id === waiting.job)?.prFailure).toBeNull();
    expect(inboxOf([...cards.values()], now).map((item) => item.card.id)).not.toContain(failed.job);
    expect(await loadBoardRow(pg.db, merged.job)).toMatchObject({ watch: null });
  });
});
