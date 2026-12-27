import { actorOf, AttemptNumber, AS_FACTORY, DEFAULT_REPO_POLICY, HINT_BUCKET_MS, jobId, RepoFullName, reportMoveId, type TaskStarter, TurnId } from "@factory/core";
import { append, attemptStream, claimJob, createDatabase, type Database, dueWakes, insertEvents, isEnabledRepo, jobStream, schema, seedRepo, setRepoPolicy } from "@factory/db";
import { migrate } from "@factory/db/migrate";
import { attemptStarted, jobClaimed, prOpened } from "@factory/events";
import { describeDb, freshDatabase, type TestDatabase, webhookRequest } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq, like } from "drizzle-orm";
import { handleGitHubWebhook, type WebhookDeps } from "./webhook";
import { moveStageNow } from "@factory/db/testing";

const SECRET = "route-secret";
const REPO = "ski043/marshal-factory-demo";
const HEAD = "a".repeat(40);

function recordingTasks(): TaskStarter & { keys: string[]; started: { task: string; args: unknown[] }[] } {
  const keys: string[] = [];
  const started: { task: string; args: unknown[] }[] = [];
  return {
    keys,
    started,
    start: async (task, args, key) => {
      keys.push(key);
      started.push({ task, args });
      return { runId: `run-${keys.length}` };
    },
    status: async () => "running",
    cancel: async () => "over",
  };
}

describeDb("POST /api/github/webhook", () => {
  let database: TestDatabase;
  let pg: Database;

  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 3);
    await seedRepo(pg.db, RepoFullName.parse("ski043/marshal-factory-demo"));
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  function deps(over: Partial<WebhookDeps> = {}) {
    const tasks = recordingTasks();
    const deferred: Promise<void>[] = [];
    const d: WebhookDeps = { db: pg.db, tasks: async () => tasks, secret: async () => SECRET, afterResponse: (work) => void deferred.push(work()), log: () => {}, ...over };
    return { d, tasks, settled: () => Promise.all(deferred) };
  }

  const deliveries = () => pg.db.select().from(schema.events).where(like(schema.events.stream, "delivery:github:%"));

  async function prJob() {
    const key = `D-${randomUUID().slice(0, 8)}`;
    const id = jobId("dashboard", key);
    const turn = TurnId.parse(`turn_${randomUUID().replaceAll("-", "").slice(0, 24)}`);
    await pg.db.transaction(async (tx) => {
      await append(tx, jobStream(id), [{ type: jobClaimed, source: "test", payload: { key, title: "t", repo: REPO } }], { expectedVersion: 0 });
      await insertEvents(tx, attemptStream(id, AttemptNumber.parse(1)), [{ type: attemptStarted, source: "test", payload: {} }], { expectedVersion: 0 });
      await insertEvents(tx, attemptStream(id, AttemptNumber.parse(1)), [{ type: prOpened, source: "test", payload: { turn_id: turn, number: 11, url: `https://github.com/${REPO}/pull/11`, head_sha: HEAD } }]);
      await moveStageNow(tx, id, { stage: "pr", eventId: reportMoveId(turn, 1) });
    });
    return id;
  }

  const checkCompleted = JSON.stringify({ action: "completed", check_run: { head_sha: HEAD, pull_requests: [] }, repository: { full_name: REPO, default_branch: "main" } });

  test("a bad signature is 401 and records nothing", async () => {
    const before = (await deliveries()).length;
    const logged: [string, Record<string, unknown>][] = [];
    const { d, tasks } = deps({ log: (msg, fields) => void logged.push([msg, fields]) });
    const response = await handleGitHubWebhook(webhookRequest("someone-else", "check_run", checkCompleted, { delivery: "guid-1" }), d);
    expect(response.status).toBe(401);
    expect(logged, "a secret mismatch shows in the logs, without the secret or the body").toEqual([["delivery refused", { status: 401, event: "check_run", delivery: "guid-1" }]]);
    expect((await deliveries()).length).toBe(before);
    expect(tasks.keys).toEqual([]);
  });

  test("a delivery answers 202 and kicks its jobs once per 5 s bucket after the response; its redelivery kicks nothing", async () => {
    const job = await prJob();
    const now = new Date(Math.floor(Date.now() / HINT_BUCKET_MS) * HINT_BUCKET_MS + 1_000);
    const { d, tasks, settled } = deps({ clock: () => now });
    const guid = randomUUID();
    const first = await handleGitHubWebhook(webhookRequest(SECRET, "check_run", checkCompleted, { delivery: guid }), d);
    await settled();
    expect(first.status).toBe(202);
    expect(tasks.keys).toEqual([`advanceJob:${job}:hint:${Math.floor(now.getTime() / HINT_BUCKET_MS)}`]);

    const again = deps({ clock: () => now });
    expect((await handleGitHubWebhook(webhookRequest(SECRET, "check_run", checkCompleted, { delivery: guid }), again.d)).status).toBe(202);
    await again.settled();
    expect(again.tasks.keys, "a redelivery hints nothing").toEqual([]);
    expect((await deliveries()).filter((e) => e.stream === `delivery:github:${guid}`)).toHaveLength(1);

    const burst = deps({ clock: () => new Date(now.getTime() + 2_000) });
    await handleGitHubWebhook(webhookRequest(SECRET, "check_run", checkCompleted), burst.d);
    await burst.settled();
    expect(burst.tasks.keys, "another delivery in the same bucket repeats the key, so the queue returns the first run").toContain(tasks.keys[0]!);
  });

  test("no stored secret is 503, and a body past the cap is 413 before anything is read", async () => {
    const { d } = deps({ secret: async () => null });
    expect((await handleGitHubWebhook(webhookRequest(SECRET, "check_run", checkCompleted), d)).status).toBe(503);
    const huge = new Request("http://factory.test/api/github/webhook", { method: "POST", headers: { "content-length": String(11 * 1024 * 1024) }, body: "{}" });
    expect((await handleGitHubWebhook(huge, deps().d)).status).toBe(413);
    const chunk = new Uint8Array(1024 * 1024);
    let sent = 0;
    const endless = new ReadableStream<Uint8Array>({ pull: (c) => void (sent++ < 64 ? c.enqueue(chunk) : c.close()) });
    const unannounced = new Request("http://factory.test/api/github/webhook", { method: "POST", body: endless, duplex: "half" } as RequestInit);
    expect((await handleGitHubWebhook(unannounced, deps().d)).status, "a body with no length stops at the cap").toBe(413);
    expect(sent).toBeLessThan(16);
  });

  test("a lost kick still answers 202: the wake row the delivery wrote stays due", async () => {
    const job = await prJob();
    const failing: TaskStarter = { start: async () => Promise.reject(new Error("429")), status: async () => "unknown", cancel: async () => "not_found" };
    const { d, settled } = deps({ tasks: async () => failing });
    expect((await handleGitHubWebhook(webhookRequest(SECRET, "check_run", checkCompleted), d)).status).toBe(202);
    await settled();
    expect((await dueWakes(pg.db, new Date(Date.now() + 1_000), 1_000)).map((w) => w.job)).toContain(job);
  });

  test("a repo removed from the App's installation is disabled, and nothing is kicked", async () => {
    const lost = RepoFullName.parse(`acme/lost-${randomUUID().slice(0, 8)}`);
    await seedRepo(pg.db, lost);
    const removed = JSON.stringify({
      action: "removed",
      installation: { id: 7 },
      repository_selection: "selected",
      repositories_added: [],
      repositories_removed: [{ id: 1, name: lost.split("/")[1], full_name: lost, private: true }],
    });
    const { d, tasks, settled } = deps();
    expect((await handleGitHubWebhook(webhookRequest(SECRET, "installation_repositories", removed), d)).status).toBe(202);
    await settled();
    expect(await isEnabledRepo(pg.db, lost)).toBe(false);
    expect(await isEnabledRepo(pg.db, RepoFullName.parse(REPO)), "a repo the delivery does not name stays enabled").toBe(true);
    expect(tasks.keys).toEqual([]);
  });

  const pushTo = (repo: string, ref: string, after: string) =>
    JSON.stringify({ ref, after, repository: { full_name: repo, default_branch: "main" }, commits: [{ added: [], modified: ["src/a.ts"], removed: [] }] });
  const recipeReads = (keys: string[]) => keys.filter((key) => key.startsWith("syncRepo:"));
  const pushed = async (body: string, delivery: string, over: Partial<WebhookDeps> = {}) => {
    const { d, tasks, settled } = deps(over);
    expect((await handleGitHubWebhook(webhookRequest(SECRET, "push", body, { delivery }), d)).status).toBe(202);
    await settled();
    return recipeReads(tasks.keys);
  };

  test("a push to main of a registered repo starts one recipe read keyed by its sha, though its file list leaves the recipe out", async () => {
    const after = "1".repeat(40);
    expect(await pushed(pushTo(REPO, "refs/heads/main", after), randomUUID())).toEqual([`syncRepo:${REPO}:push:main:${after}`]);
    expect(await pushed(pushTo("acme/unregistered", "refs/heads/main", "2".repeat(40)), randomUUID()), "an unregistered repo").toEqual([]);
  });

  test("a redelivery of a push whose first try recorded it but started nothing starts the read under the same key", async () => {
    const after = "3".repeat(40);
    const delivery = randomUUID();
    expect(await pushed(pushTo(REPO, "refs/heads/main", after), delivery, { afterResponse: () => {} }), "the first try dies before its after-response work").toEqual([]);
    expect(await pushed(pushTo(REPO, "refs/heads/main", after), delivery)).toEqual([`syncRepo:${REPO}:push:main:${after}`]);
  });

  test("a repo whose owner set another default branch reads its recipe on a push there, and not on a push to main", async () => {
    const develop = RepoFullName.parse("acme/on-develop");
    await seedRepo(pg.db, develop);
    await setRepoPolicy(pg.db, { repo: develop, next: { ...DEFAULT_REPO_POLICY, defaultBranch: "develop" }, by: actorOf("owner1"), requestId: randomUUID() });
    const after = "5".repeat(40);
    expect(await pushed(pushTo(develop, "refs/heads/develop", after), randomUUID())).toEqual([`syncRepo:${develop}:push:develop:${after}`]);
    expect(await pushed(pushTo(develop, "refs/heads/main", after), randomUUID())).toEqual([]);
  });

  test("a push to another branch starts no recipe read", async () => {
    expect(await pushed(pushTo(REPO, "refs/heads/factory/FAC-7", "4".repeat(40)), randomUUID())).toEqual([]);
  });

  const issueEvent = (action: string, number: number, { label = "factory", isPr = false, bot = false } = {}) =>
    JSON.stringify({
      action,
      issue: { number, title: "Fix the login bug", body: "It answers 500.", labels: [{ name: label }], ...(isPr ? { pull_request: { url: "x" } } : {}) },
      label: { name: label },
      sender: { id: 101, login: bot ? "renovate[bot]" : "alice", type: bot ? "Bot" : "User" },
      repository: { full_name: REPO, default_branch: "main" },
    });
  const verdictOf = async (delivery: string) => (await pg.db.select({ payload: schema.events.payload }).from(schema.events).where(eq(schema.events.stream, `delivery:github:${delivery}`)))[0]?.payload;

  test("the factory label on an issue starts one ingestSource after the response; its redelivery starts nothing", async () => {
    const delivery = randomUUID();
    const { d, tasks, settled } = deps();
    expect((await handleGitHubWebhook(webhookRequest(SECRET, "issues", issueEvent("labeled", 42), { delivery }), d)).status).toBe(202);
    await settled();
    expect(tasks.keys).toEqual([`ingest:github:${delivery}`]);
    expect(tasks.started).toEqual([
      {
        task: "ingestSource",
        args: [{ delivery, event: { kind: "file", ref: { source: "github", repo: REPO, number: 42 }, repo: REPO, task: "Fix the login bug\n\nIt answers 500.", by: { source: "github", id: 101, login: "alice" } } }],
      },
    ]);
    expect(await verdictOf(delivery)).toMatchObject({ event: "issues.labeled", verdict: `filing ${REPO}#42` });

    const again = deps();
    await handleGitHubWebhook(webhookRequest(SECRET, "issues", issueEvent("labeled", 42), { delivery }), again.d);
    await again.settled();
    expect(again.tasks.keys, "a redelivery starts nothing").toEqual([]);
  });

  test.each([
    ["a label on a pull request", issueEvent("labeled", 43, { isPr: true }), "ignored: pull request"],
    ["another label", issueEvent("labeled", 44, { label: "bug" }), "ignored: other label"],
    ["a bot's label", issueEvent("labeled", 45, { bot: true }), "ignored: bot"],
    ["another label removed", issueEvent("unlabeled", 46, { label: "bug" }), "ignored: other label"],
    ["the label removed from an issue with no job", issueEvent("unlabeled", 49), `no running job for ${REPO}#49`],
  ])("%s starts nothing and records why", async (_name, body, verdict) => {
    const delivery = randomUUID();
    const { d, tasks, settled } = deps();
    expect((await handleGitHubWebhook(webhookRequest(SECRET, "issues", body, { delivery }), d)).status).toBe(202);
    await settled();
    expect(tasks.keys).toEqual([]);
    expect(await verdictOf(delivery)).toMatchObject({ verdict });
  });

  test("an issue that already has a job starts nothing", async () => {
    await claimJob(pg.db, { source: "github", externalId: `${REPO}#47`, task: "Fix it", repo: RepoFullName.parse(REPO), claimedBy: AS_FACTORY.actor, harness: "claude", model: null }, 1_000);
    const delivery = randomUUID();
    const { d, tasks, settled } = deps();
    await handleGitHubWebhook(webhookRequest(SECRET, "issues", issueEvent("labeled", 47), { delivery }), d);
    await settled();
    expect(tasks.keys).toEqual([]);
    expect(await verdictOf(delivery)).toMatchObject({ verdict: `already filed ${REPO}#47` });
  });

  const issueComment = (number: number, association: string) =>
    JSON.stringify({
      action: "created",
      issue: { number, title: "Fix the login bug", body: "", labels: [{ name: "factory" }] },
      comment: { id: 9000 + number, body: "2", created_at: new Date().toISOString(), author_association: association, user: { id: 101, login: "alice", type: "User" } },
      sender: { id: 101, login: "alice", type: "User" },
      repository: { full_name: REPO, default_branch: "main" },
    });

  test("removing the label from a running job's issue starts a stop; a merged or failed job's starts nothing", async () => {
    await claimJob(pg.db, { source: "github", externalId: `${REPO}#50`, task: "Fix it", repo: RepoFullName.parse(REPO), claimedBy: AS_FACTORY.actor, harness: "claude", model: null }, 1_000);
    const delivery = randomUUID();
    const { d, tasks, settled } = deps();
    await handleGitHubWebhook(webhookRequest(SECRET, "issues", issueEvent("unlabeled", 50), { delivery }), d);
    await settled();
    expect(tasks.started).toEqual([{ task: "ingestSource", args: [{ delivery, event: { kind: "stop", ref: { source: "github", repo: REPO, number: 50 }, why: "unlabeled", by: { source: "github", id: 101, login: "alice" } } }] }]);
    expect(await verdictOf(delivery)).toMatchObject({ verdict: `stopping ${REPO}#50` });
    const failed = await claimJob(pg.db, { source: "github", externalId: `${REPO}#51`, task: "Fix it", repo: RepoFullName.parse(REPO), claimedBy: AS_FACTORY.actor, harness: "claude", model: null }, 1_000);
    await pg.db.transaction((tx) => moveStageNow(tx, failed.job, { stage: "failed", eventId: "turn_failed:t-51" }));
    const late = deps();
    await handleGitHubWebhook(webhookRequest(SECRET, "issues", issueEvent("closed", 51)), late.d);
    await late.settled();
    expect(late.tasks.keys).toEqual([]);
  });

  test("a collaborator's comment on a waiting job's issue starts an answer; on a job with no question, or by an outsider, nothing", async () => {
    const waiting = await claimJob(pg.db, { source: "github", externalId: `${REPO}#52`, task: "Fix it", repo: RepoFullName.parse(REPO), claimedBy: AS_FACTORY.actor, harness: "claude", model: null }, 1_000);
    await pg.db.transaction((tx) => moveStageNow(tx, waiting.job, { stage: "waiting", eventId: "pr_result:waiting:t-52" }));
    await claimJob(pg.db, { source: "github", externalId: `${REPO}#53`, task: "Fix it", repo: RepoFullName.parse(REPO), claimedBy: AS_FACTORY.actor, harness: "claude", model: null }, 1_000);
    const run = async (body: string) => {
      const delivery = randomUUID();
      const { d, tasks, settled } = deps();
      await handleGitHubWebhook(webhookRequest(SECRET, "issue_comment", body, { delivery }), d);
      await settled();
      return { keys: tasks.keys, verdict: ((await verdictOf(delivery)) as { verdict?: string } | undefined)?.verdict };
    };
    expect(await run(issueComment(52, "COLLABORATOR"))).toEqual({ keys: [expect.stringMatching(/^ingest:github:/)], verdict: `answering ${REPO}#52` });
    expect(await run(issueComment(53, "OWNER"))).toEqual({ keys: [], verdict: `no open question on ${REPO}#53` });
    expect(await run(issueComment(52, "NONE"))).toEqual({ keys: [], verdict: "ignored: outsider" });
  });

  test("a start that fails still answers 202 and is logged", async () => {
    const logged: string[] = [];
    const failing: TaskStarter = { start: async () => Promise.reject(new Error("429")), status: async () => "unknown", cancel: async () => "not_found" };
    const { d, settled } = deps({ tasks: async () => failing, log: (msg) => void logged.push(msg) });
    expect((await handleGitHubWebhook(webhookRequest(SECRET, "issues", issueEvent("labeled", 48)), d)).status).toBe(202);
    await settled();
    expect(logged).toContain("ingestSource did not start; the event applies only if the issue changes again");
  });
});
