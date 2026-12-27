import {
  actorOf,
  boardCard,
  DEFAULT_SETTINGS,
  inboxItemOf,
  JOB_LIMITS,
  type JobId,
  jobIdOf,
  POLL_EVERY_MINUTES,
  ProvisionHash,
  RepoFullName,
  reportMoveId,
  SandboxGroupId,
  SandboxId,
  SnapshotId,
  type SourceRef,
  type TaskName,
  type TaskStarter,
  type TurnId,
} from "@factory/core";
import {
  appendTurnLines,
  checkRebuild,
  claimJob,
  claimSlackMessage,
  createDatabase,
  type Database,
  type Db,
  inviteMember,
  joinMember,
  linkIdentity,
  loadBoardRow,
  loadPrHandoff,
  loadTurnProgress,
  moveStage,
  openSlackMessage,
  readStream,
  recordPrResult,
  recordTurnFact,
  saveSourceConnection,
  schema,
  sealingKeysFrom,
  seedRepo,
  slackMessageById,
  type TurnFact,
} from "@factory/db";
import type { ParsedLine } from "@factory/events";
import { migrate } from "@factory/db/migrate";
import { prReader } from "@factory/github";
import { inboxActionId, slackNoticeOf, slackRowId } from "@factory/sources";
import { githubLink, linearClient, linearLink } from "@factory/sources/link";
import { SandboxClient } from "@factory/sandbox";
import { describeDb, FAKE_DEFAULT_GROUP, FakeGitHub, FakeLinear, FakeSandboxApi, FakeSlack, freshDatabase, linkRequestId, NO_LIMIT, started, type TestDatabase, triggerId, webhookRequest } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { randomBytes, randomUUID } from "node:crypto";
import { handleGitHubWebhook } from "../../web/src/github/webhook";
import { handleLinearWebhook } from "../../web/src/linear/webhook";
import { handleSlack } from "../../web/src/slack/handler";
import { AdvanceInput, advanceJob } from "./job/advance-job";
import { noJobCrash } from "./job/crash";
import type { JobDeps } from "./job/deps";
import { reconcile } from "./reconcile/reconcile";
import { slackPlan } from "./slack/slack-sync";
import { type IngestSourceDeps, IngestSourceInput, ingestSource } from "./sources/ingest-source";
import { sourceLinks } from "./sources/links";
import { PollSourcesInput, pollSources } from "./sources/poll-sources";

const repo = RepoFullName.parse("acme/web");
const SECRET = "chaos-webhook-secret";

type Chaos = "duplicate" | "reordered" | "dropped";
const CHAOS: readonly Chaos[] = ["duplicate", "reordered", "dropped"];

type ChaosRow<W> = Readonly<Record<Chaos, { readonly expect: string; readonly run: (world: W) => Promise<void> }>>;

function cellsOf<W>(world: () => W, row: ChaosRow<W>) {
  for (const chaos of CHAOS) test(`${chaos}: ${row[chaos].expect}`, () => row[chaos].run(world()));
}

function fakeRender() {
  const runners: Partial<Record<TaskName, (args: unknown[]) => Promise<unknown>>> = {};
  const runs = new Map<string, Promise<unknown>>();
  const starts: { task: TaskName; key: string }[] = [];
  const tasks: TaskStarter = {
    async start(task, args, key) {
      starts.push({ task, key });
      if (!runs.has(key)) runs.set(key, runners[task]?.(args) ?? Promise.resolve());
      await runs.get(key);
      return { runId: `trn-${key}` };
    },
    status: async () => "running",
    cancel: async () => "over",
  };
  const ran = (task: TaskName, key: (k: string) => boolean = () => true) => new Set(starts.filter((s) => s.task === task && key(s.key)).map((s) => s.key)).size;
  return { runners, tasks, starts, ran };
}
type FakeRender = ReturnType<typeof fakeRender>;

function afterResponse() {
  const deferred: Promise<void>[] = [];
  return { afterResponse: (work: () => Promise<void>) => void deferred.push(work()), settled: () => Promise.all(deferred) };
}

function reconcileTicks(db: Db, render: FakeRender): (at: Date) => Promise<unknown> {
  const sandboxes = new SandboxClient(new FakeSandboxApi(), { pollMs: 0 });
  const target = { provisionHash: ProvisionHash.parse(randomBytes(32).toString("hex")), groupId: SandboxGroupId.parse(FAKE_DEFAULT_GROUP) };
  return (at) => reconcile({ db, tasks: render.tasks, sandboxes, baseTarget: async () => target, unparsedGroupId: undefined, clock: () => at, log: () => {} }, { at: at.toISOString() });
}

function nextMinuteAfterAPollMinute(): number {
  let minute = Math.floor(Date.now() / 60_000) + 1;
  while (minute % POLL_EVERY_MINUTES !== 1) minute++;
  return minute;
}

async function reconcileEveryMinuteOfOnePollInterval(db: Db, render: FakeRender): Promise<void> {
  const tick = reconcileTicks(db, render);
  const first = nextMinuteAfterAPollMinute();
  for (let m = 0; m < POLL_EVERY_MINUTES; m++) await tick(new Date((first + m) * 60_000));
}

async function expectProjectionsMatchReplay(db: Db) {
  const check = await checkRebuild(db);
  expect(check.tables.filter((t) => Object.keys(t.differing).length > 0)).toEqual([]);
}

const JOB_FACTS = { claimed: "job.claimed", stops: "control.requested", answers: "answer.recorded" } as const;

async function ledger(db: Db, job: JobId): Promise<Record<keyof typeof JOB_FACTS, number>> {
  const events = await readStream(db, `job:${job}`);
  const count = (type: string) => events.filter((e) => e.type === type).length;
  return { claimed: count(JOB_FACTS.claimed), stops: count(JOB_FACTS.stops), answers: count(JOB_FACTS.answers) };
}

async function openWorld() {
  const database = await freshDatabase({ setup: migrate });
  const pg = createDatabase(database.url, 4);
  await seedRepo(pg.db, repo);
  return { database, pg, render: fakeRender() };
}

async function closeWorld(world: { database: TestDatabase; pg: Database } | undefined) {
  await world?.pg.end();
  await world?.database.drop();
}

function runSourceTasks(db: Db, render: FakeRender, links: IngestSourceDeps["links"]): void {
  const deps: IngestSourceDeps = { db, tasks: async () => render.tasks, settings: { ...DEFAULT_SETTINGS, maxRunning: 1_000 }, links, log: () => {} };
  render.runners.ingestSource = ([input]) => ingestSource(deps, IngestSourceInput.parse(input));
  render.runners.pollSources = ([input]) => pollSources(deps, PollSourcesInput.parse(input));
}

const alice = { id: 101, login: "alice" };

async function githubIssuesWorld() {
  const world = await openWorld();
  const github = new FakeGitHub();
  github.installations.set(repo, 1);
  github.setRole(repo, alice.login, "write");
  runSourceTasks(world.pg.db, world.render, { github: async () => githubLink(prReader({ appId: github.appId, privateKey: github.privateKey }, github.fetch), world.pg.db) });

  type Delivery = { id: string; event: string; body: string };
  const issueDelivery = (action: "labeled" | "unlabeled", number: number): Delivery => {
    const issue = github.issues.find((i) => i.number === number)!;
    const body = JSON.stringify({
      action,
      issue: { number, title: issue.title, body: issue.body, labels: issue.labels.map((name) => ({ name })) },
      label: { name: "factory" },
      sender: { ...alice, type: "User" },
      repository: { full_name: repo, default_branch: "main" },
    });
    return { id: randomUUID(), event: "issues", body };
  };
  const ref = (number: number): SourceRef => ({ source: "github", repo, number });

  return {
    ...world,
    github,
    job: (number: number) => jobIdOf(ref(number)),
    issue: (number: number) => github.seedIssue(repo, number, { labels: [] }),
    labeled(number: number, at?: Date): Delivery {
      github.labelIssue(repo, number, alice, at);
      return issueDelivery("labeled", number);
    },
    unlabeled(number: number): Delivery {
      const issue = github.issues.find((i) => i.number === number)!;
      issue.labels = issue.labels.filter((label) => label !== "factory");
      return issueDelivery("unlabeled", number);
    },
    async deliver({ id, event, body }: Delivery) {
      const later = afterResponse();
      const response = await handleGitHubWebhook(webhookRequest(SECRET, event, body, { delivery: id }), { db: world.pg.db, tasks: async () => world.render.tasks, secret: async () => SECRET, afterResponse: later.afterResponse, log: () => {} });
      await later.settled();
      expect(response.status).toBe(202);
    },
    ingestsOf: (...deliveries: Delivery[]) => world.render.starts.filter((s) => s.task === "ingestSource" && deliveries.some((d) => s.key === `ingest:github:${d.id}`)).map((s) => s.key),
  };
}

describeDb("webhook chaos: GitHub issues", () => {
  let world: Awaited<ReturnType<typeof githubIssuesWorld>>;
  beforeAll(async () => {
    world = await githubIssuesWorld();
  });
  afterAll(() => closeWorld(world));

  cellsOf(() => world, {
    duplicate: {
      expect: "a label and its removal each delivered twice under one id give one job, one claim and one stop, each from one ingestSource run",
      async run(w) {
        w.issue(1);
        const label = w.labeled(1);
        await w.deliver(label);
        await w.deliver(label);
        const removal = w.unlabeled(1);
        await w.deliver(removal);
        await w.deliver(removal);
        expect(await ledger(w.pg.db, w.job(1))).toEqual({ claimed: 1, stops: 1, answers: 0 });
        expect(w.ingestsOf(label, removal)).toEqual([`ingest:github:${label.id}`, `ingest:github:${removal.id}`]);
        await expectProjectionsMatchReplay(w.pg.db);
      },
    },
    reordered: {
      expect: "deliveries that arrive newest first leave what GitHub shows now: a label put back keeps one unstopped job, a label taken off files none",
      async run(w) {
        w.issue(2);
        const first = w.labeled(2);
        const removal = w.unlabeled(2);
        const putBack = w.labeled(2);
        for (const delivery of [putBack, removal, first]) await w.deliver(delivery);
        expect(await ledger(w.pg.db, w.job(2))).toEqual({ claimed: 1, stops: 0, answers: 0 });

        w.issue(3);
        const label = w.labeled(3);
        const takenOff = w.unlabeled(3);
        for (const delivery of [takenOff, label]) await w.deliver(delivery);
        expect(await ledger(w.pg.db, w.job(3))).toEqual({ claimed: 0, stops: 0, answers: 0 });
        await expectProjectionsMatchReplay(w.pg.db);
      },
    },
    dropped: {
      expect: "a label whose delivery is lost is filed by the one poll inside the next reconcile interval, and its late redelivery adds nothing",
      async run(w) {
        w.issue(4);
        const lost = w.labeled(4, new Date(Date.now() - 60_000));
        const polls = w.render.ran("pollSources");
        await reconcileEveryMinuteOfOnePollInterval(w.pg.db, w.render);
        expect(w.render.ran("pollSources") - polls).toBe(1);
        expect(await ledger(w.pg.db, w.job(4))).toEqual({ claimed: 1, stops: 0, answers: 0 });
        await w.deliver(lost);
        expect(await ledger(w.pg.db, w.job(4))).toEqual({ claimed: 1, stops: 0, answers: 0 });
        expect(w.ingestsOf(lost), "the late delivery finds the job filed and starts nothing").toEqual([]);
        await expectProjectionsMatchReplay(w.pg.db);
      },
    },
  });
});

async function linearWorld() {
  const world = await openWorld();
  const linear = new FakeLinear();
  const alice = linear.addUser("Alice Member");
  const organizationId = linear.organization.id;
  runSourceTasks(world.pg.db, world.render, { linear: async () => linearLink(linearClient(linear.apiKey, { fetch: linear.fetch }), world.pg.db, { defaultRepo: repo, organizationId }) });

  type Delivery = { id: string; payload: Record<string, unknown> };
  const delivery = (issueId: string, updatedFrom: Record<string, unknown>): Delivery => ({ id: randomUUID(), payload: linear.issueDelivery(issueId, "update", alice, updatedFrom) });

  return {
    ...world,
    linear,
    job: (issueId: string) => jobIdOf({ source: "linear", issue: issueId }),
    issue: () => linear.seedIssue({ title: "Fix the login bug", description: "It answers 500." }).id,
    labeled: (issueId: string, at?: Date) => delivery(issueId, linear.label(issueId, "factory", alice, at).updatedFrom),
    unlabeled: (issueId: string) => delivery(issueId, linear.unlabel(issueId, "factory", alice).updatedFrom),
    async deliver({ id, payload }: Delivery) {
      const later = afterResponse();
      const { headers, body } = linear.sign({ ...payload, webhookTimestamp: Date.now() }, id, SECRET);
      const response = await handleLinearWebhook(new Request("https://factory.test/api/linear/webhook", { method: "POST", headers, body }), {
        db: world.pg.db,
        tasks: async () => world.render.tasks,
        inbound: async () => ({ secret: SECRET, organizationId }),
        afterResponse: later.afterResponse,
        log: () => {},
      });
      await later.settled();
      expect(response.status).toBe(200);
    },
    ingestsOf: (...deliveries: Delivery[]) => world.render.starts.filter((s) => s.task === "ingestSource" && deliveries.some((d) => s.key === `ingest:linear:${d.id}`)).map((s) => s.key),
  };
}

describeDb("webhook chaos: Linear issues", () => {
  let world: Awaited<ReturnType<typeof linearWorld>>;
  beforeAll(async () => {
    world = await linearWorld();
  });
  afterAll(() => closeWorld(world));

  cellsOf(() => world, {
    duplicate: {
      expect: "a label and its removal each delivered twice under one id give one job, one claim and one stop, each from one ingestSource run",
      async run(w) {
        const issue = w.issue();
        const label = w.labeled(issue);
        await w.deliver(label);
        await w.deliver(label);
        const removal = w.unlabeled(issue);
        await w.deliver(removal);
        await w.deliver(removal);
        expect(await ledger(w.pg.db, w.job(issue))).toEqual({ claimed: 1, stops: 1, answers: 0 });
        expect(w.ingestsOf(label, removal)).toEqual([`ingest:linear:${label.id}`, `ingest:linear:${removal.id}`]);
        await expectProjectionsMatchReplay(w.pg.db);
      },
    },
    reordered: {
      expect: "deliveries that arrive newest first leave what Linear shows now: a label put back keeps one unstopped job, a label taken off files none",
      async run(w) {
        const kept = w.issue();
        const first = w.labeled(kept);
        const removal = w.unlabeled(kept);
        const putBack = w.labeled(kept);
        for (const delivery of [putBack, removal, first]) await w.deliver(delivery);
        expect(await ledger(w.pg.db, w.job(kept))).toEqual({ claimed: 1, stops: 0, answers: 0 });

        const gone = w.issue();
        const label = w.labeled(gone);
        const takenOff = w.unlabeled(gone);
        for (const delivery of [takenOff, label]) await w.deliver(delivery);
        expect(await ledger(w.pg.db, w.job(gone))).toEqual({ claimed: 0, stops: 0, answers: 0 });
        await expectProjectionsMatchReplay(w.pg.db);
      },
    },
    dropped: {
      expect: "a label whose delivery is lost is filed by the one poll inside the next reconcile interval, and its late redelivery adds nothing",
      async run(w) {
        const issue = w.issue();
        const lost = w.labeled(issue, new Date(Date.now() - 60_000));
        const polls = w.render.ran("pollSources");
        await reconcileEveryMinuteOfOnePollInterval(w.pg.db, w.render);
        expect(w.render.ran("pollSources") - polls).toBe(1);
        expect(await ledger(w.pg.db, w.job(issue))).toEqual({ claimed: 1, stops: 0, answers: 0 });
        await w.deliver(lost);
        expect(await ledger(w.pg.db, w.job(issue))).toEqual({ claimed: 1, stops: 0, answers: 0 });
        expect(w.ingestsOf(lost), "the late delivery finds the job filed and starts nothing").toEqual([]);
        await expectProjectionsMatchReplay(w.pg.db);
      },
    },
  });
});

const HEAD = "d".repeat(40);

const turnStarted = (name: string): TurnFact[] => [
  { kind: "sandbox_reserved", name, recipeHash: null, baseBranch: "main" },
  { kind: "sandbox_attached", name, sandboxId: SandboxId.parse(`sbx-${name}`), snapshotId: SnapshotId.parse(`snp-${name}`), credential: "proxy" },
  { kind: "workspace_prepared", path: `/workspace/${name}`, baseSha: "e".repeat(40), mode: "clone" },
  { kind: "turn_started", runId: `trn-${name}`, sandboxId: SandboxId.parse(`sbx-${name}`), deadline: new Date(Date.now() + 3_600_000), credential: "proxy" },
];

async function recordFacts(db: Db, turn: TurnId, facts: TurnFact[]) {
  for (const fact of facts) expect(await recordTurnFact(db, await loadTurnProgress(db, turn), fact)).toBe("recorded");
}

async function githubPrWorld() {
  const world = await openWorld();
  const github = new FakeGitHub();
  github.seedRepo(repo, { "README.md": "hi\n" });
  const reader = async () => prReader({ appId: github.appId, privateKey: github.privateKey }, github.fetch);
  const jobDeps: JobDeps = {
    db: world.pg.db,
    runId: "trn-chaos",
    tasks: world.render.tasks,
    maxRunning: NO_LIMIT,
    keptSandboxMs: 0,
    llmSettleMs: 0,
    sandboxes: { terminate: async () => {} },
    deliverControl: async () => {},
    stopCommand: async () => {},
    followTurn: async () => {},
    publicUrl: async () => null,
    prReader: reader,
    links: sourceLinks(world.pg.db, { github: reader, linear: async () => null }),
    crash: noJobCrash,
    clock: () => new Date(),
    sleep: async () => {},
    log: () => {},
  };
  world.render.runners.advanceJob = ([input]) => advanceJob(jobDeps, AdvanceInput.parse(input));

  type Delivery = { id: string; body: string };
  return {
    ...world,
    github,
    jobDeps,
    async withPr(number: number): Promise<JobId> {
      const c = started(await claimJob(world.pg.db, { source: "dashboard", externalId: randomUUID(), task: "Create hello.txt", repo, claimedBy: actorOf("owner") }, NO_LIMIT));
      await recordFacts(world.pg.db, c.turn, [...turnStarted(`pr${number}`), { kind: "turn_ended", outcome: "done", lastSeq: 0, costUsd: null }, { kind: "pr_dispatched", requestSeq: null, runId: `trn-pr-${number}`, generation: 1 }]);
      await recordPrResult(world.pg.db, await loadPrHandoff(world.pg.db, { job: c.job, attempt: c.attempt, turn: c.turn, requestSeq: null }), { kind: "opened", number, url: `https://github.com/${repo}/pull/${number}`, headSha: HEAD }, `trn-pr-${number}`);
      github.refs.set(`${repo}#factory/pr-${number}`, HEAD);
      github.pulls.push({ repo, number, head: `factory/pr-${number}`, base: "main", title: "t", body: "", state: "open", merged: null, draft: false, mergeable: true, author: github.bot.name });
      return c.job;
    },
    pullRequest: (action: "closed" | "synchronize", number: number): Delivery => ({
      id: randomUUID(),
      body: JSON.stringify({ action, number, pull_request: { head: { ref: `factory/pr-${number}` }, merged: action === "closed" }, sender: { id: 7, login: "jan", type: "User" }, repository: { full_name: repo, default_branch: "main" } }),
    }),
    async deliver({ id, body }: Delivery, at = new Date()) {
      const later = afterResponse();
      const response = await handleGitHubWebhook(webhookRequest(SECRET, "pull_request", body, { delivery: id }), { db: world.pg.db, tasks: async () => world.render.tasks, secret: async () => SECRET, afterResponse: later.afterResponse, clock: () => at, log: () => {} });
      await later.settled();
      expect(response.status).toBe(202);
    },
    async merged(job: JobId) {
      const [row] = await world.pg.db.select({ stage: schema.jobs.stage, prState: schema.jobs.prState }).from(schema.jobs).where(eq(schema.jobs.id, job));
      const merges = await world.pg.db.select().from(schema.merges).where(eq(schema.merges.job, job));
      const recorded = (await readStream(world.pg.db, `job:${job}`)).filter((e) => e.type === "merge.recorded");
      return { stage: row?.stage, prState: row?.prState, merges: merges.length, recorded: recorded.length };
    },
    reactorRuns: (job: JobId) => world.render.ran("advanceJob", (key) => key.startsWith(`advanceJob:${job}:`)),
  };
}

const MERGED_ONCE = { stage: "merged", prState: "merged", merges: 1, recorded: 1 } as const;

describeDb("webhook chaos: GitHub pull requests", () => {
  let world: Awaited<ReturnType<typeof githubPrWorld>>;
  beforeAll(async () => {
    world = await githubPrWorld();
  });
  afterAll(() => closeWorld(world));

  cellsOf(() => world, {
    duplicate: {
      expect: "a human merge's pull_request delivery arriving twice under one id starts one reactor run and records the merge once",
      async run(w) {
        const job = await w.withPr(11);
        w.github.mergePull(11, "jan");
        const closed = w.pullRequest("closed", 11);
        await w.deliver(closed);
        await w.deliver(closed);
        expect(await w.merged(job)).toEqual(MERGED_ONCE);
        expect(w.reactorRuns(job)).toBe(1);
        await expectProjectionsMatchReplay(w.pg.db);
      },
    },
    reordered: {
      expect: "a stale synchronize delivered after the merge's closed delivery finds the job merged, kicks no reactor, and leaves the one merge",
      async run(w) {
        const job = await w.withPr(12);
        const pushed = w.pullRequest("synchronize", 12);
        w.github.mergePull(12, "jan");
        const closed = w.pullRequest("closed", 12);
        const now = Date.now();
        await w.deliver(closed, new Date(now));
        await w.deliver(pushed, new Date(now + 10_000));
        expect(await w.merged(job)).toEqual(MERGED_ONCE);
        expect(w.reactorRuns(job), "the late delivery, in a hint bucket of its own, targets no merged job").toBe(1);
        await expectProjectionsMatchReplay(w.pg.db);
      },
    },
    dropped: {
      expect: "with the merge's delivery lost, the job's own wake comes due within the quiet PR poll and reconcile's kick records the merge once",
      async run(w) {
        const job = await w.withPr(13);
        await advanceJob(w.jobDeps, { job });
        const [wake] = await w.pg.db.select().from(schema.jobWakes).where(eq(schema.jobWakes.job, job));
        expect(wake?.wakeAt, "an open PR's job keeps a wake row, so a lost webhook is not the only way to learn of a merge").not.toBeNull();
        expect(wake!.wakeAt!.getTime() - Date.now()).toBeLessThanOrEqual(JOB_LIMITS.quietPrPollMs);
        w.github.mergePull(13, "jan");
        const tick = reconcileTicks(w.pg.db, w.render);
        await tick(wake!.wakeAt!);
        await tick(new Date(wake!.wakeAt!.getTime() + 60_000));
        expect(await w.merged(job)).toEqual(MERGED_ONCE);
        await expectProjectionsMatchReplay(w.pg.db);
      },
    },
  });
});

const keys = sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: "c".repeat(32) });
const OWNER_SLACK = "U0OWNER";
const MONA_SLACK = "U0MONA";

async function slackWorld() {
  const world = await openWorld();
  const { db } = world.pg;
  const slack = new FakeSlack();
  await db.insert(schema.users).values([
    { id: "owner1", name: "Octo Cat", email: "octocat@example.test", githubLogin: "octocat" },
    { id: "mona1", name: "Mona", email: "mona@example.test", githubLogin: "monalisa" },
  ]);
  await db.insert(schema.accounts).values([
    { id: "acc-owner", userId: "owner1", providerId: "github", accountId: "583231" },
    { id: "acc-mona", userId: "mona1", providerId: "github", accountId: "583999" },
  ]);
  await db.insert(schema.ownerBinding).values({ githubId: "583231", githubLogin: "octocat" });
  await inviteMember(db, { login: "monalisa", by: actorOf("owner1"), requestId: randomUUID(), ownerLogin: "octocat", now: new Date() });
  await joinMember(db, { login: "monalisa", githubId: "583999", githubLogin: "monalisa", atVersion: 1 });
  await linkIdentity(db, "owner1", { provider: "slack", externalId: OWNER_SLACK, workspaceId: slack.team.id, displayName: "Octo Cat" }, linkRequestId());
  await linkIdentity(db, "mona1", { provider: "slack", externalId: MONA_SLACK, workspaceId: slack.team.id, displayName: "Mona" }, linkRequestId());
  const config = { teamId: slack.team.id, teamName: slack.team.name, botUserId: slack.botUserId, oauthClientId: null, notify: { kind: "owner_dm" as const } };
  await saveSourceConnection(db, keys, "slack", { config, inbound: { signingSecret: slack.signingSecret, oauthClientSecret: null }, outbound: { botToken: slack.botToken }, state: "connected" }, actorOf("owner1"));

  return {
    ...world,
    slack,
    async asking(): Promise<{ job: JobId; rowId: string }> {
      const c = started(await claimJob(db, { source: "dashboard", externalId: randomUUID(), task: "Ask me", repo, claimedBy: "user:owner1" }, NO_LIMIT));
      await recordFacts(db, c.turn, turnStarted(`ask${c.turn.slice(-6)}`));
      const report = { kind: "event", seq: 1, event: { type: "stage.reported", payload: { stage: "waiting", summary: "two fit", question: { text: "Which one?", options: ["Left", "Right"] } } } } satisfies ParsedLine;
      await db.transaction(async (tx) => {
        const [row] = await appendTurnLines(tx, { job: c.job, turn: c.turn }, [report]);
        await moveStage(tx, c.job, { stage: "waiting", at: row!.createdAt, eventId: reportMoveId(c.turn, 1) });
      });
      await recordFacts(db, c.turn, [{ kind: "turn_ended", outcome: "done", lastSeq: 1, costUsd: null }]);
      const now = new Date();
      const item = inboxItemOf(boardCard((await loadBoardRow(db, c.job))!, now), now)!;
      const notice = slackNoticeOf(item)!;
      const rowId = slackRowId(item.key);
      await claimSlackMessage(db, { id: rowId, itemKey: item.key, kind: notice.kind, job: c.job, channel: "D0OWNER", fingerprint: notice.fingerprint }, "sync", now, 120_000);
      await openSlackMessage(db, rowId, "sync", "1700000000.000100", notice.fingerprint, now);
      return { job: c.job, rowId };
    },
    press: (user: string, rowId: string, option: number, trigger = triggerId()) => ({
      trigger,
      request: slack.blockAction(user, { action_id: inboxActionId("answer", option), block_id: rowId }, {}, { container: { type: "message", message_ts: "1.2", channel_id: "D0OWNER" }, trigger }),
    }),
    async deliver(press: { request: Request }) {
      const later = afterResponse();
      const response = await handleSlack(press.request.clone() as Request, "interactions", {
        db,
        tasks: async () => world.render.tasks,
        signingSecret: async () => slack.signingSecret,
        baseUrl: "https://factory.example",
        afterResponse: later.afterResponse,
        fetch: (url, init) => slack.fetch(url, init),
        log: () => {},
      });
      await later.settled();
      expect(response.status).toBe(200);
    },
    answersBy: async (job: JobId) => (await readStream(db, `job:${job}`)).filter((e) => e.type === "answer.recorded").map((e) => (e.payload as { by: string; option: number | null }).by),
    syncsFor: (...triggers: string[]) => world.render.starts.filter((s) => s.task === "slackSync" && triggers.some((t) => s.key.includes(t))).length,
  };
}

describeDb("webhook chaos: Slack presses", () => {
  let world: Awaited<ReturnType<typeof slackWorld>>;
  beforeAll(async () => {
    world = await slackWorld();
  });
  afterAll(() => closeWorld(world));

  cellsOf(() => world, {
    duplicate: {
      expect: "Slack's retry of one press under the same trigger id answers once, replies once and starts one slackSync",
      async run(w) {
        const { job, rowId } = await w.asking();
        const press = w.press(MONA_SLACK, rowId, 0);
        await w.deliver(press);
        const replies = w.slack.responses.length;
        await w.deliver(press);
        expect(w.slack.responses.length, "the retry sends Mona no second reply").toBe(replies);
        expect(await w.answersBy(job)).toEqual([actorOf("mona1")]);
        expect(w.syncsFor(press.trigger)).toBe(1);
        await expectProjectionsMatchReplay(w.pg.db);
      },
    },
    reordered: {
      expect: "two people's presses delivered in the opposite order they pressed answer once, as the press that arrived first",
      async run(w) {
        const { job, rowId } = await w.asking();
        const monaFirst = w.press(MONA_SLACK, rowId, 0);
        const ownerSecond = w.press(OWNER_SLACK, rowId, 1);
        await w.deliver(ownerSecond);
        await w.deliver(monaFirst);
        expect(await w.answersBy(job)).toEqual([actorOf("owner1")]);
        await expectProjectionsMatchReplay(w.pg.db);
      },
    },
    dropped: {
      expect: "a press Slack never delivers records nothing and leaves the notice open with its buttons, which no poll repairs; the person's next press answers once",
      async run(w) {
        const { job, rowId } = await w.asking();
        w.press(MONA_SLACK, rowId, 0);
        expect(await w.answersBy(job)).toEqual([]);
        expect(await slackMessageById(w.pg.db, rowId)).toMatchObject({ state: "open", pendingAt: null });
        const plan = await slackPlan(w.pg.db, new Date());
        expect(plan.ops.filter((op) => ("row" in op ? op.row.id : null) === rowId), "slackSync has nothing to redo for a press it never saw").toEqual([]);
        await w.deliver(w.press(MONA_SLACK, rowId, 0));
        expect(await w.answersBy(job)).toEqual([actorOf("mona1")]);
        await expectProjectionsMatchReplay(w.pg.db);
      },
    },
  });
});

