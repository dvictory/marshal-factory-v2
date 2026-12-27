import { actorOf, DEFAULT_REPO_POLICY, DEFAULT_SETTINGS, FACTORY_ACTOR, type JobId, onboardingJobId, ProvisionHash, RECIPE_PATH, RepoFullName, SandboxGroupId, settleMoveId, type TaskName, type TaskStarter } from "@factory/core";
import { createDatabase, type Database, jobStream, loadRepoRecipe, loadWarmTarget, newestOnboardingJob, newestOnboardingJobs, readStream, recipeHashOf, recordIntent, retainJob, schema, seedRepo, seedSettings, setRepoEnabled, setRepoPolicy, warmKeyFor } from "@factory/db";
import { migrate } from "@factory/db/migrate";
import { moveStageNow, retryFailedJob, seatMember } from "@factory/db/testing";
import { prReader } from "@factory/github";
import { describeDb, FakeGitHub, freshDatabase, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { seedReadyBaseSnapshot } from "../dev/seed-base-snapshot";
import { syncRepo, type SyncRepoDeps } from "./sync-repo";

const recipe = { setup: ["bun install"], checks: { test: "bun test" } };

describeDb("syncRepo", () => {
  let database: TestDatabase;
  let pg: Database;
  let github: FakeGitHub;
  let now: Date;
  let deps: SyncRepoDeps;
  let starts: { task: TaskName; args: unknown[]; key: string }[];
  let repo: RepoFullName;
  let repos = 0;
  const base = { provisionHash: ProvisionHash.parse("b".repeat(64)), groupId: SandboxGroupId.parse("sbg-syncrepo00000000000") };

  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 2);
    await seedReadyBaseSnapshot(pg, base.provisionHash, base.groupId, "snp-syncbase");
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });
  beforeEach(async () => {
    await pg.db.delete(schema.repoRecipes);
    await pg.db.delete(schema.recipes);
    repo = RepoFullName.parse(`acme/app-${++repos}`);
    github = new FakeGitHub();
    now = new Date("2026-12-07T12:00:00Z");
    starts = [];
    const tasks: TaskStarter = {
      async start(task, args, key) {
        starts.push({ task, args, key });
        return { runId: `trn-${starts.length}` };
      },
      status: async () => "running",
      cancel: async () => "canceled",
    };
    deps = { db: pg.db, prReader: async () => prReader({ appId: github.appId, privateKey: github.privateKey }, github.fetch), clock: () => now, tasks, baseTarget: async () => base };
  });

  const tick = () => (now = new Date(now.getTime() + 60_000));

  test("records main's recipe at the sha main pointed at, and a retry converges on the same row", async () => {
    const main = github.seedRepo(repo, { [RECIPE_PATH]: JSON.stringify(recipe) });
    await seedRepo(pg.db, repo);
    expect(await syncRepo(deps, { repo })).toEqual({ read: "ok", branch: "main", mainSha: main, recorded: true, warm: "started", onboarding: null });
    expect(await syncRepo(deps, { repo })).toEqual({ read: "ok", branch: "main", mainSha: main, recorded: true, warm: "started", onboarding: null });
    expect(new Set(starts.map((s) => s.key)).size, "a retry starts the same build key, which the queue answers with the first run").toBe(1);
    expect(await loadRepoRecipe(pg.db, repo)).toEqual({ repo, branch: "main", mainSha: main, readAt: now, error: null, recipe: { hash: recipeHashOf(recipe), recipe } });
    expect(await pg.db.select().from(schema.recipes)).toHaveLength(1);
    expect(github.writes(), "a read writes nothing to GitHub").toEqual([]);
  });

  test("reads the branch the owner set as the default, and starts its warm build at that branch's commit", async () => {
    const main = github.seedRepo(repo, { [RECIPE_PATH]: JSON.stringify(recipe) });
    await seedRepo(pg.db, repo);
    await syncRepo(deps, { repo });
    const other = { ...recipe, setup: ["make develop"] };
    const develop = github.pushAsHuman(repo, "develop", { [RECIPE_PATH]: JSON.stringify(other) });
    await setRepoPolicy(pg.db, { repo, next: { ...DEFAULT_REPO_POLICY, defaultBranch: "develop" }, by: actorOf("owner1"), requestId: randomUUID() });
    tick();
    expect(await syncRepo(deps, { repo })).toMatchObject({ read: "ok", branch: "develop", mainSha: develop, recorded: true, warm: "started" });
    expect(develop).not.toBe(main);
    expect(await loadRepoRecipe(pg.db, repo)).toEqual({ repo, branch: "develop", mainSha: develop, readAt: now, error: null, recipe: { hash: recipeHashOf(other), recipe: other } });
  });

  test("a broken edit on main keeps the last good recipe and shows why; removing the file clears it", async () => {
    github.seedRepo(repo, { [RECIPE_PATH]: JSON.stringify(recipe) });
    await seedRepo(pg.db, repo);
    await syncRepo(deps, { repo });

    tick();
    const broken = github.pushAsHuman(repo, "main", { [RECIPE_PATH]: "{ not json" });
    expect(await syncRepo(deps, { repo })).toMatchObject({ read: "invalid", mainSha: broken });
    expect(await loadRepoRecipe(pg.db, repo)).toMatchObject({ mainSha: broken, error: ".factory/setup.json is not valid JSON.", recipe: { hash: recipeHashOf(recipe) } });

    tick();
    const gone = github.seedRepo(repo, { "README.md": "no recipe" });
    expect(await syncRepo(deps, { repo })).toMatchObject({ read: "none", mainSha: gone });
    expect(await loadRepoRecipe(pg.db, repo)).toMatchObject({ mainSha: gone, error: null, recipe: null });
  });

  test("refuses a repo that is not registered, and a factory with no GitHub App, without writing", async () => {
    github.seedRepo(repo, { [RECIPE_PATH]: JSON.stringify(recipe) });
    await expect(syncRepo(deps, { repo })).rejects.toThrow(`${repo} is not registered`);
    await seedRepo(pg.db, repo);
    await expect(syncRepo({ ...deps, prReader: async () => null }, { repo })).rejects.toThrow("no GitHub App is set up");
    expect(await loadRepoRecipe(pg.db, repo)).toBeNull();
  });

  test("an App that lost the repo fails the read instead of recording no recipe", async () => {
    github.seedRepo(repo, { [RECIPE_PATH]: JSON.stringify(recipe) });
    await seedRepo(pg.db, repo);
    await syncRepo(deps, { repo });
    github.installations.delete(repo);
    tick();
    await expect(syncRepo(deps, { repo })).rejects.toThrow("returned 404");
    expect(await loadRepoRecipe(pg.db, repo)).toMatchObject({ recipe: { hash: recipeHashOf(recipe) } });
  });

  const warmKeyNow = async () => {
    const target = await loadWarmTarget(pg.db, repo);
    if (!target) throw new Error("no warm target");
    return warmKeyFor({ ...base, recipeHash: target.recipeHash, warmFiles: target.warmFiles });
  };
  const builds = () => starts.filter((s) => s.task === "buildWarmSnapshot");

  test("the warm key ignores a push of unrelated files and moves with a lockfile or a recipe change, each starting one build", async () => {
    github.seedRepo(repo, { [RECIPE_PATH]: JSON.stringify(recipe), "bun.lock": "lock 1\n", "src/a.ts": "a\n" });
    await seedRepo(pg.db, repo);
    await syncRepo(deps, { repo });
    const first = await warmKeyNow();
    expect(builds().map((s) => s.args)).toEqual([[{ repo }]]);
    expect(builds()[0]?.key).toContain(`buildWarmSnapshot:${repo}:${first.slice(0, 12)}:`);

    tick();
    github.pushAsHuman(repo, "main", { "src/a.ts": "a2\n", "README.md": "docs\n" });
    await syncRepo(deps, { repo });
    expect(await warmKeyNow(), "unrelated files leave the key alone").toBe(first);

    tick();
    github.pushAsHuman(repo, "main", { "bun.lock": "lock 2\n" });
    await syncRepo(deps, { repo });
    const relocked = await warmKeyNow();
    expect(relocked, "a lockfile change moves the key").not.toBe(first);

    tick();
    github.pushAsHuman(repo, "main", { [RECIPE_PATH]: JSON.stringify({ ...recipe, setup: ["bun install --frozen-lockfile"] }) });
    await syncRepo(deps, { repo });
    expect(await warmKeyNow(), "a recipe change moves the key").not.toBe(relocked);
    expect(new Set(builds().map((s) => s.key.split(":")[2])).size, "one build key per distinct warm key").toBe(3);
  });

  test("a repo whose tree GitHub lists only in part keys its warm snapshot by main's sha", async () => {
    const main = github.seedRepo(repo, { [RECIPE_PATH]: JSON.stringify(recipe), "bun.lock": "lock\n" });
    await seedRepo(pg.db, repo);
    github.treeListingLimit = 1;
    try {
      await syncRepo(deps, { repo });
    } finally {
      github.treeListingLimit = Number.POSITIVE_INFINITY;
    }
    expect(await loadWarmTarget(pg.db, repo)).toMatchObject({ warmFiles: `truncated:${main}` });
  });

  test("a repo with no recipe has no warm target and starts no build", async () => {
    github.seedRepo(repo, { "bun.lock": "lock\n" });
    await seedRepo(pg.db, repo);
    expect(await syncRepo(deps, { repo })).toMatchObject({ read: "none", warm: null });
    expect(await loadWarmTarget(pg.db, repo)).toBeNull();
    expect(builds()).toEqual([]);
  });

  const roomToRun = async () => {
    await seedSettings(pg.db, DEFAULT_SETTINGS);
    await pg.db.update(schema.settings).set({ maxRunning: 50 });
  };
  const onboardingJobs = () => pg.db.select({ id: schema.jobs.id, task: schema.jobs.task }).from(schema.jobs).where(eq(schema.jobs.repo, repo));
  const mergedAtOf = async (job: JobId) => {
    const newest = await newestOnboardingJob(pg.db, repo);
    if (newest?.id !== job || newest.stage !== "merged") throw new Error(`${job} did not merge`);
    return newest.stageAt;
  };
  const merge = (job: JobId) => pg.db.transaction((tx) => moveStageNow(tx, job, { stage: "merged", eventId: `merged:${job}` }));

  test("a read that finds no recipe files one onboarding job, and a second read converges on it", async () => {
    github.seedRepo(repo, { "bun.lock": "lock\n" });
    await seedRepo(pg.db, repo);
    const first = onboardingJobId(repo, 1);
    expect(await syncRepo(deps, { repo })).toMatchObject({ read: "none", onboarding: first });
    tick();
    expect(await syncRepo(deps, { repo }), "the job exists, so the read files nothing").toMatchObject({ read: "none", onboarding: null });
    const filed = await onboardingJobs();
    expect(filed.map((j) => j.id)).toEqual([first]);
    expect(filed[0]?.task?.split("\n")[0]).toBe(`Add the factory recipe to ${repo}`);
    expect(starts.filter((s) => s.task === "advanceJob" || s.task === "runTurn").length, "intake dispatched the job").toBeGreaterThan(0);
  });

  test("a recipe-less read that a newer read with the recipe overtakes before the claim files nothing", async () => {
    github.seedRepo(repo, { "README.md": "no recipe" });
    await seedRepo(pg.db, repo);
    const readAt = now;
    let transactions = 0;
    const overtaken = new Proxy(pg.db, {
      get(target, key, receiver) {
        if (key !== "transaction") return Reflect.get(target, key, receiver);
        return async (...args: Parameters<typeof pg.db.transaction>) => {
          if (++transactions === 2) {
            github.pushAsHuman(repo, "main", { [RECIPE_PATH]: JSON.stringify(recipe) });
            const later = new Date(readAt.getTime() + 60_000);
            expect(await syncRepo({ ...deps, clock: () => later }, { repo }), "the newer read finds no job to stop").toMatchObject({ read: "ok", recorded: true, onboarding: null });
          }
          return target.transaction(...args);
        };
      },
    });
    expect(await syncRepo({ ...deps, db: overtaken }, { repo })).toMatchObject({ read: "none", recorded: true, onboarding: null });
    expect(transactions, "the overtaking read ran between the recipe-less read's record and its claim").toBeGreaterThanOrEqual(2);
    expect(await onboardingJobs()).toEqual([]);
  });

  test("a valid or an invalid recipe on main files no onboarding job, and neither does a disabled repo", async () => {
    github.seedRepo(repo, { [RECIPE_PATH]: JSON.stringify(recipe) });
    await seedRepo(pg.db, repo);
    expect(await syncRepo(deps, { repo })).toMatchObject({ read: "ok", onboarding: null });
    tick();
    github.pushAsHuman(repo, "main", { [RECIPE_PATH]: "{ not json" });
    expect(await syncRepo(deps, { repo })).toMatchObject({ read: "invalid", onboarding: null });
    tick();
    github.seedRepo(repo, { "README.md": "no recipe" });
    await setRepoEnabled(pg.db, { repo, by: actorOf("owner1"), requestId: randomUUID() }, false);
    expect(await syncRepo(deps, { repo })).toMatchObject({ read: "none", onboarding: null });
    expect(await onboardingJobs()).toEqual([]);
  });

  test("a read while a person has taken the job over, after a Retry opened attempt 2, or after the job failed files nothing", async () => {
    github.seedRepo(repo, { "README.md": "no recipe" });
    await seedRepo(pg.db, repo);
    const job = onboardingJobId(repo, 1);
    await roomToRun();
    await syncRepo(deps, { repo });
    const alice = actorOf("alice");
    await seatMember(pg.db, alice);
    expect(await recordIntent(pg.db, { actor: alice, role: "member" }, job, { kind: "take_over", displaces: null, requestId: randomUUID() })).toMatchObject({ ok: true });
    const kicks = starts.length;

    tick();
    expect(await syncRepo(deps, { repo }), "taken over").toMatchObject({ read: "none", onboarding: null });
    await pg.db.transaction((tx) => moveStageNow(tx, job, { stage: "failed", eventId: settleMoveId("stop", job, 1) }));
    tick();
    expect(await syncRepo(deps, { repo }), "failed").toMatchObject({ read: "none", onboarding: null });
    await retryFailedJob(pg.db, job);
    tick();
    expect(await syncRepo(deps, { repo }), "attempt 2").toMatchObject({ read: "none", onboarding: null });
    expect(starts.length, "no read revived or kicked the job").toBe(kicks);
    expect((await onboardingJobs()).map((j) => j.id)).toEqual([job]);
  });

  test("a recipe pushed to main while the onboarding job is live stops it once, and a repeat read stops nothing more", async () => {
    github.seedRepo(repo, { "README.md": "no recipe" });
    await seedRepo(pg.db, repo);
    const job = onboardingJobId(repo, 1);
    await roomToRun();
    await syncRepo(deps, { repo });
    const stops = async () => (await readStream(pg.db, jobStream(job))).filter((e) => e.type === "control.requested").map((e) => e.payload);

    tick();
    github.pushAsHuman(repo, "main", { [RECIPE_PATH]: JSON.stringify(recipe) });
    expect(await syncRepo(deps, { repo })).toMatchObject({ read: "ok", onboarding: null });
    expect(await stops()).toEqual([expect.objectContaining({ kind: "stop", reason: "recipe_landed", by: FACTORY_ACTOR })]);
    tick();
    await syncRepo(deps, { repo });
    expect(await stops(), "the stop is keyed by the attempt").toHaveLength(1);
  });

  test("a read that resolved main before the recipe PR merged files nothing; one after a later deletion files generation 2", async () => {
    github.seedRepo(repo, { "README.md": "no recipe" });
    await seedRepo(pg.db, repo);
    await syncRepo(deps, { repo });
    await merge(onboardingJobId(repo, 1));
    const mergedAt = await mergedAtOf(onboardingJobId(repo, 1));

    now = new Date(mergedAt.getTime() - 1_000);
    await pg.db.delete(schema.repoRecipes).where(eq(schema.repoRecipes.repo, repo));
    expect(await syncRepo(deps, { repo }), "a stale read of the recipe-less main").toMatchObject({ read: "none", recorded: true, onboarding: null });

    now = new Date(mergedAt.getTime() + 60_000);
    expect(await syncRepo(deps, { repo })).toMatchObject({ read: "none", onboarding: onboardingJobId(repo, 2) });
    expect((await onboardingJobs()).map((j) => j.id).sort()).toEqual([onboardingJobId(repo, 1), onboardingJobId(repo, 2)].sort());
  });

  const DAY = 86_400_000;
  const prune = async (job: JobId) => {
    await pg.db.update(schema.jobWakes).set({ wakeAt: null }).where(eq(schema.jobWakes.job, job));
    const policy = { archiveAfterMs: 7 * DAY, pruneAfterMs: 90 * DAY };
    expect(await retainJob(pg.db, job, new Date(Date.now() + 8 * DAY), policy)).toBe("archived");
    expect(await retainJob(pg.db, job, new Date(Date.now() + 99 * DAY), policy)).toBe("pruned");
  };

  test("a pruned failed onboarding job still reads as failed, and a later read files no duplicate", async () => {
    github.seedRepo(repo, { "README.md": "no recipe" });
    await seedRepo(pg.db, repo);
    const job = onboardingJobId(repo, 1);
    await syncRepo(deps, { repo });
    await pg.db.transaction((tx) => moveStageNow(tx, job, { stage: "failed", eventId: settleMoveId("stop", job, 1) }));
    await prune(job);
    expect(await onboardingJobs(), "retention removed the job row").toEqual([]);

    tick();
    expect(await syncRepo(deps, { repo })).toMatchObject({ read: "none", onboarding: null });
    expect(await onboardingJobs()).toEqual([]);
    expect((await newestOnboardingJobs(pg.db)).get(repo)).toMatchObject({ id: job, stage: "failed", pruned: true });
  });

  test("a read after a merged generation was pruned and the recipe deleted files the next generation", async () => {
    github.seedRepo(repo, { "README.md": "no recipe" });
    await seedRepo(pg.db, repo);
    await syncRepo(deps, { repo });
    await merge(onboardingJobId(repo, 1));
    const mergedAt = await mergedAtOf(onboardingJobId(repo, 1));
    await prune(onboardingJobId(repo, 1));

    now = new Date(mergedAt.getTime() + 60_000);
    expect(await syncRepo(deps, { repo })).toMatchObject({ read: "none", onboarding: onboardingJobId(repo, 2) });
    expect((await onboardingJobs()).map((j) => j.id)).toEqual([onboardingJobId(repo, 2)]);
  });

  test.each([false, true])("a job stopped because the recipe landed settles like a merge: after the recipe is deleted, a read files the next generation (pruned: %p)", async (pruned) => {
    github.seedRepo(repo, { "README.md": "no recipe" });
    await seedRepo(pg.db, repo);
    const job = onboardingJobId(repo, 1);
    await roomToRun();
    await syncRepo(deps, { repo });
    tick();
    github.pushAsHuman(repo, "main", { [RECIPE_PATH]: JSON.stringify(recipe) });
    await syncRepo(deps, { repo });
    await pg.db.transaction((tx) => moveStageNow(tx, job, { stage: "failed", eventId: settleMoveId("stop", job, 1) }));
    if (pruned) await prune(job);
    expect((await newestOnboardingJobs(pg.db)).get(repo)).toMatchObject({ id: job, stage: "failed", stopReason: "recipe_landed", pruned });

    now = new Date(Date.now() + 100 * DAY);
    github.seedRepo(repo, { "README.md": "the recipe was deleted" });
    expect(await syncRepo(deps, { repo })).toMatchObject({ read: "none", onboarding: onboardingJobId(repo, 2) });
  });

  test("after the recipe PR merges, the push's read finds the recipe, starts the warm build and files no job", async () => {
    github.seedRepo(repo, { "bun.lock": "lock\n" });
    await seedRepo(pg.db, repo);
    await syncRepo(deps, { repo });
    await merge(onboardingJobId(repo, 1));
    now = new Date((await mergedAtOf(onboardingJobId(repo, 1))).getTime() + 60_000);
    const main = github.pushAsHuman(repo, "main", { [RECIPE_PATH]: JSON.stringify(recipe) });
    expect(await syncRepo(deps, { repo })).toEqual({ read: "ok", branch: "main", mainSha: main, recorded: true, warm: "started", onboarding: null });
    expect(builds().map((s) => s.args)).toEqual([[{ repo }]]);
    expect((await onboardingJobs()).map((j) => j.id)).toEqual([onboardingJobId(repo, 1)]);
  });
});
