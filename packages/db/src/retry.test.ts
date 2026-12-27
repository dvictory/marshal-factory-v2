import { actorOf, boardCard, AttemptNumber, jobActions, type JobId, RepoFullName, retryRecordOf, SandboxId, settleMoveId, SnapshotId, type TurnId } from "@factory/core";
import { describeDb, freshDatabase, NO_LIMIT, started, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, expect, setSystemTime, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { listBoard, loadBoardRow } from "./board";
import { recordIntent } from "./intents";
import { loadJobProgress, recordJobFact } from "./job-progress";
import { claimJob } from "./jobs";
import { migrate } from "./migrate";
import { createDatabase, type Database } from "./pool";
import { checkRebuild } from "./projections";
import { readStream } from "./read";
import { seedRepo } from "./repos";
import { jobsWaitingForSlot } from "./requests";
import { retryFailedJob } from "./retry-fixture";
import { jobs, jobWakes } from "./schema";
import { attemptStream, jobStream } from "./streams";
import { loadTurnProgress, recordTurnFact, type TurnFact } from "./turns";
import { moveStageNow } from "./testing";

const OWNER = { actor: actorOf("owner"), role: "owner" } as const;

describeDb("Retry job on Postgres", () => {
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

  const claim = async () => started(await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Add a README", repo: RepoFullName.parse("acme/web"), claimedBy: "owner" }, NO_LIMIT));
  const fail = (job: JobId, n: number) => pg.db.transaction((tx) => moveStageNow(tx, job, { stage: "failed", eventId: settleMoveId("stop", job, AttemptNumber.parse(n)) }));
  const stopped = async () => {
    const c = await claim();
    await fail(c.job, 1);
    return c;
  };
  const failedTurn = async (costUsd: number) => {
    const c = await claim();
    const sandboxId = SandboxId.parse(`sbx-${randomUUID().slice(0, 8)}`);
    for (const fact of [
      { kind: "sandbox_reserved", name: "fx-retry", recipeHash: null, baseBranch: "main" },
      { kind: "sandbox_attached", name: "fx-retry", sandboxId, snapshotId: SnapshotId.parse("snp-retry1"), credential: "proxy" },
      { kind: "workspace_prepared", path: "/workspace/retry", baseSha: "d".repeat(40), mode: "clone" },
      { kind: "turn_started", runId: "trn-1", sandboxId, deadline: new Date(Date.now() + 60_000), credential: "proxy" },
      { kind: "turn_ended", outcome: "failed_agent", lastSeq: 0, costUsd },
    ] satisfies TurnFact[]) {
      await recordTurnFact(pg.db, await loadTurnProgress(pg.db, c.turn as TurnId), fact);
    }
    return c;
  };
  const retry = (from: number, note: string | null = "Use the v2 API.", requestId = randomUUID()) => ({ kind: "retry_job" as const, from: AttemptNumber.parse(from), note, requestId, reason: "owner" as const });
  const requests = async (job: JobId) => (await readStream(pg.db, jobStream(job))).filter((e) => e.type === "attempt.retry_requested");
  const jobRow = async (job: JobId) => (await pg.db.select().from(jobs).where(eq(jobs.id, job)))[0]!;

  test("retry_job refuses a job that is not failed, a stale attempt and attempt 5", async () => {
    const queued = await claim();
    expect(await recordIntent(pg.db, OWNER, queued.job, retry(1))).toEqual({ ok: false, refusal: "not_failed", stage: "queued" });

    const c = await stopped();
    expect(await recordIntent(pg.db, OWNER, c.job, retry(2)), "a tab that saw another attempt").toEqual({ ok: false, refusal: "stale_attempt", attempt: 1 });

    for (let n = 1; n < 5; n++) {
      await retryFailedJob(pg.db, c.job);
      await fail(c.job, n + 1);
    }
    expect((await jobRow(c.job)).attempt).toBe(5);
    expect(await recordIntent(pg.db, OWNER, c.job, retry(5))).toEqual({ ok: false, refusal: "too_many_attempts" });
    expect(await requests(queued.job)).toEqual([]);
    expect(await requests(c.job)).toEqual([]);
  });

  test("attempt 2 opens right after a stop, and attempt 2 stops right after it opens, whichever way the host clock is off from the database's", async () => {
    for (const skewMs of [60_000, -60_000]) {
      setSystemTime(new Date(Date.now() + skewMs));
      try {
        const c = await stopped();
        expect((await retryFailedJob(pg.db, c.job)).attempt, `host clock off by ${skewMs} ms`).toBe(AttemptNumber.parse(2));
        expect(await fail(c.job, 2), `host clock off by ${skewMs} ms`).toMatchObject({ outcome: "apply" });
      } finally {
        setSystemTime();
      }
    }
  });

  test("a second retry while one is open returns retry_open with the first note, and a double click returns the first", async () => {
    const c = await stopped();
    const first = retry(1, "Use the v2 API.");
    expect(await recordIntent(pg.db, OWNER, c.job, first)).toEqual({ ok: true, intent: `retry-job:${c.job}#1:${first.requestId}` });
    expect(await recordIntent(pg.db, OWNER, c.job, first), "the same press again").toEqual({ ok: true, intent: `retry-job:${c.job}#1:${first.requestId}` });
    expect(await recordIntent(pg.db, OWNER, c.job, retry(1, "Something else."))).toEqual({ ok: false, refusal: "retry_open", note: "Use the v2 API." });

    const racing = await stopped();
    const both = await Promise.all([retry(1, "a"), retry(1, "b")].map((r) => recordIntent(pg.db, OWNER, racing.job, r)));
    expect(both.filter((r) => r.ok), "two people pressing at once record one request").toHaveLength(1);
    expect(both.filter((r) => !r.ok && r.refusal === "retry_open")).toHaveLength(1);
    expect(await requests(racing.job)).toHaveLength(1);
    expect((await jobRow(c.job)).retry).toMatchObject({ requestId: first.requestId, from: 1, note: "Use the v2 API.", by: "user:owner" });
  });

  test("after retry_refused a new request is admitted", async () => {
    const c = await stopped();
    const first = retry(1);
    await recordIntent(pg.db, OWNER, c.job, first);
    const p = await loadJobProgress(pg.db, c.job, NO_LIMIT);
    expect(p.retry).toMatchObject({ requestId: first.requestId, from: 1, note: "Use the v2 API.", by: "user:owner" });
    expect(await recordJobFact(pg.db, p, { kind: "retry_refused", requestId: first.requestId, reason: "close_refused", detail: "Resource not accessible by integration" })).toBe("recorded");
    expect((await jobRow(c.job)).retry).toBeNull();
    expect((await loadJobProgress(pg.db, c.job, NO_LIMIT)).retry).toBeNull();
    expect(await recordIntent(pg.db, OWNER, c.job, retry(1, "Again."))).toMatchObject({ ok: true });
  });

  test("recordJobFact(attempt_opened) commits the attempt, the move and the wake in one transaction, and a crash before the commit leaves the request open", async () => {
    const c = await failedTurn(4);
    const request = retry(1, "Use the v2 API.");
    await recordIntent(pg.db, OWNER, c.job, request);
    const p = await loadJobProgress(pg.db, c.job, NO_LIMIT);
    expect(p.attempt.turns[0]?.outcome).toBe("failed_agent");
    expect(p.spend).toMatchObject({ usd: 4, jobUsd: 4 });
    const record = retryRecordOf(p, null);
    expect(record).toMatchObject({ of: 1, by: "user:owner", note: "Use the v2 API.", failure: { cause: "turn_failed", outcome: "failed_agent" }, pr: null, spendUsd: 4 });
    const [wakeBefore] = await pg.db.select({ version: jobWakes.version }).from(jobWakes).where(eq(jobWakes.job, c.job));

    await pg.db.execute(sql.raw(`create function crash_retry() returns trigger language plpgsql as $$ begin if new.type = 'job.stage_changed' and new.payload->>'move_id' like 'retry:%' then raise exception 'crash before commit'; end if; return new; end $$`));
    await pg.db.execute(sql.raw(`create trigger crash_retry before insert on events for each row execute function crash_retry()`));
    try {
      await expect(recordJobFact(pg.db, p, { kind: "attempt_opened", record }), "the trigger kills the transaction after attempt.started").rejects.toThrow("job.stage_changed");
    } finally {
      await pg.db.execute(sql.raw(`drop trigger crash_retry on events; drop function crash_retry()`));
    }
    expect(await jobRow(c.job)).toMatchObject({ stage: "failed", attempt: 1, retry: { requestId: request.requestId } });
    expect(await readStream(pg.db, attemptStream(c.job, AttemptNumber.parse(2)))).toEqual([]);

    expect(await recordJobFact(pg.db, p, { kind: "attempt_opened", record })).toBe("recorded");
    expect(await jobRow(c.job)).toMatchObject({ stage: "queued", attempt: 2, retry: null });
    const [wakeAfter] = await pg.db.select({ version: jobWakes.version }).from(jobWakes).where(eq(jobWakes.job, c.job));
    expect(wakeAfter!.version).toBeGreaterThan(wakeBefore!.version);
    const [started2] = await readStream(pg.db, attemptStream(c.job, AttemptNumber.parse(2)));
    expect(started2).toMatchObject({ type: "attempt.started", payload: { retry: record } });
    expect(await recordJobFact(pg.db, p, { kind: "attempt_opened", record }), "a replay from the stale load is fenced").toBe("conflict");

    const next = await loadJobProgress(pg.db, c.job, NO_LIMIT);
    expect(next).toMatchObject({ job: { stage: "queued", stageCause: "retry", branch: `factory/${next.job.key}-a2` }, attempt: { n: 2, retryRecord: record, turns: [] }, retry: null });
    expect(next.spend, "the loop cap counts attempt 2 only, and the job total stays").toMatchObject({ usd: 0, jobUsd: 4 });
    const check = await checkRebuild(pg.db);
    expect(check.tables.map((t) => Object.keys(t.differing).filter((key) => key.startsWith(c.job)))).toEqual([[], [], [], []]);
  });

  test("a retried job with no free slot stays queued and is kicked when one frees", async () => {
    const busy = await claim();
    const c = await stopped();
    await recordIntent(pg.db, OWNER, c.job, retry(1));
    const p = await loadJobProgress(pg.db, c.job, 1);
    expect(await recordJobFact(pg.db, p, { kind: "attempt_opened", record: retryRecordOf(p, null) })).toBe("recorded");
    expect((await jobRow(c.job)).stage).toBe("queued");
    expect(await jobsWaitingForSlot(pg.db, 100)).toContain(c.job);
    expect(busy.job).not.toBe(c.job);
  });

  test("loadBoardRow reads the row listBoard shows, with the open retry request", async () => {
    const c = await stopped();
    const request = retry(1, "Use the v2 API.");
    await recordIntent(pg.db, OWNER, c.job, request);
    const row = await loadBoardRow(pg.db, c.job);
    expect(row).toEqual((await listBoard(pg.db)).find((r) => r.id === c.job)!);
    expect(row?.retry).toEqual({ requestId: request.requestId, from: 1, note: "Use the v2 API.", by: "user:owner" });
    expect(await loadBoardRow(pg.db, "dashboard:00000000-0000-4000-8000-00000000dead" as JobId)).toBeNull();
  });

  test("recordIntent refuses retry_job exactly when jobActions over loadBoardRow does not offer it", async () => {
    const queued = await claim();
    const open = await stopped();
    await recordIntent(pg.db, OWNER, open.job, retry(1));
    const last = await stopped();
    for (let n = 1; n < 5; n++) {
      await retryFailedJob(pg.db, last.job);
      await fail(last.job, n + 1);
    }
    const free = await stopped();
    for (const c of [queued, open, last, free]) {
      const row = (await loadBoardRow(pg.db, c.job))!;
      const offer = jobActions(boardCard(row).acts, OWNER).retryJob;
      const result = await recordIntent(pg.db, OWNER, c.job, retry(row.attempt));
      expect(result.ok, `${row.stage} attempt ${row.attempt}`).toBe(offer === true);
      if (offer !== true) expect(result).toMatchObject({ ok: false, refusal: offer.no });
    }
  });
});
