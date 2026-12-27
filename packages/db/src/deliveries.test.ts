import { AttemptNumber, attemptBranch, factoryEventId, type JobId, jobId, RepoFullName, reportMoveId, TurnId } from "@factory/core";
import { attemptStarted, jobClaimed, mergeRecorded, prOpened, sandboxReserved, watchEnded } from "@factory/events";
import { parseDelivery } from "@factory/github";
import { describeDb, freshDatabase, signWebhook, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq, inArray, sql } from "drizzle-orm";
import { ATTEMPT_BRANCH, type DeliverySource, recentDeliveries, recordDelivery, recordSourceDelivery } from "./deliveries";
import { migrate } from "./migrate";
import { createDatabase, type Database } from "./pool";
import { readStream } from "./read";
import { seedRepo } from "./repos";
import { jobs, jobWakes, repos } from "./schema";
import { append, insertEvents } from "./store";
import { attemptStream, DeliveryId, deliveryStream, jobStream } from "./streams";
import { moveStageNow } from "./testing";

const SECRET = "deliveries-test";
const source = "test";

describeDb("recordDelivery on Postgres", () => {
  let database: TestDatabase;
  let pg: Database;

  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 3);
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  const repo = () => `acme/web-${randomUUID().slice(0, 8)}`;

  async function job(inRepo: string, pr: { number: number; head: string } | null, baseBranch?: string): Promise<JobId> {
    const key = `FAC-${randomUUID().slice(0, 8)}`;
    const id = jobId("linear", key);
    const turn = TurnId.parse(`turn_${randomUUID().replaceAll("-", "").slice(0, 24)}`);
    await seedRepo(pg.db, RepoFullName.parse(inRepo));
    await pg.db.transaction(async (tx) => {
      await append(tx, jobStream(id), [{ type: jobClaimed, source, payload: { key, title: "Sort the list", repo: inRepo } }], { expectedVersion: 0 });
      await insertEvents(tx, attemptStream(id, AttemptNumber.parse(1)), [{ type: attemptStarted, source, payload: {} }], { expectedVersion: 0 });
      if (baseBranch) await insertEvents(tx, attemptStream(id, AttemptNumber.parse(1)), [{ type: sandboxReserved, source, payload: { name: "fx-branch", base_branch: baseBranch } }]);
      if (!pr) return;
      await insertEvents(tx, attemptStream(id, AttemptNumber.parse(1)), [{ type: prOpened, source, payload: { turn_id: turn, number: pr.number, url: `https://github.com/${inRepo}/pull/${pr.number}`, head_sha: pr.head } }]);
      await moveStageNow(tx, id, { stage: "pr", eventId: reportMoveId(turn, 1) });
    });
    return id;
  }

  function delivery(event: string, payload: Record<string, unknown>, inRepo: string, guid = randomUUID()) {
    const body = JSON.stringify({ ...payload, repository: { full_name: inRepo, default_branch: "main" } });
    const headers = new Headers({ "x-github-event": event, "x-github-delivery": guid, "x-hub-signature-256": signWebhook(SECRET, body) });
    const parsed = parseDelivery(headers, new TextEncoder().encode(body), SECRET);
    if (parsed.kind !== "ok") throw new Error(`refused ${parsed.status}`);
    return parsed.delivery;
  }

  const wakes = async (ids: JobId[]) =>
    Object.fromEntries((await pg.db.select().from(jobWakes).where(inArray(jobWakes.job, ids))).map((w) => [w.job, { version: w.version, hinted: w.hintedAt !== null }]));

  test("the SQL and the TypeScript branch formulas agree for attempts 1 to 5", async () => {
    const rows = [1, 2, 3, 4, 5].map((attempt) => sql`(${`d-${attempt}x`}::text, ${attempt}::int)`);
    const { rows: branches } = await pg.db.execute<{ key: string; attempt: number; branch: string }>(
      sql`select key, attempt, ${ATTEMPT_BRANCH} as branch from (values ${sql.join(rows, sql`, `)}) as jobs(key, attempt) order by attempt`,
    );
    expect(branches.map((b) => b.branch)).toEqual([1, 2, 3, 4, 5].map((attempt) => attemptBranch(`d-${attempt}x`, attempt)));
  });

  test("a redelivery with the same GUID records and hints nothing", async () => {
    const r = repo();
    const head = "a".repeat(40);
    const j = await job(r, { number: 3, head });
    const d = delivery("check_run", { action: "completed", check_run: { head_sha: head, pull_requests: [{ number: 3 }] } }, r);
    expect(await recordDelivery(pg.db, d, new Date())).toEqual({ duplicate: false, jobs: [j], watched: [] });
    const hinted = await wakes([j]);
    expect(hinted[j], "the hint wakes the job and marks earlier reads stale").toMatchObject({ hinted: true });

    expect(await recordDelivery(pg.db, d, new Date())).toEqual({ duplicate: true, jobs: [], watched: [] });
    expect(await wakes([j]), "the wake row is untouched").toEqual(hinted);
    const recorded = await readStream(pg.db, deliveryStream("github", DeliveryId.parse(d.id)));
    expect(recorded.map((e) => [e.type, e.payload])).toEqual([["delivery.recorded", expect.objectContaining({ event: "check_run.completed", verdict: "hinted 1 job", jobs: [j] })]]);
    expect(await readStream(pg.db, jobStream(j)), "the job stream gets nothing from a webhook").toHaveLength(2);
  });

  test("check_run with an empty pull_requests maps by head sha", async () => {
    const r = repo();
    const head = "b".repeat(40);
    const mapped = await job(r, { number: 4, head });
    const other = await job(r, { number: 5, head: "c".repeat(40) });
    const elsewhere = await job(repo(), { number: 4, head });
    const d = delivery("check_run", { action: "completed", check_run: { head_sha: head, pull_requests: [] } }, r);
    expect(await recordDelivery(pg.db, d, new Date())).toEqual({ duplicate: false, jobs: [mapped], watched: [] });
    expect(Object.keys(await wakes([mapped, other, elsewhere]))).toEqual([mapped]);
  });

  test("a push to main hints every pr job in the repo", async () => {
    const r = repo();
    const pr = [await job(r, { number: 6, head: "d".repeat(40) }), await job(r, { number: 7, head: "e".repeat(40) })].sort();
    const working = await job(r, null);
    const elsewhere = await job(repo(), { number: 6, head: "d".repeat(40) });
    expect(await recordDelivery(pg.db, delivery("push", { ref: "refs/heads/factory/x", after: "f".repeat(40) }, r), new Date()), "a push to another branch hints nothing").toEqual({ duplicate: false, jobs: [], watched: [] });
    expect(await recordDelivery(pg.db, delivery("push", { ref: "refs/heads/main", after: "f".repeat(40) }, r), new Date())).toEqual({ duplicate: false, jobs: pr, watched: [] });
    expect(Object.keys(await wakes([...pr, working, elsewhere])).sort()).toEqual(pr);
  });

  test("a push hints the pr jobs that work from that branch, not the ones that work from another", async () => {
    const r = repo();
    const onMain = await job(r, { number: 6, head: "d".repeat(40) });
    const onDevelop = await job(r, { number: 7, head: "e".repeat(40) }, "develop");
    expect(await recordDelivery(pg.db, delivery("push", { ref: "refs/heads/develop", after: "f".repeat(40) }, r), new Date())).toEqual({ duplicate: false, jobs: [onDevelop], watched: [] });
    expect(await recordDelivery(pg.db, delivery("push", { ref: "refs/heads/main", after: "f".repeat(40) }, r), new Date())).toEqual({ duplicate: false, jobs: [onMain], watched: [] });
  });

  test("a pull request maps by number, and by its factory head branch before its number is projected", async () => {
    const r = repo();
    const byNumber = await job(r, { number: 8, head: "a".repeat(40) });
    const unopened = await job(r, null);
    const [row] = await pg.db.select({ key: jobs.key }).from(jobs).where(eq(jobs.id, unopened));
    const closed = delivery("pull_request", { action: "closed", number: 99, pull_request: { head: { ref: `factory/${row!.key}` } } }, r);
    expect(await recordDelivery(pg.db, closed, new Date())).toEqual({ duplicate: false, jobs: [unopened], watched: [] });
    const synced = delivery("pull_request", { action: "synchronize", number: 8, pull_request: { head: { ref: "someone/else" } } }, r);
    expect(await recordDelivery(pg.db, synced, new Date())).toEqual({ duplicate: false, jobs: [byNumber], watched: [] });
  });

  test("an event the factory does not read is recorded as ignored, and the setup page lists the newest first with their durations", async () => {
    const r = repo();
    const received = new Date(Date.now() - 40);
    const ignored = delivery("discussion", { action: "created" }, r);
    expect(await recordDelivery(pg.db, ignored, received)).toEqual({ duplicate: false, jobs: [], watched: [] });
    const review = delivery("pull_request_review", { action: "submitted", pull_request: { number: 1, head: { sha: "a".repeat(40) } }, review: { state: "changes_requested" } }, r);
    await recordDelivery(pg.db, review, received);
    const [newest, next] = await recentDeliveries(pg.db, "github", 2);
    expect(newest).toMatchObject({ id: review.id, event: "pull_request_review.submitted (changes_requested)", verdict: "no job", jobs: 0 });
    expect(next).toMatchObject({ id: ignored.id, event: "discussion.created", verdict: "ignored" });
    expect(next!.ms).toBeGreaterThanOrEqual(40);
  });

  test("a merged job is hinted by its merge commit and by a push to main only while its watch is open", async () => {
    const r = repo();
    const mergeSha = "9".repeat(40);
    const watched = await job(r, { number: 10, head: "a".repeat(40) });
    const byHuman = await job(r, { number: 11, head: "b".repeat(40) });
    const merge = (id: JobId, via: "factory" | "human", sha: string) =>
      pg.db.transaction(async (tx) => {
        await append(tx, jobStream(id), [{ type: mergeRecorded, source, payload: { attempt: 1, number: 10, sha, via, by: null } }]);
        await moveStageNow(tx, id, { stage: "merged", eventId: factoryEventId("merged", sha) });
      });
    await merge(watched, "factory", mergeSha);
    await merge(byHuman, "human", "8".repeat(40));
    const check = (sha: string) => delivery("check_run", { action: "completed", check_run: { head_sha: sha, pull_requests: [] } }, r);
    expect(await recordDelivery(pg.db, check(mergeSha), new Date()), "main's check at the merge commit").toEqual({ duplicate: false, jobs: [watched], watched: [watched] });
    expect(await recordDelivery(pg.db, check("8".repeat(40)), new Date()), "a human merge is not watched").toEqual({ duplicate: false, jobs: [], watched: [] });
    expect(await recordDelivery(pg.db, delivery("push", { ref: "refs/heads/main", after: "7".repeat(40) }, r), new Date())).toEqual({ duplicate: false, jobs: [watched], watched: [watched] });

    await pg.db.transaction((tx) =>
      insertEvents(tx, jobStream(watched), [{ type: watchEnded, source, payload: { merge_id: `${watched}#1`, state: "green", retry: false, compared_sha: null, detail: "green", revert_number: null } }]),
    );
    expect(await recordDelivery(pg.db, check(mergeSha), new Date()), "an ended watch takes no hints").toEqual({ duplicate: false, jobs: [], watched: [] });
  });

  const enabledOf = async (names: string[]) => Object.fromEntries((await pg.db.select().from(repos).where(inArray(repos.fullName, names as RepoFullName[]))).map((row) => [row.fullName, row.enabled]));

  test("a repo removed from the installation is disabled, and a redelivery does not undo a later re-enable", async () => {
    const [kept, lost] = [repo(), repo()];
    await seedRepo(pg.db, RepoFullName.parse(kept));
    await seedRepo(pg.db, RepoFullName.parse(lost));
    const removed = delivery("installation_repositories", { action: "removed", repository_selection: "selected", repositories_added: [], repositories_removed: [{ full_name: lost }, { full_name: "acme/never-registered" }] }, kept);

    expect(await recordDelivery(pg.db, removed, new Date())).toEqual({ duplicate: false, jobs: [], watched: [] });
    expect(await enabledOf([kept, lost, "acme/never-registered"]), "an unregistered repo is not registered by losing it").toEqual({ [kept]: true, [lost]: false });
    const [newest] = await recentDeliveries(pg.db, "github", 1);
    expect(newest).toMatchObject({ id: removed.id, event: "installation_repositories.removed", verdict: "lost access to 2 repos", jobs: 0 });

    await pg.db.update(repos).set({ enabled: true }).where(eq(repos.fullName, RepoFullName.parse(lost)));
    expect(await recordDelivery(pg.db, removed, new Date())).toEqual({ duplicate: true, jobs: [], watched: [] });
    expect(await enabledOf([lost])).toEqual({ [lost]: true });
  });

  test("a deleted installation disables every repo it listed", async () => {
    const r = repo();
    await seedRepo(pg.db, RepoFullName.parse(r));
    expect(await recordDelivery(pg.db, delivery("installation", { action: "deleted", repositories: [{ full_name: r }] }, r), new Date())).toEqual({ duplicate: false, jobs: [], watched: [] });
    expect(await enabledOf([r])).toEqual({ [r]: false });
  });

  test("recordSourceDelivery dedupes one source's delivery ids without touching another source's", async () => {
    const id = randomUUID();
    const issue = { event: "Issue", verdict: "file" };
    expect(await recordSourceDelivery(pg.db, "linear", id, issue)).toEqual({ duplicate: false });
    expect(await recordSourceDelivery(pg.db, "linear", id, { event: "Issue", verdict: "a redelivery says something else" })).toEqual({ duplicate: true });
    expect(await recordSourceDelivery(pg.db, "slack", id, { event: "block_actions", verdict: "answer" }), "the same id from Slack is its own delivery").toEqual({ duplicate: false });
    expect(await readStream(pg.db, deliveryStream("linear", DeliveryId.parse(id)))).toMatchObject([{ payload: issue }]);
    expect((await recentDeliveries(pg.db, "linear", 5)).filter((d) => d.id === id)).toMatchObject([{ event: "Issue", verdict: "file", jobs: 0 }]);
    expect((await recentDeliveries(pg.db, "github", 50)).some((d) => d.id === id), "GitHub's list shows only GitHub deliveries").toBe(false);
  });

  test("only a source that sends deliveries records one", () => {
    const senders: DeliverySource[] = ["github", "linear", "slack"];
    // @ts-expect-error the dashboard sends no deliveries
    const dashboard: DeliverySource = "dashboard";
    expect([...senders, dashboard]).toHaveLength(4);
  });
});
