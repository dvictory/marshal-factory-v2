import { actorOf, QuestionId, BaseSnapshotBuildId, type SnapshotBuildStatus, baseBuildKey, JOB_LIMITS, ProvisionHash, RECONCILE_CADENCE, RepoFullName, type RunStatus, SandboxGroupId, SandboxId, SnapshotId, SWEEP, type TaskName, type TaskStarter, type TurnId, WarmKey, WarmSnapshotBuildId } from "@factory/core";
import {
  checksSandboxNameOf,
  claimJob,
  createDatabase,
  type Database,
  dispatchTurn,
  jobsAhead,
  loadPrHandoff,
  loadWarmTarget,
  loadTurnProgress,
  otherLiveJobs,
  readHeartbeats,
  readStream,
  recordChecksFact,
  recordPrResult,
  recordRecipeRead,
  recordTurnFact,
  sandboxNameOf,
  saveSourceConnection,
  updateSourceConfig,
  schema,
  sealingKeysFrom,
  seedRepo,
  type TurnFact,
} from "@factory/db";
import { migrate } from "@factory/db/migrate";
import { SandboxClient } from "@factory/sandbox";
import { describeDb, FAKE_DEFAULT_GROUP, FakeSandboxApi, freshDatabase, NO_LIMIT, started, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { randomBytes, randomUUID } from "node:crypto";
import { advanceJob } from "../job/advance-job";
import { noJobCrash } from "../job/crash";
import type { JobDeps } from "../job/deps";
import { seedReadyBaseSnapshot } from "../dev/seed-base-snapshot";
import { reconcile, type ReconcileDeps } from "./reconcile";
import { NO_LINKS } from "../sources/links";

const sandboxId = SandboxId.parse("sbx-reconcile1");
const minute = (at: Date) => new Date(Math.floor(at.getTime() / 60_000) * 60_000);
const OFF_MINUTE = (at: Date) => new Date(minute(at).getTime() + 60_000 * (Math.floor(at.getTime() / 60_000) % 10 === 0 ? 1 : 0));

describeDb("reconcile against Postgres", () => {
  let database: TestDatabase;
  let pg: Database;
  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 8);
    await seedRepo(pg.db, RepoFullName.parse("acme/web"));
    const foreign = await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Left waiting by another test", repo: RepoFullName.parse("acme/web"), claimedBy: "owner" }, 0);
    expect(foreign.turn, "every test here shares the queue with an older job it did not create").toBeNull();
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });
  beforeEach(async () => {
    await pg.db.delete(schema.jobWakes);
  });

  function world(clock: () => Date, maxRunning = NO_LIMIT, reactorsStart: Promise<void> = Promise.resolve(), keptMs: number = JOB_LIMITS.keptSandboxMs) {
    const runs = new Map<string, Promise<unknown>>();
    const starts: { task: TaskName; key: string }[] = [];
    const terminated: SandboxId[] = [];
    const api = new FakeSandboxApi();
    const tasks: TaskStarter = {
      async start(task, args, key) {
        starts.push({ task, key });
        if (!runs.has(key)) runs.set(key, task === "advanceJob" ? reactorsStart.then(() => advanceJob(job, args[0] as { job: never })) : Promise.resolve());
        await runs.get(key);
        return { runId: `trn-${[...runs.keys()].indexOf(key) + 1}` };
      },
      status: async (): Promise<RunStatus> => "running",
      cancel: async () => "canceled" as const,
    };
    const job: JobDeps = { db: pg.db, runId: "trn-test", tasks, maxRunning, keptSandboxMs: keptMs, llmSettleMs: 0, sandboxes: { terminate: async (id) => void terminated.push(id) }, deliverControl: async () => {}, stopCommand: async () => {}, followTurn: async () => {}, publicUrl: async () => null, prReader: async () => null, links: NO_LINKS, crash: noJobCrash, clock, sleep: async () => {}, log: () => {} };
    const sandboxes = new SandboxClient(api, { pollMs: 0 });
    const target = { provisionHash: ProvisionHash.parse(randomBytes(32).toString("hex")), groupId: SandboxGroupId.parse(FAKE_DEFAULT_GROUP) };
    const deps: ReconcileDeps = { db: pg.db, tasks, sandboxes, baseTarget: async () => target, unparsedGroupId: undefined, clock, log: () => {} };
    return { deps, starts, runs, terminated, api, sandboxes, target };
  }

  const claim = (max = NO_LIMIT) => claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Create hello.txt", repo: RepoFullName.parse("acme/web"), claimedBy: "owner" }, max);

  async function record(turn: TurnId, facts: TurnFact[]) {
    for (const fact of facts) expect(await recordTurnFact(pg.db, await loadTurnProgress(pg.db, turn), fact)).toBe("recorded");
  }

  const attached: TurnFact[] = [
    { kind: "sandbox_reserved", name: "fx-reconcile", recipeHash: null, baseBranch: "main" },
    { kind: "sandbox_attached", name: "fx-reconcile", sandboxId, snapshotId: SnapshotId.parse("snp-reconcile1"), credential: "proxy" },
    { kind: "workspace_prepared", path: "/workspace/reconcile", baseSha: "f".repeat(40), mode: "clone" },
    { kind: "turn_started", runId: "trn-turn", sandboxId, deadline: new Date(Date.now() + 3_600_000), credential: "proxy" },
  ];

  const facts = async (stream: string, type: string) => (await readStream(pg.db, stream)).filter((e) => e.type === type);
  const kicks = (starts: { task: TaskName; key: string }[]) => starts.filter((s) => s.task === "advanceJob").map((s) => s.key);
  const wakeOf = async (job: string) => (await pg.db.select().from(schema.jobWakes).where(eq(schema.jobWakes.job, job)))[0];

  test("a turn_failed job's kept sandbox is released by the tick after stage_at + 3 days", async () => {
    const c = await claim().then(started);
    await record(c.turn, [...attached, { kind: "turn_ended", outcome: "failed_agent", lastSeq: 0, costUsd: null }]);
    const now = new Date();
    const early = world(() => now);
    await reconcile(early.deps, { at: OFF_MINUTE(now).toISOString() });
    expect(kicks(early.starts), "the turn's own wake is due, so the first tick kicks").toHaveLength(1);
    expect(early.terminated, "the sandbox is kept").toEqual([]);
    const kept = await wakeOf(c.job);
    expect(kept?.wakeAt?.getTime()).toBeGreaterThan(now.getTime() + JOB_LIMITS.keptSandboxMs - 60_000);

    const nextDay = world(() => new Date(now.getTime() + 86_400_000));
    await reconcile(nextDay.deps, { at: OFF_MINUTE(now).toISOString() });
    expect(kicks(nextDay.starts), "nothing is due a day later").toEqual([]);

    const later = new Date((kept?.wakeAt?.getTime() ?? 0) + 1_000);
    const due = world(() => later);
    await reconcile(due.deps, { at: OFF_MINUTE(later).toISOString() });
    expect(kicks(due.starts)).toEqual([`advanceJob:${c.job}:wake:${kept?.wakeAt?.getTime()}`]);
    expect(due.terminated).toEqual([sandboxId]);
    expect(await facts(`job:${c.job}`, "sandbox.released")).toHaveLength(1);
    expect((await wakeOf(c.job))?.wakeAt).toBeNull();
  });

  test("facts whose kicks were lost are kicked by the next tick: a stop's release, a PR result, and a slot that freed", async () => {
    const pr = await claim().then(started);
    await record(pr.turn, [...attached, { kind: "turn_ended", outcome: "done", lastSeq: 0, costUsd: null }, { kind: "pr_dispatched", requestSeq: null, runId: "trn-pr-1", generation: 1 }]);
    await pg.db.delete(schema.jobWakes);
    const stopped = await claim().then(started);
    await record(stopped.turn, [...attached, { kind: "turn_ended", outcome: "cancelled", lastSeq: 0, costUsd: null }]);
    await recordPrResult(pg.db, await loadPrHandoff(pg.db, { job: pr.job, attempt: pr.attempt, turn: pr.turn, requestSeq: null }), { kind: "failed", reason: "not_installed", detail: "install" }, "trn-pr-1");

    const holder = await claim().then(started);
    await dispatchTurn(pg.db, world(() => new Date()).deps.tasks, holder.turn);
    const queued = await claim(await otherLiveJobs(pg.db, null));
    expect(queued.turn).toBeNull();
    const full = await jobsAhead(pg.db, queued.job);
    const now = new Date();
    await advanceJob(
      { db: pg.db, runId: "trn-test", tasks: world(() => now).deps.tasks, maxRunning: full, keptSandboxMs: JOB_LIMITS.keptSandboxMs, llmSettleMs: 0, sandboxes: { terminate: async () => {} }, deliverControl: async () => {}, stopCommand: async () => {}, followTurn: async () => {}, publicUrl: async () => null, prReader: async () => null, links: NO_LINKS, crash: noJobCrash, clock: () => now, sleep: async () => {}, log: () => {} },
      { job: queued.job },
    );
    expect((await wakeOf(queued.job))?.wakeAt?.getTime()).toBe(now.getTime() + JOB_LIMITS.slotPollMs);
    await record(holder.turn, [{ kind: "turn_ended", outcome: "failed_agent", lastSeq: 0, costUsd: null }]);

    const tick = new Date(now.getTime() + JOB_LIMITS.slotPollMs + 1_000);
    const w = world(() => tick, full, Promise.resolve(), 0);
    await reconcile(w.deps, { at: OFF_MINUTE(tick).toISOString() });
    const kicked = new Set(kicks(w.starts).map((key) => key.split(":wake:")[0]));
    for (const job of [stopped.job, pr.job, queued.job]) expect(kicked).toContain(`advanceJob:${job}`);
    expect(w.terminated, "the stopped job's sandbox is released").toContain(sandboxId);
    const [turn] = await pg.db.select({ id: schema.turns.id }).from(schema.turns).where(eq(schema.turns.job, queued.job));
    expect(w.starts.map((s) => s.key), "the queued job got its slot and its first run").toContain(`runTurn:${turn?.id}:1`);
  });

  test("two ticks in one minute start one reactor per wake", async () => {
    const c = await claim().then(started);
    await record(c.turn, [...attached, { kind: "turn_ended", outcome: "cancelled", lastSeq: 0, costUsd: null }]);
    const at = OFF_MINUTE(new Date()).toISOString();
    const hold = Promise.withResolvers<void>();
    const w = world(() => new Date(), NO_LIMIT, hold.promise, 0);
    const ticks = Promise.all([reconcile(w.deps, { at }), reconcile(w.deps, { at })]);
    for (let i = 0; i < 400 && kicks(w.starts).length < 2; i++) await Bun.sleep(5);
    hold.resolve();
    await ticks;
    const keys = kicks(w.starts);
    expect(keys).toHaveLength(2);
    expect(new Set(keys).size).toBe(1);
    expect(await facts(`job:${c.job}`, "sandbox.released")).toHaveLength(1);
  });

  test("a stuck base snapshot build is abandoned and its builder terminated, a fresh one is left alone, and the abandoned provision builds again", async () => {
    const group = SandboxGroupId.parse(FAKE_DEFAULT_GROUP);
    const build = async (staleSeconds: number, provisionHash: ProvisionHash) => {
      const id = BaseSnapshotBuildId.parse(`base_${randomUUID()}`);
      await pg.db.insert(schema.baseSnapshots).values({ id, provisionHash, sandboxGroupId: group, leaseOwner: "trn-builder", heartbeatAt: sql`now() - make_interval(secs => ${staleSeconds})` });
      return id;
    };
    const w = world(() => new Date());
    const stuck = await build(200, w.target.provisionHash);
    const fresh = await build(10, ProvisionHash.parse("b".repeat(64)));
    const builder = await w.sandboxes.create({ name: stuck, groupId: group, source: { kind: "base-image" }, networkPolicy: { type: "allow-all" } });

    const at = OFF_MINUTE(new Date());
    expect((await reconcile(w.deps, { at: at.toISOString() })).builds).toEqual({ abandoned: 1, base: "started" });
    const rows = await pg.db.select({ id: schema.baseSnapshots.id, status: schema.baseSnapshots.status }).from(schema.baseSnapshots);
    expect(rows.find((r) => r.id === stuck)?.status).toBe("failed");
    expect(rows.find((r) => r.id === fresh)?.status).toBe("building");
    expect(w.api.sandboxes.get(builder.id)?.status).toBe("terminated");
    expect(baseBuilds(w.starts)).toEqual([baseBuildKey(w.target.provisionHash, group, 1, at)]);
  });

  const baseBuilds = (starts: { task: TaskName; key: string }[]) => starts.filter((s) => s.task === "buildBaseSnapshot").map((s) => s.key);

  async function seedBuilds(target: { provisionHash: ProvisionHash; groupId: SandboxGroupId }, oldestFirst: SnapshotBuildStatus[]) {
    for (const [i, status] of oldestFirst.entries()) {
      const startedAt = new Date(Date.now() - (oldestFirst.length - i) * 60_000);
      const settled = { startedAt, finishedAt: new Date(startedAt.getTime() + 30_000) };
      const snapshotId = SnapshotId.parse(`snp-seed${i}`);
      const fields = {
        building: { leaseOwner: "trn-builder", heartbeatAt: new Date(), startedAt },
        ready: { ...settled, snapshotId },
        failed: { ...settled, error: "base.sh install exited 1" },
        gone: { ...settled, snapshotId, retiredAt: new Date() },
      }[status];
      await pg.db.insert(schema.baseSnapshots).values({ id: BaseSnapshotBuildId.parse(`base_${randomUUID()}`), provisionHash: target.provisionHash, sandboxGroupId: target.groupId, status, ...fields });
    }
  }

  const TICK = OFF_MINUTE(new Date());
  const tickAt = (at = TICK) => ({ at: at.toISOString() });

  test("with no base snapshot build, a tick starts one, and a tick before its row exists reuses the key", async () => {
    const w = world(() => new Date());
    expect((await reconcile(w.deps, tickAt())).builds).toEqual({ abandoned: 0, base: "started" });
    expect((await reconcile(w.deps, tickAt())).builds).toEqual({ abandoned: 0, base: "started" });
    const key = baseBuildKey(w.target.provisionHash, w.target.groupId, 0, TICK);
    expect(baseBuilds(w.starts)).toEqual([key, key]);
    expect([...w.runs.keys()].filter((k) => k.startsWith("buildBaseSnapshot:")), "the queue runs one build for the repeated key").toEqual([key]);
  });

  test("a build run that died before it wrote its row is started again under a new key the next hour", async () => {
    const w = world(() => new Date());
    const nextHour = new Date(TICK.getTime() + 3_600_000);
    await reconcile(w.deps, tickAt());
    await reconcile(w.deps, tickAt(nextHour));
    expect(baseBuilds(w.starts)).toEqual([baseBuildKey(w.target.provisionHash, w.target.groupId, 0, TICK), baseBuildKey(w.target.provisionHash, w.target.groupId, 0, nextHour)]);
  });

  test("a ready or live building base snapshot starts nothing", async () => {
    for (const [status, base] of [["ready", "ready"], ["building", "building"]] as const) {
      const w = world(() => new Date());
      await seedBuilds(w.target, ["failed", status]);
      expect((await reconcile(w.deps, tickAt())).builds, status).toEqual({ abandoned: 0, base });
      expect(baseBuilds(w.starts), status).toEqual([]);
    }
  });

  test("a failed build is retried under a new key, until three failures in a row", async () => {
    const w = world(() => new Date());
    await seedBuilds(w.target, ["failed"]);
    expect((await reconcile(w.deps, tickAt())).builds).toEqual({ abandoned: 0, base: "started" });
    await seedBuilds(w.target, ["failed"]);
    await reconcile(w.deps, tickAt());
    expect(baseBuilds(w.starts)).toEqual([baseBuildKey(w.target.provisionHash, w.target.groupId, 1, TICK), baseBuildKey(w.target.provisionHash, w.target.groupId, 2, TICK)]);

    await seedBuilds(w.target, ["failed"]);
    expect((await reconcile(w.deps, tickAt())).builds).toEqual({ abandoned: 0, base: "exhausted" });
    expect(baseBuilds(w.starts)).toHaveLength(2);
  });

  test("failures before a snapshot went missing do not count toward the limit", async () => {
    const w = world(() => new Date());
    await seedBuilds(w.target, ["failed", "failed", "failed", "gone", "failed"]);
    expect((await reconcile(w.deps, tickAt())).builds).toEqual({ abandoned: 0, base: "started" });
    expect(baseBuilds(w.starts)).toEqual([baseBuildKey(w.target.provisionHash, w.target.groupId, 5, TICK)]);
  });

  test("each tick starts a recipe read for every enabled repo never read, keyed so a 10-minute window starts one", async () => {
    const web = RepoFullName.parse("acme/web");
    const at = new Date("2026-12-07T12:01:00Z");
    const first = world(() => at);
    expect((await reconcile(first.deps, { at: at.toISOString() })).recipes).toEqual({ unread: 1, started: 1 });
    const reads = (starts: { task: TaskName; key: string }[]) => starts.filter((s) => s.task === "syncRepo").map((s) => s.key);
    const window = Math.floor(at.getTime() / 600_000);
    expect(reads(first.starts)).toEqual([`syncRepo:${web}:reconcile:${window}`]);

    const later = world(() => new Date(at.getTime() + 60_000));
    await reconcile(later.deps, { at: at.toISOString() });
    expect(reads(later.starts), "the next minute repeats the key, so the queue returns the run already started").toEqual([`syncRepo:${web}:reconcile:${window}`]);

    await recordRecipeRead(pg.db, web, { branch: "main", mainSha: "f".repeat(40) }, { kind: "none" }, at, null);
    const read = world(() => at);
    expect((await reconcile(read.deps, { at: at.toISOString() })).recipes).toEqual({ unread: 0, started: 0 });
    await pg.db.delete(schema.repoRecipes);
  });

  test("recipe reads rotate through the unread repos, so ones that keep failing cannot starve the rest", async () => {
    const extra = Array.from({ length: 7 }, (_, i) => RepoFullName.parse(`acme/r${i}`));
    for (const repo of extra) await seedRepo(pg.db, repo);
    const at = new Date("2026-12-07T12:00:00Z");
    const startedRepos = new Set<string>();
    for (let minute = 0; minute < 2; minute++) {
      const tick = world(() => new Date(at.getTime() + minute * 60_000));
      await reconcile(tick.deps, { at: at.toISOString() });
      for (const s of tick.starts.filter((s) => s.task === "syncRepo")) startedRepos.add(s.key.split(":")[1] ?? "");
    }
    expect(startedRepos.size, "two ticks of 5 reach all 8 unread repos").toBe(8);
    await pg.db.delete(schema.repos).where(sql`${schema.repos.fullName} like 'acme/r%'`);
  });

  test("each tick starts a warm build for a repo whose key has none once a base is ready, and retries deletes the sandbox host refused", async () => {
    const web = RepoFullName.parse("acme/web");
    const at = new Date("2026-12-07T12:03:00Z");
    const w = world(() => at);
    const warm = () => w.starts.filter((s) => s.task === "buildWarmSnapshot").map((s) => s.key);
    await recordRecipeRead(pg.db, web, { branch: "main", mainSha: "f".repeat(40) }, { kind: "ok", recipe: { setup: ["true"], checks: {} } }, at, "a".repeat(64));
    expect((await reconcile(w.deps, { at: at.toISOString() })).warm, "no base is ready, so no warm build can start").toEqual({ abandoned: 0, deleted: 0, repos: 1, started: 0 });

    await seedReadyBaseSnapshot(pg, w.target.provisionHash, w.target.groupId, "snp-reconcilebase");
    expect((await reconcile(w.deps, { at: at.toISOString() })).warm).toEqual({ abandoned: 0, deleted: 0, repos: 1, started: 1 });
    expect(warm()).toHaveLength(1);
    expect(warm()[0]).toStartWith(`buildWarmSnapshot:${web}:`);

    const recipeHash = (await loadWarmTarget(pg.db, web))?.recipeHash;
    if (!recipeHash) throw new Error("no recipe");
    const gone = WarmSnapshotBuildId.parse(`warm_${randomUUID()}`);
    const snapshotId = SnapshotId.parse("snp-retiredwarm");
    const row = { repo: web, warmKey: WarmKey.parse("0".repeat(64)), recipeHash, provisionHash: w.target.provisionHash, mainSha: "e".repeat(40), sandboxGroupId: w.target.groupId };
    await pg.db.insert(schema.warmSnapshots).values({ ...row, id: gone, status: "gone", snapshotId, finishedAt: at, retiredAt: at });
    expect((await reconcile(w.deps, { at: at.toISOString() })).warm).toMatchObject({ deleted: 1 });
    expect(w.api.deletedSnapshots).toEqual([snapshotId]);
    expect((await reconcile(w.deps, { at: at.toISOString() })).warm, "a confirmed delete is not repeated").toMatchObject({ deleted: 0 });
    await pg.db.delete(schema.warmSnapshots);
    await pg.db.delete(schema.repoRecipes);
  });

  test("the sources poll starts on every fifth minute, once per tick, and not in between", async () => {
    const w = world(() => new Date());
    const fifth = new Date(Math.floor(Date.now() / 300_000) * 300_000 + 300_000);
    const polls = () => w.starts.filter((s) => s.task === "pollSources").map((s) => s.key);
    expect((await reconcile(w.deps, { at: new Date(fifth.getTime() + 60_000).toISOString() })).poll).toBe("not_this_minute");
    expect(polls()).toEqual([]);

    expect((await reconcile(w.deps, { at: fifth.toISOString() })).poll).toMatchObject({ runId: expect.any(String) });
    await reconcile(w.deps, { at: fifth.toISOString() });
    expect(polls(), "a repeated tick starts under the same key, so the queue runs it once").toEqual([`pollSources:${fifth.getTime() / 300_000}`, `pollSources:${fifth.getTime() / 300_000}`]);
    await reconcile(w.deps, { at: new Date(fifth.getTime() + 300_000).toISOString() });
    expect(new Set(polls()).size).toBe(2);
  });

  test("retention starts at minute 2 of each hour, once per hour, never in a poll minute", async () => {
    const w = world(() => new Date());
    const hour = Math.floor(Date.now() / 3_600_000) * 3_600_000 + 3_600_000;
    const retentions = () => w.starts.filter((s) => s.task === "retention").map((s) => s.key);
    for (const minute of [0, 1, 3, 5]) expect((await reconcile(w.deps, { at: new Date(hour + minute * 60_000).toISOString() })).retention, `minute ${minute}`).toBe("not_this_minute");
    const second = new Date(hour + RECONCILE_CADENCE.retentionMinute * 60_000);
    expect((await reconcile(w.deps, { at: second.toISOString() })).poll, "its minute starts no poll, so the minute's starts stay in budget").toBe("not_this_minute");
    await reconcile(w.deps, { at: second.toISOString() });
    expect(retentions(), "a repeated tick in the hour starts under the same key").toEqual([`retention:${hour / 3_600_000}`, `retention:${hour / 3_600_000}`]);
  });

  test("slackSync starts only in a minute when Slack is connected and has something to change, keyed by the minute", async () => {
    const w = world(() => new Date());
    const at = minute(new Date());
    const syncs = () => w.starts.filter((s) => s.task === "slackSync").map((s) => s.key);
    const claimed = started(await claim());
    await pg.db
      .update(schema.jobs)
      .set({ stage: "waiting", question: { id: QuestionId.parse(`q:${claimed.turn}:1`), source: "agent", text: "Which file?", options: [], turn: claimed.turn, asked_at: at.toISOString() } })
      .where(eq(schema.jobs.id, claimed.job));
    expect((await reconcile(w.deps, { at: at.toISOString() })).slack, "not connected: nothing to do").toEqual({ ops: 0, runId: null });
    const keys = sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: "r".repeat(32) });
    const config = { teamId: "T1", teamName: "T", botUserId: "U1", oauthClientId: null, notify: { kind: "owner_dm" as const }, notifyFrom: new Date(0).toISOString() };
    await saveSourceConnection(pg.db, keys, "slack", { config, inbound: { signingSecret: "s", oauthClientSecret: null }, outbound: { botToken: "xoxb-x" }, state: "connected" }, actorOf("owner1"));
    try {
      expect((await reconcile(w.deps, { at: at.toISOString() })).slack, "the owner's DM with no linked owner: nothing can progress, so nothing starts").toEqual({ ops: 0, runId: null });
      await updateSourceConfig(pg.db, "slack", { notify: { kind: "channel", id: "C0FACTORY" } });
      expect((await reconcile(w.deps, { at: at.toISOString() })).slack).toMatchObject({ ops: expect.any(Number), runId: expect.any(String) });
      expect(syncs()).toEqual([`slackSync:${at.getTime() / 60_000}`]);
    } finally {
      await pg.db.delete(schema.sourceConnections);
      await pg.db.update(schema.jobs).set({ stage: "implementing", question: null }).where(eq(schema.jobs.id, claimed.job));
    }
  });

  test("the sweep runs every 10th minute, terminates old orphans and settled builders, and keeps young and live sandboxes", async () => {
    const live = await claim().then(started);
    const w = world(() => new Date());
    const group = SandboxGroupId.parse(FAKE_DEFAULT_GROUP);
    const make = async (name: string, ageMs: number) => {
      const sandbox = await w.sandboxes.create({ name, groupId: group, source: { kind: "base-image" }, networkPolicy: { type: "allow-all" } });
      const fake = w.api.sandboxes.get(sandbox.id)!;
      fake.createdAt = new Date(Date.now() - ageMs);
      return sandbox.id;
    };
    const old = SWEEP.unownedGraceMs + 60_000;
    const failedBuild = BaseSnapshotBuildId.parse(`base_${randomUUID()}`);
    await pg.db.insert(schema.baseSnapshots).values({ id: failedBuild, provisionHash: ProvisionHash.parse("c".repeat(64)), sandboxGroupId: group, status: "failed", error: "x", finishedAt: new Date() });
    const orphan = await make("fx-000000000000000000000000", old);
    const young = await make("fx-111111111111111111111111", 60_000);
    const owned = await make(sandboxNameOf(live.job, live.attempt), old);
    const settled = await make(failedBuild, old);
    const foreign = await make("someone-elses", old);

    const now = new Date();
    const tenth = new Date(Math.floor(now.getTime() / 600_000) * 600_000 + 600_000);
    expect((await reconcile(w.deps, { at: new Date(tenth.getTime() + 60_000).toISOString() })).sweep).toBe("not_this_minute");
    expect(w.api.sandboxes.get(orphan)?.status).toBe("running");

    expect((await reconcile(w.deps, { at: tenth.toISOString() })).sweep).toEqual({ listed: 5, group: { state: "counted", inGroup: 3, limit: 10 }, swept: { orphan: 1, build_settled: 1 } });
    const status = (id: string) => w.api.sandboxes.get(id)?.status;
    expect([orphan, settled].map(status)).toEqual(["terminated", "terminated"]);
    expect([young, owned, foreign].map(status)).toEqual(["running", "running", "running"]);
  });

  test("the sweep keeps a checks sandbox while its run may use it, and terminates it once its result is recorded or it outlived the run", async () => {
    const c = await claim().then(started);
    const w = world(() => new Date());
    const [live, done, unnamed, stale] = ["1", "2", "3", "4"].map((d) => d.repeat(40));
    const ref = (sha: string) => ({ job: c.job, attempt: c.attempt, sha });
    for (const sha of [live!, done!]) await recordChecksFact(pg.db, ref(sha), { kind: "started", runId: `trn-${sha.slice(0, 1)}` });
    await recordChecksFact(pg.db, ref(done!), { kind: "finished", evidence: { clean: true, checks: [], error: "x" } });
    const make = async (sha: string, ageMs: number) => {
      const sandbox = await w.sandboxes.create({ name: checksSandboxNameOf(c.job, c.attempt, sha), groupId: SandboxGroupId.parse(FAKE_DEFAULT_GROUP), source: { kind: "base-image" }, networkPolicy: { type: "allow-all" } });
      w.api.sandboxes.get(sandbox.id)!.createdAt = new Date(Date.now() - ageMs);
      return sandbox.id;
    };
    const old = SWEEP.unownedGraceMs + 60_000;
    const ids = { live: await make(live!, old), done: await make(done!, old), unnamed: await make(unnamed!, old), stale: await make(stale!, SWEEP.checksKeepMs + 60_000) };
    const tenth = new Date(Math.floor(Date.now() / 600_000) * 600_000 + 600_000);
    expect((await reconcile(w.deps, { at: tenth.toISOString() })).sweep).toEqual({ listed: 4, group: { state: "counted", inGroup: 2, limit: 10 }, swept: { checks_over: 2 } });
    const status = (id: string) => w.api.sandboxes.get(id)?.status;
    expect({ live: status(ids.live), done: status(ids.done), unnamed: status(ids.unnamed), stale: status(ids.stale) }).toEqual({ live: "running", done: "terminated", unnamed: "running", stale: "terminated" });
  });

  test("a stop that cancelled runTurn between create and sandbox.attached leaves no sandbox past the next sweep", async () => {
    const c = await claim().then(started);
    await record(c.turn, [{ kind: "sandbox_reserved", name: sandboxNameOf(c.job, c.attempt), recipeHash: null, baseBranch: "main" }, { kind: "turn_ended", outcome: "cancelled", lastSeq: 0, costUsd: null }]);
    expect((await pg.db.select({ stage: schema.jobs.stage }).from(schema.jobs).where(eq(schema.jobs.id, c.job)))[0]?.stage).toBe("failed");
    const w = world(() => new Date());
    const created = await w.sandboxes.create({ name: sandboxNameOf(c.job, c.attempt), groupId: SandboxGroupId.parse(FAKE_DEFAULT_GROUP), source: { kind: "base-image" }, networkPolicy: { type: "allow-all" } });
    w.api.sandboxes.get(created.id)!.createdAt = new Date(Date.now() - SWEEP.unownedGraceMs - 60_000);
    const tenth = new Date(Math.floor(Date.now() / 600_000) * 600_000 + 600_000);
    expect((await reconcile(w.deps, { at: tenth.toISOString() })).sweep).toEqual({ listed: 1, group: { state: "counted", inGroup: 0, limit: 10 }, swept: { unrecorded: 1 } });
    expect(w.api.sandboxes.get(created.id)?.status).toBe("terminated");
  });

  test("every tick records its steps, and a sweep records the live sandboxes in the factory's group against that group's limit", async () => {
    await pg.db.delete(schema.heartbeats);
    const w = world(() => new Date());
    const other = w.api.addGroup();
    w.api.groups.find((group) => group.id === FAKE_DEFAULT_GROUP)!.concurrencyLimit = 4;
    for (const [name, group] of [["fx-live-a", FAKE_DEFAULT_GROUP], ["someone-elses", FAKE_DEFAULT_GROUP], ["fx-other-group", other]] as const) {
      await w.sandboxes.create({ name, groupId: SandboxGroupId.parse(group), source: { kind: "base-image" }, networkPolicy: { type: "allow-all" } });
    }
    const tenth = new Date(Math.floor(Date.now() / 600_000) * 600_000 + 1_200_000);
    await reconcile(w.deps, { at: tenth.toISOString() });
    const off = new Date(tenth.getTime() + 60_000);
    await reconcile(w.deps, { at: off.toISOString() });

    const beats = await readHeartbeats(pg.db);
    expect(beats.sweep, "the sweep's reading stays until the next sweep").toEqual({ at: tenth, reading: { listed: 3, group: { state: "counted", inGroup: 2, limit: 4 }, swept: {} } });
    expect(beats.tick?.at).toEqual(off);
    expect(beats.tick?.steps.map((step) => `${step.name}:${step.state}`)).toEqual(["kicks:ran", "builds:ran", "recipes:ran", "warm:ran", "sweep:skipped", "prune:skipped", "poll:skipped", "retention:skipped", "slack:ran", "facts:ran"]);
  });

  test("a failing step is reported and the steps after it still run", async () => {
    const c = await claim().then(started);
    await record(c.turn, [...attached, { kind: "turn_ended", outcome: "cancelled", lastSeq: 0, costUsd: null }]);
    const w = world(() => new Date());
    w.api.failNext("list", Object.assign(new Error("Incus 500"), { statusCode: 500 }));
    await pg.db.execute(sql`insert into task_runs (id, task, args, state, finished_at) values ('trn-reconcile-expired', 'runTurn', '[]', 'succeeded', now() - interval '400 days')`);
    const hour = new Date(Math.floor(Date.now() / 3_600_000) * 3_600_000);
    const tick = await reconcile(w.deps, { at: hour.toISOString() });
    expect(tick.sweep).toEqual({ kind: "Error", error: "Incus 500" });
    expect(tick.prune).toEqual({ deleted: 1 });
    expect(tick.kicks).toMatchObject({ due: 1, kicked: 1 });
    expect((await reconcile(w.deps, { at: new Date(hour.getTime() + 60_000).toISOString() })).prune, "the prune runs hourly").toBe("not_this_minute");
  });

  test("a sweep reads the host's groups once, and a failed group lookup after the terminations still records the reading", async () => {
    await pg.db.delete(schema.heartbeats);
    const w = world(() => new Date());
    const orphan = await w.sandboxes.create({ name: "fx-222222222222222222222222", groupId: SandboxGroupId.parse(FAKE_DEFAULT_GROUP), source: { kind: "base-image" }, networkPolicy: { type: "allow-all" } });
    w.api.sandboxes.get(orphan.id)!.createdAt = new Date(Date.now() - SWEEP.unownedGraceMs - 60_000);
    w.api.failNext("listGroups", Object.assign(new Error("Incus 500"), { statusCode: 500 }));
    const tenth = new Date(Math.floor(Date.now() / 600_000) * 600_000 + 1_800_000);

    const tick = await reconcile(w.deps, { at: tenth.toISOString() });

    expect(tick.sweep).toEqual({ listed: 1, group: { state: "list_failed" }, swept: { orphan: 1 } });
    expect(w.api.sandboxes.get(orphan.id)?.status).toBe("terminated");
    expect((await readHeartbeats(pg.db)).sweep?.reading.group).toEqual({ state: "list_failed" });
    expect(w.api.calls.filter((call) => call === "listGroups")).toHaveLength(1);
  });

  test("a configured group the workspace does not have records as missing, not as a group with no limit", async () => {
    const w = world(() => new Date());
    const tenth = new Date(Math.floor(Date.now() / 600_000) * 600_000 + 2_400_000);
    const tick = await reconcile({ ...w.deps, unparsedGroupId: "sbg-gone" }, { at: tenth.toISOString() });
    expect(tick.sweep).toEqual({ listed: 0, group: { state: "not_listed" }, swept: {} });
  });

  test("a malformed FACTORY_SANDBOX_GROUP_ID records as an invalid group id while the rest of the tick runs", async () => {
    await pg.db.delete(schema.heartbeats);
    const w = world(() => new Date());
    const hour = new Date(Math.floor(Date.now() / 3_600_000) * 3_600_000 + 3_600_000);

    const tick = await reconcile({ ...w.deps, unparsedGroupId: "my-group" }, { at: hour.toISOString() });

    expect(tick.sweep).toEqual({ listed: 0, group: { state: "invalid_id" }, swept: {} });
    expect(tick.poll).toMatchObject({ runId: expect.any(String) });
    expect(w.api.calls).not.toContain("listGroups");
    const beats = await readHeartbeats(pg.db);
    expect(beats.sweep?.reading.group).toEqual({ state: "invalid_id" });
    expect(beats.tick?.steps.filter((step) => step.state !== "ran").map((step) => step.name), "every step ran but retention, which starts at minute 2").toEqual(["retention"]);
  });

  test("a step that fails again on its next run keeps the time of its first failure, and stores a short message", async () => {
    await pg.db.delete(schema.heartbeats);
    const w = world(() => new Date());
    const first = new Date(Math.floor(Date.now() / 600_000) * 600_000 + 3_000_000);
    const queryError = () => Object.assign(new Error("Failed query: select name from sandboxes\nparams: fx-secret"), { name: "DrizzleQueryError", statusCode: 500 });
    w.api.failNext("list", queryError());
    await reconcile(w.deps, { at: first.toISOString() });
    await reconcile(w.deps, { at: new Date(first.getTime() + 60_000).toISOString() });
    w.api.failNext("list", queryError());
    const second = new Date(first.getTime() + 600_000);
    await reconcile(w.deps, { at: second.toISOString() });

    const sweepStep = async () => (await readHeartbeats(pg.db)).tick?.steps.find((step) => step.name === "sweep");
    const failure = { kind: "DrizzleQueryError", message: "Failed query: select name from sandboxes", since: first.toISOString(), lastAt: second.toISOString() };
    expect(await sweepStep()).toEqual({ name: "sweep", state: "failed", failure });
    await reconcile(w.deps, { at: new Date(second.getTime() + 60_000).toISOString() });
    expect(await sweepStep(), "a skipped minute keeps the failure").toEqual({ name: "sweep", state: "skipped", failure });
  });
});
