import { actorOf, awakeSeconds, factoryEventId, ItemKey, type JobId, type Period, RepoFullName, type RetentionPolicy, SandboxId, SLACK_SYNC, SnapshotId } from "@factory/core";
import { type ParsedLine, prOpened } from "@factory/events";
import { parseDelivery } from "@factory/github";
import { describeDb, freshDatabase, NO_LIMIT, signWebhook, started, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { listBoard } from "./board";
import { type JobListFilter, listJobs, NO_JOB_FILTER } from "./job-list";
import { recordDelivery } from "./deliveries";
import { recordIntent } from "./intents";
import { loadJobProgress, recordJobFact } from "./job-progress";
import { claimJob, type JobDraft } from "./jobs";
import { migrate } from "./migrate";
import { createDatabase, type Database, type Db } from "./pool";
import { checkRebuild } from "./projections";
import { readStream } from "./read";
import { seedRepo } from "./repos";
import { sealingKeysFrom } from "./sealed";
import { resolveSlackMessage } from "./slack-messages";
import { saveSourceConnection } from "./source-connections";
import { isPruned, JobPruned, loadPrunedJob, pruneDeliveries, retainJob, retentionCandidates } from "./retention";
import { retryFailedJob } from "./retry-fixture";
import { jobs, jobWakes, llmCalls, llmClosedTurns, prunedJobs, prunedTurns, slackMessages, type SourceConnectionState } from "./schema";
import { jobSpends, spendSummary, turnSpendUsd } from "./spend";
import { insertEvents } from "./store";
import { attemptStream, jobStream } from "./streams";
import { moveStageNow } from "./testing";
import { appendTurnLines } from "./turn-log";
import { loadTurnProgress, recordTurnFact, type TurnFact } from "./turns";

const DAY = 24 * 3_600_000;
const policy: RetentionPolicy = { archiveAfterMs: 7 * DAY, pruneAfterMs: 90 * DAY };
const repo = RepoFullName.parse("acme/web");
const sandboxId = SandboxId.parse("sbx-retain1");
const SECRET = "retention-test";
const OWNER = { actor: actorOf("owner"), role: "owner" } as const;
const later = (days: number) => new Date(Date.now() + days * DAY);

describeDb("retention on Postgres", () => {
  let database: TestDatabase;
  let pg: Database;

  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 4);
    await seedRepo(pg.db, repo);
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  const draftOf = (number: number, model = "claude-test"): JobDraft => ({ source: "github", externalId: `${repo}#${number}`, task: "Sort the list", repo, claimedBy: "test", model });
  let issue = 100;

  async function failedJob({ model = "claude-test", turnEnds = true } = {}) {
    const number = issue++;
    const draft = draftOf(number, model);
    const c = started(await claimJob(pg.db, draft, NO_LIMIT));
    for (const fact of [
      { kind: "sandbox_reserved", name: "fx-retain", recipeHash: null, baseBranch: "main" },
      { kind: "sandbox_attached", name: "fx-retain", sandboxId, snapshotId: SnapshotId.parse("snp-retain1"), credential: "proxy" },
      { kind: "workspace_prepared", path: "/workspace/retain", baseSha: "d".repeat(40), mode: "clone" },
      { kind: "turn_started", runId: "trn-1", sandboxId, deadline: later(1), credential: "proxy" },
    ] satisfies TurnFact[]) {
      await recordTurnFact(pg.db, await loadTurnProgress(pg.db, c.turn), fact);
    }
    if (!turnEnds) {
      await pg.db.transaction((tx) => moveStageNow(tx, c.job, { stage: "failed", eventId: factoryEventId("stop", `${c.job}#1`) }));
      await settle(c.job);
      return { ...c, draft, number };
    }
    const lines: ParsedLine[] = [
      { kind: "event", seq: 1, event: { type: "session.ready", payload: { harness: "claude", harness_version: "1", session_id: "ses-1", resumed: false, mode: "m" } } },
      { kind: "event", seq: 2, event: { type: "agent.usage", payload: { session_cost_usd: 0.4, context_used: 10, context_size: 100 } } },
      { kind: "event", seq: 3, event: { type: "driver.finished", payload: { stop: "end_turn", stopped_by: null, tokens: { input: 120, output: 30, cache_read: 7, cache_write: 2 }, error: null } } },
    ];
    await pg.db.transaction((tx) => appendTurnLines(tx, { job: c.job, turn: c.turn }, lines));
    await recordTurnFact(pg.db, await loadTurnProgress(pg.db, c.turn), { kind: "turn_ended", outcome: "done", lastSeq: 3, costUsd: 0.25 });
    await pg.db.insert(llmCalls).values({ id: `call-${c.turn}`, turnId: c.turn, endpoint: "messages", model: "claude", costNanoUsd: 250_000_000, end: "complete", settledAt: new Date() });
    await pg.db.insert(llmClosedTurns).values({ turnId: c.turn });
    const pr = { turn_id: c.turn, number, url: `https://github.com/${repo}/pull/${number}`, head_sha: "e".repeat(40) };
    await pg.db.transaction((tx) => insertEvents(tx, attemptStream(c.job, c.attempt), [{ type: prOpened, source: "test", payload: pr, idempotencyKey: `pr:${c.job}` }]));
    await pg.db.transaction((tx) => moveStageNow(tx, c.job, { stage: "failed", eventId: factoryEventId("turn_failed", c.turn) }));
    await settle(c.job);
    return { ...c, draft, number };
  }

  function prClosed(number: number) {
    const body = JSON.stringify({ action: "closed", number, pull_request: { number, head: { sha: "e".repeat(40), ref: "x" } }, repository: { full_name: repo, default_branch: "main" } });
    const headers = new Headers({ "x-github-event": "pull_request", "x-github-delivery": randomUUID(), "x-hub-signature-256": signWebhook(SECRET, body) });
    const parsed = parseDelivery(headers, new TextEncoder().encode(body), SECRET);
    if (parsed.kind !== "ok") throw new Error(`refused ${parsed.status}`);
    return parsed.delivery;
  }

  const settle = (job: JobId) => pg.db.update(jobWakes).set({ wakeAt: null }).where(eq(jobWakes.job, job));
  const row = async (job: JobId) => (await pg.db.select().from(jobs).where(eq(jobs.id, job)))[0];
  const typesOf = async (job: JobId) => (await readStream(pg.db, jobStream(job))).map((e) => e.type);
  const expectReplayMatches = async () => {
    const check = await checkRebuild(pg.db);
    expect(check.tables.map((t) => ({ table: t.table, differing: t.differing }))).toEqual([
      { table: "jobs", differing: {} },
      { table: "attempts", differing: {} },
      { table: "turns", differing: {} },
      { table: "members", differing: {} },
    ]);
  };

  test("a failed job is archived once the grace has passed, leaves the board, and a replay gives the same row", async () => {
    const c = await failedJob();
    expect(await retainJob(pg.db, c.job, later(6), policy), "inside the grace").toBe("kept");
    expect(await retainJob(pg.db, c.job, later(8), policy)).toBe("archived");
    expect((await row(c.job))?.archivedAt).toBeInstanceOf(Date);
    expect((await listBoard(pg.db, 200, later(8))).map((r) => r.id)).not.toContain(c.job);
    expect(await retainJob(pg.db, c.job, later(8), policy), "a second run").toBe("kept");
    expect((await typesOf(c.job)).filter((t) => t === "job.archived")).toHaveLength(1);
    await expectReplayMatches();
  });

  test("a job the reactor will wake again is kept, and is not a candidate", async () => {
    const c = await failedJob();
    await pg.db.update(jobWakes).set({ wakeAt: later(20) }).where(eq(jobWakes.job, c.job));
    expect(await retentionCandidates(pg.db, later(8), policy, NO_LIMIT)).not.toContain(c.job);
    expect(await retainJob(pg.db, c.job, later(8), policy)).toBe("kept");
  });

  test("a failed job still in the inbox is kept", async () => {
    const c = await failedJob();
    expect(await retainJob(pg.db, c.job, later(2), { ...policy, archiveAfterMs: DAY }), "the failure is in the inbox for 7 days").toBe("kept");
    expect(await retainJob(pg.db, c.job, later(8), { ...policy, archiveAfterMs: DAY })).toBe("archived");
  });

  test("a retry clears archived_at, brings the job back to the board, and a later archive is a new fact", async () => {
    const c = await failedJob();
    expect(await retainJob(pg.db, c.job, later(8), policy)).toBe("archived");
    await retryFailedJob(pg.db, c.job);
    expect(await row(c.job)).toMatchObject({ stage: "queued", archivedAt: null });
    expect((await listBoard(pg.db)).map((r) => r.id)).toContain(c.job);
    await pg.db.transaction((tx) => moveStageNow(tx, c.job, { stage: "failed", eventId: factoryEventId("stop", `${c.job}#2`) }));
    await settle(c.job);
    expect(await retainJob(pg.db, c.job, later(8), policy)).toBe("archived");
    expect((await typesOf(c.job)).filter((t) => t === "job.archived")).toHaveLength(2);
    await expectReplayMatches();
  });

  const connectSlack = (state: SourceConnectionState, notifyProblem: string | null = null) =>
    saveSourceConnection(
      pg.db,
      sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: "r".repeat(32) }),
      "slack",
      {
        config: { teamId: "T0", teamName: "T", botUserId: "U0BOT", oauthClientId: null, notify: { kind: "channel", id: "C0NOTIFY" }, notifyProblem },
        inbound: { signingSecret: "s".repeat(32), oauthClientSecret: null },
        outbound: { botToken: "xoxb-retention" },
        state,
      },
      actorOf("owner"),
    );
  const slackRow = (job: JobId, over: Partial<typeof slackMessages.$inferInsert> = {}) => {
    const at = new Date();
    return pg.db.insert(slackMessages).values({ id: randomUUID().slice(0, 16), itemKey: ItemKey.parse(`failed:${job}#1:x`), job, kind: "failed", channel: "C0NOTIFY", ts: "1700000000.000100", state: "open", fingerprint: "f", firstClaimedAt: at, claimedAt: at, claimedBy: "run-1", updatedAt: at, ...over });
  };

  test("a Slack message that cannot progress keeps no job: Slack disconnected, its destination blocked, or the message stuck", async () => {
    for (const [why, setup, over] of [
      ["failed connection", () => connectSlack("failed"), {}],
      ["blocked destination", () => connectSlack("connected", "Invite the app"), {}],
      ["stuck message", () => connectSlack("connected"), { failures: SLACK_SYNC.maxFailures }],
    ] as const) {
      await setup();
      const c = await failedJob();
      await slackRow(c.job, over);
      expect(await retainJob(pg.db, c.job, later(8), policy)).toBe("archived");
      expect(await retainJob(pg.db, c.job, later(99), policy), why).toBe("pruned");
      expect(await pg.db.select({ id: slackMessages.id }).from(slackMessages).where(eq(slackMessages.job, c.job)), why).toEqual([]);
    }
  });

  test("a job whose Slack message is still open is not pruned until slackSync resolves it", async () => {
    await connectSlack("connected");
    const c = await failedJob();
    const notifiedAt = new Date();
    const id = c.turn.slice(-16);
    await pg.db.insert(slackMessages).values({ id, itemKey: ItemKey.parse(`failed:${c.job}#1:x`), job: c.job, kind: "failed", channel: "D0OWNER", ts: "1700000000.000100", state: "open", fingerprint: "f", firstClaimedAt: notifiedAt, claimedAt: notifiedAt, claimedBy: "run-1", updatedAt: notifiedAt });
    expect(await retainJob(pg.db, c.job, later(8), policy)).toBe("archived");
    expect(await retainJob(pg.db, c.job, later(99), policy), "the message still shows the item").toBe("kept");
    expect(await pg.db.select({ id: slackMessages.id }).from(slackMessages).where(eq(slackMessages.job, c.job))).toEqual([{ id }]);
    await resolveSlackMessage(pg.db, { id, state: "open", ts: "1700000000.000100", fingerprint: "f" }, "No longer needs you", later(99));
    expect(await retainJob(pg.db, c.job, later(99), policy)).toBe("pruned");
  });

  test("a job whose open Slack message waits on a re-saved connection still connecting is not pruned", async () => {
    await connectSlack("connecting");
    const c = await failedJob();
    await slackRow(c.job);
    expect(await retainJob(pg.db, c.job, later(8), policy)).toBe("archived");
    expect(await retainJob(pg.db, c.job, later(99), policy)).toBe("kept");
    expect(await pg.db.select({ id: slackMessages.id }).from(slackMessages).where(eq(slackMessages.job, c.job))).toHaveLength(1);
  });

  test("pruning keeps a summary and the spend, deletes every event and row of the job, and a replay still matches", async () => {
    const c = await failedJob();
    const [spent] = await pg.db.execute<{ usd: number }>(sql`select sum(${turnSpendUsd("t")}) as usd from turns t where t.job = ${c.job}`).then((r) => r.rows);
    const liveSpend = (await jobSpends(pg.db, [{ id: c.job, attempt: 1 }])).get(c.job);
    const notifiedAt = new Date();
    await pg.db.insert(slackMessages).values({ id: c.turn.slice(-16), itemKey: ItemKey.parse(`failed:${c.job}#1`), job: c.job, kind: "failed", channel: "D0OWNER", ts: "1700000000.000100", state: "resolved", fingerprint: "f", firstClaimedAt: notifiedAt, claimedAt: notifiedAt, claimedBy: "run-1", updatedAt: notifiedAt });
    expect(await retainJob(pg.db, c.job, later(8), policy)).toBe("archived");
    const archivedAt = (await row(c.job))!.archivedAt!;
    expect(await retainJob(pg.db, c.job, later(89), policy), "inside the retention, which counts from the archive").toBe("kept");
    expect(await retainJob(pg.db, c.job, later(99), policy)).toBe("pruned");

    const left = await pg.db.execute<{ n: number }>(sql`
      select (select count(*) from events where job = ${c.job} or stream = ${`turn:${c.turn}`})
        + (select count(*) from jobs where id = ${c.job}) + (select count(*) from attempts where job = ${c.job}) + (select count(*) from turns where job = ${c.job})
        + (select count(*) from job_wakes where job = ${c.job}) + (select count(*) from llm_calls where turn_id = ${c.turn}) + (select count(*) from llm_closed_turns where turn_id = ${c.turn})
        + (select count(*) from slack_messages where job = ${c.job}) as n`);
    expect(Number(left.rows[0]!.n), "no event, projection row, wake, ledger row or Slack message row of the job is left").toBe(0);
    expect(await pg.db.select().from(prunedTurns).where(eq(prunedTurns.job, c.job))).toEqual([
      expect.objectContaining({ id: c.turn, attempt: 1, n: 1, kind: "start", repo, harness: "claude", model: "claude-test", outcome: "done", costUsd: 0.25, inputTokens: 120, outputTokens: 30, cacheReadTokens: 7, cacheWriteTokens: 2 }),
    ]);
    const summary = await loadPrunedJob(pg.db, c.job);
    expect(summary).toMatchObject({ id: c.job, repo, title: "Sort the list", stage: "failed", attempts: 1, pr: { number: c.number, url: `https://github.com/${repo}/pull/${c.number}` }, archivedAt, turns: 1 });
    expect(summary?.spend.model.usd, "the spend a pruned job's turns add up to is what they added up to before").toBeCloseTo(Number(spent!.usd), 10);
    expect(summary?.spend.awake, "the job page counts the same awake windows the live job had").toEqual(liveSpend!.awake);
    await expectReplayMatches();

    expect(await retainJob(pg.db, c.job, later(99), policy), "a second run").toBe("gone");
    expect(await pg.db.select({ id: prunedJobs.id }).from(prunedJobs).where(eq(prunedJobs.id, c.job))).toHaveLength(1);
  });

  test("spend totals and each model's tokens and cost are the same before and after a prune, in periods around, through and outside the job's awake time", async () => {
    const c = await failedJob({ model: "claude-spend" });
    const t = Date.now();
    const MIN = 60_000;
    const periods: Period[] = [
      { from: new Date(t - 60 * MIN), to: new Date(t + 60 * MIN) },
      { from: new Date(t + 5 * MIN), to: new Date(t + 60 * MIN) },
      { from: new Date(t - 60 * MIN), to: new Date(t + 5 * MIN) },
      { from: new Date(t - 180 * MIN), to: new Date(t - 120 * MIN) },
      { from: new Date(t + 60 * MIN), to: new Date(t + 120 * MIN) },
    ];
    const summaries = () => Promise.all(periods.map((period) => spendSummary(pg.db, period, period.to)));
    const before = await summaries();
    expect(before[1]!.total.computeSeconds, "the second period cuts through the idle tail").toBeGreaterThan(0);
    expect(before[1]!.total.computeSeconds).toBeLessThan(before[0]!.total.computeSeconds);

    expect(await retainJob(pg.db, c.job, later(8), policy)).toBe("archived");
    expect(await retainJob(pg.db, c.job, later(99), policy)).toBe("pruned");
    expect(await pg.db.execute(sql`select 1 from events where job = ${c.job}`).then((r) => r.rows), "the clock facts are gone").toEqual([]);

    expect(await summaries()).toEqual(before);
    const ofModel = (await spendSummary(pg.db, periods[0]!, periods[0]!.to)).byModel.find((g) => g.model === "claude-spend");
    expect(ofModel?.line.model).toEqual({ usd: 0.25, tokens: { input: 120, output: 30, cacheRead: 7, cacheWrite: 2 }, unpricedTokens: null, unmeteredTurns: 0 });
    expect(ofModel?.line.turns).toBe(1);
    expect(ofModel?.line.computeSeconds, "the sandbox time stays on the job's model").toBe(awakeSeconds((await loadPrunedJob(pg.db, c.job))!.spend.awake, periods[0]!.to.getTime(), periods[0]!.from.getTime()));
    await expectReplayMatches();
  });

  test("a prune that commits while the spend page reads counts the job once", async () => {
    const c = await failedJob({ model: "claude-race" });
    const period: Period = { from: new Date(Date.now() - 3_600_000), to: new Date(Date.now() + 3_600_000) };
    expect(await retainJob(pg.db, c.job, later(8), policy)).toBe("archived");
    const before = await spendSummary(pg.db, period, period.to);

    const { during } = await pg.db.transaction(async (tx) => {
      await tx.execute(sql`lock table pruned_turns in access exclusive mode`);
      const reading = spendSummary(pg.db, period, period.to);
      const waitingOnPrunedTurns = async () => {
        const { rows } = await pg.db.execute<{ query: string }>(sql`select query from pg_stat_activity where wait_event_type = 'Lock'`);
        return rows.some((r) => r.query.includes("pruned_turns"));
      };
      while (!(await waitingOnPrunedTurns())) await Bun.sleep(5);
      expect(await retainJob(tx as unknown as Db, c.job, later(99), policy), "the prune commits after the live reads and before the pruned ones").toBe("pruned");
      return { during: reading };
    });
    expect(await during).toEqual(before);
    expect(await spendSummary(pg.db, period, period.to)).toEqual(before);
  });

  test("an archived job whose sandbox clock never closed is kept, so its compute is never cut short", async () => {
    const c = await failedJob({ turnEnds: false });
    expect(await retainJob(pg.db, c.job, later(8), policy)).toBe("archived");
    expect(await retainJob(pg.db, c.job, later(99), policy)).toBe("kept");
    expect(await isPruned(pg.db, c.job)).toBe(false);
  });

  test("a span with no end fact, closed only by a release after the clock read's reach, counts on the spend page only once the job is pruned", async () => {
    const c = await failedJob({ model: "claude-orphan", turnEnds: false });
    expect(await recordJobFact(pg.db, await loadJobProgress(pg.db, c.job, NO_LIMIT), { kind: "sandbox_released", sandboxId })).toBe("recorded");
    await pg.db.execute(sql`update events set created_at = now() - interval '5 days' where job = ${c.job} and type <> 'sandbox.released'`);
    await pg.db.execute(sql`update events set created_at = now() - interval '1 day' where job = ${c.job} and type = 'sandbox.released'`);
    await settle(c.job);
    const period: Period = { from: new Date(Date.now() - 3 * DAY), to: new Date() };
    const computeOf = async () => (await spendSummary(pg.db, period, period.to)).byModel.find((g) => g.model === "claude-orphan")?.line.computeSeconds ?? 0;
    const inPeriod = (awake: Parameters<typeof awakeSeconds>[0]) => awakeSeconds(awake, period.to.getTime(), period.from.getTime());

    const live = (await jobSpends(pg.db, [{ id: c.job, attempt: c.attempt }])).get(c.job)!;
    expect(inPeriod(live.awake), "the job page counts the span from the turn's start to the release").toBeCloseTo(2 * DAY / 1000, -1);
    expect(await computeOf(), "the spend page's clock read starts after the turn began, so it sees only the release").toBe(0);

    expect(await retainJob(pg.db, c.job, later(8), policy)).toBe("archived");
    expect(await retainJob(pg.db, c.job, later(99), policy)).toBe("pruned");
    expect(await computeOf(), "the stored windows count it, as the job page did").toBe(inPeriod(live.awake));
  });

  test("the jobs list shows an archived job under the archived group only, and leaves a pruned job out", async () => {
    const listed = async (filter: Partial<JobListFilter>) => (await listJobs(pg.db, { filter: { ...NO_JOB_FILTER, ...filter }, after: null, limit: 500 })).rows.map((r) => r.id);
    const c = await failedJob();
    expect(await listed({ group: "failed" })).toContain(c.job);
    expect(await listed({ group: "archived" })).not.toContain(c.job);

    await retainJob(pg.db, c.job, later(8), policy);
    expect(await listed({ group: "archived" })).toContain(c.job);
    expect(await listed({ group: "failed" }), "a finished group holds the jobs still on the board").not.toContain(c.job);
    const [row] = (await listJobs(pg.db, { filter: NO_JOB_FILTER, after: null, limit: 500 })).rows.filter((r) => r.id === c.job);
    expect(row?.archivedAt, "any stage lists it, marked archived").toBeInstanceOf(Date);

    await retainJob(pg.db, c.job, later(99), policy);
    expect(await listed({})).not.toContain(c.job);
  });

  test("a pruned job's id is never claimed again", async () => {
    const c = await failedJob();
    await retainJob(pg.db, c.job, later(8), policy);
    await retainJob(pg.db, c.job, later(99), policy);
    expect(await isPruned(pg.db, c.job)).toBe(true);
    await expect(claimJob(pg.db, c.draft, NO_LIMIT)).rejects.toBeInstanceOf(JobPruned);
    expect(await row(c.job), "the refused claim rolled back").toBeUndefined();
    expect(await readStream(pg.db, jobStream(c.job))).toEqual([]);
  });

  test("a late webhook, intent or kick for a pruned job writes nothing", async () => {
    const c = await failedJob();
    expect(await recordDelivery(pg.db, prClosed(c.number), new Date()), "before the prune, the delivery hints the job").toMatchObject({ jobs: [c.job] });
    await settle(c.job);
    await retainJob(pg.db, c.job, later(8), policy);
    await retainJob(pg.db, c.job, later(99), policy);

    expect(await recordDelivery(pg.db, prClosed(c.number), new Date()), "the delivery hints no job").toMatchObject({ duplicate: false, jobs: [] });

    expect(await recordIntent(pg.db, OWNER, c.job, { kind: "stop", requestId: randomUUID(), reason: "owner" })).toEqual({ ok: false, refusal: "job_unknown" });
  });

  test("pruning old deliveries leaves the projections as they were", async () => {
    const c = await failedJob();
    const delivered = prClosed(c.number);
    await recordDelivery(pg.db, delivered, new Date());
    const stored = async () => (await pg.db.execute(sql`select 1 from events where stream = ${`delivery:github:${delivered.id}`}`)).rows.length;
    const before = await pg.db.select().from(jobs).orderBy(jobs.id);
    expect(await pruneDeliveries(pg.db, new Date(Date.now() - DAY), 1_000), "nothing is older than a day").toBe(0);
    expect(await stored()).toBe(1);
    expect(await pruneDeliveries(pg.db, later(1), 1_000)).toBeGreaterThanOrEqual(1);
    expect(await stored()).toBe(0);
    expect(await pg.db.select().from(jobs).orderBy(jobs.id)).toEqual(before);
    await expectReplayMatches();
  });

  test("candidates are finished jobs, oldest first, a page at a time", async () => {
    const a = await failedJob();
    const b = await failedJob();
    const live = started(await claimJob(pg.db, draftOf(issue++), NO_LIMIT));
    await settle(live.job);
    const all = (await retentionCandidates(pg.db, later(8), policy, NO_LIMIT)).map((c) => c.job);
    expect(all.indexOf(a.job)).toBeLessThan(all.indexOf(b.job));
    expect(all, "a queued job is never a candidate").not.toContain(live.job);
    const [first] = await retentionCandidates(pg.db, later(8), policy, 1);
    const rest = (await retentionCandidates(pg.db, later(8), policy, NO_LIMIT, first!)).map((c) => c.job);
    expect([first!.job, ...rest], "the next page starts right after the cursor").toEqual(all);
  });

  test("pruneJob deletes from every table that holds a job's or a turn's rows", async () => {
    const { rows } = await pg.db.execute<{ table_name: string }>(sql`
      select distinct table_name from information_schema.columns
      where table_schema = 'public' and column_name ~ '^(job|turn)(_id)?$' and table_name not like 'pruned_%' order by table_name`);
    expect(rows.map((r) => r.table_name), "a new job- or turn-keyed table needs a delete in pruneJob, then a place in this list").toEqual(["attempts", "events", "job_wakes", "llm_calls", "llm_closed_turns", "merges", "slack_messages", "turns"]);
  });
});
