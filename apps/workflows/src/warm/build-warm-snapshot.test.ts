import { type Recipe, RepoFullName, SandboxGroupId, SnapshotId, snapshotBuildState, type TaskStarter } from "@factory/core";
import {
  baseSnapshotStatuses,
  claimWarmSnapshotBuild,
  createDatabase,
  type Database,
  getWarmSnapshotBuild,
  loadWarmTarget,
  markWarmSnapshotReady,
  newestBaseSnapshotOverview,
  recordRecipeRead,
  recordWarmBuilderSandbox,
  schema,
  seedRepo,
  undeletedWarmSnapshots,
  warmKeyFor,
  warmSnapshotOverviews,
} from "@factory/db";
import { migrate } from "@factory/db/migrate";
import { baseProvision, provision, type SandboxApi, SandboxClient } from "@factory/sandbox";
import { describeDb, FAKE_DEFAULT_GROUP, FakeSandboxApi, freshDatabase, GitHttpRepo, LocalSandboxApi, type TestDatabase, untilWaitingOnLock } from "@factory/testing";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { seedReadyBaseSnapshot } from "../dev/seed-base-snapshot";
import { createFromReadySnapshot } from "../snapshot-sandbox";
import type { CloneCredential } from "../turn/deps";
import { buildWarmSnapshot, deleteWarmSnapshots, ensureWarmBuild, type WarmBuildDeps } from "./build-warm-snapshot";

const TIMINGS = { segmentMs: 30_000, reattachDelayMs: () => 10, batchLines: 4, batchMs: 20, setupMs: 60_000 };
const LEASE = { heartbeatMs: 60_000, pollMs: 5, staleMs: 60_000 };
const status = (statusCode: number) => Object.assign(new Error(`status ${statusCode}`), { statusCode });

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = `${dir}/${name}`;
    const stat = statSync(path, { throwIfNoEntry: false });
    if (!stat) return [];
    return stat.isDirectory() ? walk(path) : stat.isFile() ? [path] : [];
  });
}

describeDb("a warm snapshot built in a local sandbox from a real clone", () => {
  let database: TestDatabase;
  let pg: Database;
  let api: LocalSandboxApi;
  let origin: GitHttpRepo;
  const repo = RepoFullName.parse("acme/warm-real");
  const recipe: Recipe = { setup: ["echo cached > ../warm-cache", "git rev-parse HEAD > .built-at"], checks: {}, hosts: ["pypi.org"] };
  const images: { id: string; files: string[]; withToken: string[] }[] = [];

  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 4);
    api = new LocalSandboxApi();
    mkdirSync(`${api.root}/workspace`, { recursive: true });
    origin = new GitHttpRepo("warm", { "README.md": "hello\n", "bun.lock": "lock\n" });
    await seedReadyBaseSnapshot(pg, baseProvision().hash, SandboxGroupId.parse("sbg-local000000000000000"), "snp-local");
    await seedRepo(pg.db, repo);
    await recordRecipeRead(pg.db, repo, { branch: "main", mainSha: origin.head }, { kind: "ok", recipe }, new Date(), "f".repeat(64));
  });
  afterAll(async () => {
    api?.dispose();
    origin?.dispose();
    await pg?.end();
    await database?.drop();
  });

  test(
    "clones main with the token in a file, runs setup without secrets, keeps what setup left outside the checkout, and the image holds no token",
    async () => {
      const minted: string[] = [];
      const mint = async (): Promise<CloneCredential> => {
        minted.push(origin.token);
        const url = new URL(origin.cloneUrl);
        url.username = "";
        url.password = "";
        return { cloneUrl: url.toString(), token: origin.token, revoke: async () => {} };
      };
      const hybrid = Object.assign(Object.create(api) as LocalSandboxApi, {
        snapshots: {
          create: async (input: { sandboxId: string }) => {
            const files = walk(api.root);
            const image = { id: `snp-warmreal${images.length}`, files, withToken: files.filter((f) => readFileSync(f).includes(origin.token)) };
            images.push(image);
            return { id: image.id, sandboxGroupId: "sbg-local000000000000000", sourceSandboxId: input.sandboxId, status: "available", sizeBytes: 1 };
          },
          get: async () => Promise.reject(status(404)),
          delete: async () => {},
        },
      }) as unknown as SandboxApi;
      const sandboxes = new SandboxClient(hybrid, { pollMs: 10 });
      const created: Parameters<SandboxClient["create"]>[0][] = [];
      const create = sandboxes.create.bind(sandboxes);
      sandboxes.create = async (spec) => (created.push(spec), create(spec));
      const deps: WarmBuildDeps = {
        db: pg.db,
        sandboxes,
        groupId: SandboxGroupId.parse("sbg-local000000000000000"),
        provisionHash: baseProvision().hash,
        driver: { root: `${api.root}/factory` },
        workspace: { rootInSandbox: `${api.root}/workspace`, user: null },
        source: { mode: "clone", access: async () => ({ kind: "granted" }), mint },
        timings: TIMINGS,
        clock: () => new Date(),
        log: () => {},
        owner: "trn-real",
        lease: LEASE,
      };

      const result = await buildWarmSnapshot(deps, { repo, rebuild: false });

      expect(result).toMatchObject({ outcome: "built", snapshotId: "snp-warmreal0" });
      expect(minted).toHaveLength(1);
      expect(created).toHaveLength(1);
      expect(created[0]?.source).toEqual({ kind: "snapshot", snapshotId: SnapshotId.parse("snp-local") });
      expect(created[0]?.networkPolicy.type === "allow-list" && created[0].networkPolicy.hosts).toEqual(expect.arrayContaining(["github.com", "pypi.org"]));
      const [image] = images;
      expect(image?.withToken, "no file of the image holds the clone token").toEqual([]);
      expect(image?.files.some((f) => f.endsWith("/workspace/warm-cache")), "what setup left outside the checkout is kept").toBe(true);
      expect(image?.files.some((f) => f.includes("/workspace/warm/")), "the checkout is removed").toBe(false);
      expect(image?.files.some((f) => f.includes("/factory/setup/") || f.includes("/factory/git/")), "setup's files and the clone's private files are removed").toBe(false);
      expect(api.execs.some((command) => command.includes(origin.token)), "the token never reaches a command line").toBe(false);
      expect(await getWarmSnapshotBuild(pg.db, result.buildId as never)).toMatchObject({ status: "ready", mainSha: origin.head, recipeHash: (await loadWarmTarget(pg.db, repo))?.recipeHash });
    },
    60_000,
  );
});

describeDb("warm snapshot builds against Postgres and a fake sandbox host", () => {
  let database: TestDatabase;
  let pg: Database;
  const group = SandboxGroupId.parse(FAKE_DEFAULT_GROUP);
  const provisionHash = baseProvision().hash;
  const TOKEN = `ghs_${"w".repeat(36)}`;
  let api: FakeSandboxApi;
  let baseSnapshot: SnapshotId;
  let n = 0;
  let scanAnswer: { exitCode?: number; stdout?: string };

  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 8);
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });
  beforeEach(async () => {
    await pg.db.delete(schema.warmSnapshots);
    await pg.db.delete(schema.baseSnapshots);
    api = new FakeSandboxApi();
    scanAnswer = {};
    api.onExec = (command) => {
      if (command.includes("seq 1 300")) return { stdout: "0" };
      if (command.includes("warm-scan")) return scanAnswer;
      return {};
    };
    const builder = await api.create({ name: "base-builder" });
    baseSnapshot = SnapshotId.parse((await api.snapshots.create({ sandboxId: builder.id })).id);
    await seedReadyBaseSnapshot(pg, provisionHash, group, baseSnapshot);
  });

  async function repoWith(recipe: Recipe, warmFiles = "a".repeat(64)) {
    const repo = RepoFullName.parse(`acme/warm-${n++}`);
    await seedRepo(pg.db, repo);
    await recordRecipeRead(pg.db, repo, { branch: "main", mainSha: "c".repeat(40) }, { kind: "ok", recipe }, new Date(Date.now() + n * 1_000), warmFiles);
    return repo;
  }

  function deps(owner = `trn-${randomUUID()}`): WarmBuildDeps {
    return {
      db: pg.db,
      sandboxes: new SandboxClient(api, { pollMs: 0 }),
      groupId: group,
      provisionHash,
      driver: {},
      workspace: { rootInSandbox: "/workspace", user: "runner" },
      source: { mode: "clone", access: async () => ({ kind: "granted" }), mint: async () => ({ cloneUrl: "https://github.com/acme/warm.git", token: TOKEN, revoke: async () => {} }) },
      timings: TIMINGS,
      clock: () => new Date(),
      log: () => {},
      owner,
      lease: LEASE,
    };
  }

  const recipe: Recipe = { setup: ["bun install"], checks: {} };
  const warmRows = (repo: RepoFullName) => pg.db.select().from(schema.warmSnapshots).where(eq(schema.warmSnapshots.repo, repo));
  const creates = () => api.calls.filter((c) => c === "snapshots.create").length;

  test("concurrent builds of one key build it once, and a later call finds it ready without a sandbox", async () => {
    const repo = await repoWith(recipe);
    const before = creates();
    const results = await Promise.all([buildWarmSnapshot(deps(), { repo, rebuild: false }), buildWarmSnapshot(deps(), { repo, rebuild: false })]);
    expect(results.map((r) => r.outcome).sort()).toEqual(expect.arrayContaining(["built"]));
    expect(results.filter((r) => r.outcome === "built")).toHaveLength(1);
    expect(creates() - before).toBe(1);
    const sandboxesBefore = api.sandboxes.size;
    expect(await buildWarmSnapshot(deps(), { repo, rebuild: false })).toMatchObject({ outcome: "existing" });
    expect(api.sandboxes.size).toBe(sandboxesBefore);
    expect((await warmRows(repo)).map((r) => r.status)).toEqual(["ready"]);
  });

  test("the builder starts from the base, sets up without secrets, removes the checkout before the snapshot, and scans for the token from a file", async () => {
    const repo = await repoWith(recipe);
    await buildWarmSnapshot(deps(), { repo, rebuild: false });
    const builder = [...api.sandboxes.values()].find((s) => s.name?.startsWith("warm_"));
    expect(builder?.snapshotId).toBe(baseSnapshot);
    expect(builder?.status).toBe("terminated");
    const commands = builder?.commands ?? [];
    const removed = commands.findIndex((c) => c.startsWith("rm -rf '/workspace/warm'"));
    const scanned = commands.findIndex((c) => c.includes("warm-scan"));
    expect(removed).toBeGreaterThan(commands.findIndex((c) => c.includes("setsid bash")));
    expect(scanned).toBeGreaterThan(removed);
    expect(commands.some((c) => c.includes(TOKEN)), "the token is never in a command line").toBe(false);
    expect(new TextDecoder().decode(builder?.files.get("/opt/factory/warm-scan")), "the scan reads the token from a file").toBe(`${TOKEN}\n`);
    expect(builder?.files.has("/opt/factory/setup/warm.env"), "setup got no secrets file").toBe(false);
  });

  test("a token left in the builder after setup fails the build, and no snapshot is taken", async () => {
    const repo = await repoWith(recipe);
    scanAnswer = { exitCode: 3, stdout: "/home/runner/.npmrc\n" };
    const before = creates();
    await expect(buildWarmSnapshot(deps(), { repo, rebuild: false })).rejects.toThrow("clone token was still in the builder");
    expect(creates()).toBe(before);
    expect((await warmRows(repo))[0]).toMatchObject({ status: "failed", error: expect.stringContaining("/home/runner/.npmrc") });
  });

  test("a recipe that requires a secret fails the warm build before any sandbox, and job sandboxes start from the base", async () => {
    const repo = await repoWith({ ...recipe, env: [{ name: "NPM_TOKEN", purpose: "the registry", required: true }] });
    const sandboxesBefore = api.sandboxes.size;
    await expect(buildWarmSnapshot(deps(), { repo, rebuild: false })).rejects.toThrow("setup needs the required secrets NPM_TOKEN");
    expect(api.sandboxes.size, "no builder was created").toBe(sandboxesBefore);
    expect((await warmRows(repo))[0]).toMatchObject({ status: "failed", error: expect.stringContaining("none is ever in an image") });
    const target = await loadWarmTarget(pg.db, repo);
    const made = await createFromReadySnapshot({ ...deps(), log: () => {} }, { name: "fx-job", networkPolicy: { type: "allow-all" } }, { repo, recipeHash: target?.recipeHash as never });
    expect(made).toMatchObject({ kind: "created", from: "base", snapshotId: baseSnapshot });
  });

  test("a claim made while the holder commits its build to ready settles on the ready build instead of starting a second", async () => {
    const repo = await repoWith(recipe);
    const target = await loadWarmTarget(pg.db, repo);
    if (!target) throw new Error("no target");
    const plan = { repo, warmKey: warmKeyFor({ provisionHash, groupId: group, recipeHash: target.recipeHash, warmFiles: target.warmFiles }), groupId: group, recipeHash: target.recipeHash, provisionHash, mainSha: target.mainSha };
    const holder = await claimWarmSnapshotBuild(pg.db, plan, "trn-holder", { rebuild: false });
    if (holder.kind !== "claimed") throw new Error("expected a claim");
    let commit = () => {};
    const committing = new Promise<void>((resolve) => (commit = resolve));
    let markedReady = () => {};
    const marked = new Promise<void>((resolve) => (markedReady = resolve));
    const holderCommit = pg.db.transaction(async (tx) => {
      await markWarmSnapshotReady(tx, holder.lease, baseSnapshot);
      markedReady();
      await committing;
    });
    await marked;

    const claim = claimWarmSnapshotBuild(pg.db, plan, "trn-racer", { rebuild: false });
    await untilWaitingOnLock(database.url);
    commit();
    await holderCommit;

    expect(await claim).toEqual({ kind: "settled" });
    expect((await warmRows(repo)).map((r) => r.status)).toEqual(["ready"]);
  });

  test("a retried run adopts its own lease and terminates the builder its dead attempt left; a stale lease of another run is abandoned", async () => {
    const repo = await repoWith(recipe);
    const target = await loadWarmTarget(pg.db, repo);
    if (!target) throw new Error("no target");
    const plan = { repo, warmKey: warmKeyFor({ provisionHash, groupId: group, recipeHash: target.recipeHash, warmFiles: target.warmFiles }), groupId: group, recipeHash: target.recipeHash, provisionHash, mainSha: target.mainSha };
    const dead = await claimWarmSnapshotBuild(pg.db, plan, "trn-dead", { rebuild: false });
    if (dead.kind !== "claimed") throw new Error("expected a claim");
    const orphan = await api.create({ name: dead.lease.id, snapshotId: baseSnapshot });
    await recordWarmBuilderSandbox(pg.db, dead.lease, { id: orphan.id as never });

    expect(await buildWarmSnapshot(deps("trn-dead"), { repo, rebuild: false })).toMatchObject({ outcome: "built", buildId: dead.lease.id });
    expect(api.sandboxes.get(orphan.id)?.status).toBe("terminated");

    const other = await repoWith(recipe, "b".repeat(64));
    const otherTarget = await loadWarmTarget(pg.db, other);
    if (!otherTarget) throw new Error("no target");
    const stale = await claimWarmSnapshotBuild(pg.db, { ...plan, repo: other, warmKey: warmKeyFor({ provisionHash, groupId: group, recipeHash: otherTarget.recipeHash, warmFiles: "0".repeat(64) }) }, "trn-gone", { rebuild: false });
    if (stale.kind !== "claimed") throw new Error("expected a claim");
    await pg.db.update(schema.warmSnapshots).set({ heartbeatAt: sql`now() - interval '1 hour'` }).where(eq(schema.warmSnapshots.id, stale.lease.id));
    expect(await buildWarmSnapshot(deps(), { repo: other, rebuild: false })).toMatchObject({ outcome: "built" });
    expect(await getWarmSnapshotBuild(pg.db, stale.lease.id)).toMatchObject({ status: "failed", error: expect.stringContaining("abandoned stale") });
  });

  test("a build for a new key retires the older snapshot and deletes it on the host; a delete the host refuses is retried later", async () => {
    const repo = await repoWith(recipe, "1".repeat(64));
    const first = await buildWarmSnapshot(deps(), { repo, rebuild: false });
    if (first.outcome !== "built") throw new Error("expected a build");
    await recordRecipeRead(pg.db, repo, { branch: "main", mainSha: "d".repeat(40) }, { kind: "ok", recipe }, new Date(Date.now() + 3_600_000), "2".repeat(64));
    api.failNext("snapshots.delete", status(500));
    const second = await buildWarmSnapshot(deps(), { repo, rebuild: false });
    expect(second).toMatchObject({ outcome: "built", retired: 1, deleted: 0 });
    expect(await getWarmSnapshotBuild(pg.db, first.buildId as never)).toMatchObject({ status: "gone", deletedAt: null });

    const d = { db: pg.db, sandboxes: new SandboxClient(api, { pollMs: 0 }), log: () => {} };
    expect(await deleteWarmSnapshots(d, await undeletedWarmSnapshots(pg.db, 10))).toBe(1);
    expect(api.deletedSnapshots).toContain(first.snapshotId);
    expect(await getWarmSnapshotBuild(pg.db, first.buildId as never)).toMatchObject({ status: "gone", deletedAt: expect.any(Date) });
    expect(await undeletedWarmSnapshots(pg.db, 10)).toEqual([]);
  });

  test("a job sandbox starts from the warm snapshot, and from the base once the sandbox host no longer has it or the recipe differs", async () => {
    const repo = await repoWith(recipe);
    const built = await buildWarmSnapshot(deps(), { repo, rebuild: false });
    if (built.outcome !== "built") throw new Error("expected a build");
    const target = await loadWarmTarget(pg.db, repo);
    const warm = { repo, recipeHash: target?.recipeHash as never };
    const spec = { name: "fx-job", networkPolicy: { type: "allow-all" as const } };

    expect(await createFromReadySnapshot(deps(), spec, warm)).toMatchObject({ kind: "created", from: "warm", snapshotId: built.snapshotId });
    expect(await createFromReadySnapshot(deps(), spec, { ...warm, recipeHash: "9".repeat(64) as never }), "another recipe has no warm snapshot").toMatchObject({ from: "base" });
    expect(await createFromReadySnapshot(deps(), spec, null), "no pinned recipe starts from the base").toMatchObject({ from: "base" });

    api.deleteSnapshot(built.snapshotId);
    expect(await createFromReadySnapshot(deps(), spec, warm)).toMatchObject({ kind: "created", from: "base", snapshotId: baseSnapshot });
    expect(await getWarmSnapshotBuild(pg.db, built.buildId as never), "the gone snapshot's row is retired").toMatchObject({ status: "gone" });
  });

  async function seedGoneBase() {
    await pg.db.update(schema.baseSnapshots).set({ status: "gone", retiredAt: sql`now()` }).where(eq(schema.baseSnapshots.status, "ready"));
    const builder = await api.create({ name: "base-builder" });
    const gone = (await api.snapshots.create({ sandboxId: builder.id })).id;
    await seedReadyBaseSnapshot(pg, provisionHash, group, gone);
    api.deleteSnapshot(gone);
  }

  test("a base snapshot the sandbox host no longer has retires the base row, leaves no warm row, and never exhausts the warm key", async () => {
    const repo = await repoWith(recipe);
    const target = await loadWarmTarget(pg.db, repo);
    if (!target) throw new Error("no target");
    const tasks: TaskStarter = { start: async () => ({ runId: "trn-1" }), status: async () => "running", cancel: async () => "canceled" };
    const start = { db: pg.db, tasks, baseTarget: async () => ({ provisionHash, groupId: group }) };

    for (let i = 0; i < 3; i++) {
      await seedGoneBase();
      await expect(buildWarmSnapshot(deps(), { repo, rebuild: false })).rejects.toThrow("no ready base snapshot");
      expect(await warmRows(repo), "the build released its row instead of failing it").toEqual([]);
      expect(snapshotBuildState(await baseSnapshotStatuses(pg.db, provisionHash, group)), "reconcile starts a new base build").toEqual({ kind: "missing", failures: 0 });
      expect(await ensureWarmBuild(start, target, new Date()), "no warm build starts without a base").toBe("no_base");
    }

    const builder = await api.create({ name: "base-builder" });
    await seedReadyBaseSnapshot(pg, provisionHash, group, (await api.snapshots.create({ sandboxId: builder.id })).id);
    expect(await ensureWarmBuild(start, target, new Date()), "three gone bases are not three failures").toBe("started");
    expect(await buildWarmSnapshot(deps(), { repo, rebuild: false })).toMatchObject({ outcome: "built" });
  });

  test("gone warm snapshots of the pinned recipe never use up the base's tries", async () => {
    const repo = await repoWith(recipe);
    const target = await loadWarmTarget(pg.db, repo);
    if (!target) throw new Error("no target");
    const warmKey = warmKeyFor({ provisionHash, groupId: group, recipeHash: target.recipeHash, warmFiles: target.warmFiles });
    await pg.db.insert(schema.warmSnapshots).values(
      [1, 2, 3].map((i) => ({
        id: `warm_gone-${randomUUID()}` as never,
        repo,
        warmKey,
        recipeHash: target.recipeHash,
        provisionHash,
        mainSha: target.mainSha,
        sandboxGroupId: group,
        status: "ready" as const,
        snapshotId: SnapshotId.parse(`snp-gone${i}`),
        finishedAt: new Date(Date.now() - i * 1_000),
      })),
    );

    const made = await createFromReadySnapshot(deps(), { name: "fx-job", networkPolicy: { type: "allow-all" } }, { repo, recipeHash: target.recipeHash });

    expect(made).toMatchObject({ kind: "created", from: "base", snapshotId: baseSnapshot });
  });

  test("/repos shows a ready warm snapshot built on an older base as stale, not as the one jobs use", async () => {
    const repo = await repoWith(recipe);
    const built = await buildWarmSnapshot(deps(), { repo, rebuild: false });
    if (built.outcome !== "built") throw new Error("expected a build");
    const overviewOf = async () => (await warmSnapshotOverviews(pg.db, (await newestBaseSnapshotOverview(pg.db))?.newest ?? null)).find((o) => o.repo === repo);

    expect(await overviewOf()).toMatchObject({ ready: { id: built.buildId }, stale: null });

    const builder = await api.create({ name: "base-builder" });
    await seedReadyBaseSnapshot(pg, provision("echo newer base").hash, group, (await api.snapshots.create({ sandboxId: builder.id })).id);

    expect(await overviewOf(), "jobs on the new base never start from it").toMatchObject({ ready: null, stale: { id: built.buildId } });
    expect((await warmSnapshotOverviews(pg.db, null)).find((o) => o.repo === repo), "with no base row nothing is ready").toMatchObject({ ready: null, stale: { id: built.buildId } });
  });

  test("ensureWarmBuild starts one build for a key with none, none while it builds or is ready, and none after three failures", async () => {
    const repo = await repoWith(recipe);
    const keys: string[] = [];
    const tasks: TaskStarter = { start: async (_t, _a, key) => (keys.push(key), { runId: `trn-${keys.length}` }), status: async () => "running", cancel: async () => "canceled" };
    const start = { db: pg.db, tasks, baseTarget: async () => ({ provisionHash, groupId: group }) };
    const target = await loadWarmTarget(pg.db, repo);
    if (!target) throw new Error("no target");
    const at = new Date();
    expect(await ensureWarmBuild(start, target, at)).toBe("started");
    expect(await ensureWarmBuild(start, target, at)).toBe("started");
    expect(new Set(keys).size, "the same tick reuses the key").toBe(1);
    await buildWarmSnapshot(deps(), { repo, rebuild: false });
    expect(await ensureWarmBuild(start, target, at)).toBe("ready");

    const failing = await repoWith(recipe, "e".repeat(64));
    scanAnswer = { exitCode: 3, stdout: "/etc/x\n" };
    for (let i = 0; i < 3; i++) await buildWarmSnapshot(deps(), { repo: failing, rebuild: false }).catch(() => {});
    const failingTarget = await loadWarmTarget(pg.db, failing);
    if (!failingTarget) throw new Error("no target");
    expect(await ensureWarmBuild(start, failingTarget, at)).toBe("exhausted");
    scanAnswer = {};
    expect(await buildWarmSnapshot(deps(), { repo: failing, rebuild: true }), "Rebuild builds past the failures").toMatchObject({ outcome: "built" });
  });
});
