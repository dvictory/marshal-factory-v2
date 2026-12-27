import { actorOf, DEFAULT_REPO_POLICY, RepoFullName, type RepoPolicy } from "@factory/core";
import { describeDb, freshDatabase, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { listActivity } from "./activity";
import { migrate } from "./migrate";
import { createDatabase, type Database } from "./pool";
import { saveRepoSecret } from "./repo-secrets";
import { sealingKeysFrom } from "./sealed";
import { addRepo, disableRepos, isEnabledRepo, listRepoPolicies, listRepos, seedRepo, setRepoEnabled, setRepoPolicy } from "./repos";
import { events, repoSecrets, repos } from "./schema";
import { repoStream } from "./streams";

const CLI = fileURLToPath(new URL("./cli.ts", import.meta.url));
const run = promisify(execFile);

describeDb("the repo registry on Postgres", () => {
  let database: TestDatabase;
  let pg: Database;
  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 2);
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  test("seedRepo registers a repo enabled at auto, and a second seed leaves a changed row as it is", async () => {
    const repo = RepoFullName.parse("acme/seeded");
    await seedRepo(pg.db, repo);
    expect(await listRepos(pg.db)).toEqual([{ fullName: repo, enabled: true, policy: { ...DEFAULT_REPO_POLICY, autonomy: "auto" } }]);
    await pg.db.update(repos).set({ enabled: false, autonomy: "off" });
    await seedRepo(pg.db, repo);
    expect(await listRepos(pg.db)).toEqual([{ fullName: repo, enabled: false, policy: { ...DEFAULT_REPO_POLICY, autonomy: "off" } }]);
    await pg.db.delete(repos);
  });

  test("isEnabledRepo is true only for a registered repo that is enabled", async () => {
    await pg.db.insert(repos).values([
      { fullName: RepoFullName.parse("acme/on") },
      { fullName: RepoFullName.parse("acme/off"), enabled: false },
    ]);
    expect(await isEnabledRepo(pg.db, RepoFullName.parse("acme/on"))).toBe(true);
    expect(await isEnabledRepo(pg.db, RepoFullName.parse("acme/off"))).toBe(false);
    expect(await isEnabledRepo(pg.db, RepoFullName.parse("acme/unknown"))).toBe(false);
    await pg.db.delete(repos);
  });

  const OWNER = actorOf("owner1");
  const as = (repo: RepoFullName, requestId = randomUUID()) => ({ repo, by: OWNER, requestId });
  const typesOn = async (repo: RepoFullName) => (await pg.db.select({ type: events.type }).from(events).where(eq(events.stream, repoStream(repo))).orderBy(events.seq)).map((row) => row.type);

  test("addRepo registers a repo enabled with one repo.added, and adding it again enables it, keeps its autonomy and writes only the change", async () => {
    const repo = RepoFullName.parse("acme/added");
    const request = as(repo);
    expect(await addRepo(pg.db, request)).toBe("added");
    expect(await addRepo(pg.db, request), "the same request again").toBe("repeated");
    expect(await addRepo(pg.db, as(repo)), "an enabled repo added again").toBe("unchanged");
    expect(await listRepos(pg.db)).toEqual([{ fullName: repo, enabled: true, policy: { ...DEFAULT_REPO_POLICY, autonomy: "auto" } }]);
    expect(await pg.db.select({ key: events.idempotencyKey, payload: events.payload }).from(events).where(eq(events.stream, repoStream(repo)))).toEqual([
      { key: `repo.added:${repo}:${request.requestId}`, payload: { by: OWNER, request_id: request.requestId } },
    ]);
    expect((await listActivity(pg.db, { limit: 1 })).entries[0]).toMatchObject({ subject: { kind: "repo", repo }, actor: OWNER, action: "added_repo" });
    await pg.db.update(repos).set({ enabled: false, autonomy: "trial" });
    expect(await addRepo(pg.db, as(repo))).toBe("enabled");
    expect(await listRepos(pg.db)).toEqual([{ fullName: repo, enabled: true, policy: { ...DEFAULT_REPO_POLICY, autonomy: "trial" } }]);
    expect(await typesOn(repo)).toEqual(["repo.added", "repo.enabled_changed"]);
    await pg.db.delete(repos);
  });

  test("setRepoEnabled flips a registered repo with one repo.enabled_changed each way, in the activity log under the repo, and writes nothing for a no-op, a repeat or an unknown repo", async () => {
    const repo = RepoFullName.parse("acme/flip");
    await seedRepo(pg.db, repo);
    const disable = as(repo);
    expect(await setRepoEnabled(pg.db, disable, false)).toBe("changed");
    expect(await isEnabledRepo(pg.db, repo)).toBe(false);
    expect((await listActivity(pg.db, { limit: 1 })).entries[0]).toMatchObject({ subject: { kind: "repo", repo }, actor: OWNER, action: "disabled_repo" });
    expect(await setRepoEnabled(pg.db, as(repo), false)).toBe("unchanged");
    expect(await setRepoEnabled(pg.db, disable, true), "the disable's request id again").toBe("repeated");
    expect(await isEnabledRepo(pg.db, repo)).toBe(false);
    expect(await setRepoEnabled(pg.db, as(repo), true)).toBe("changed");
    expect(await isEnabledRepo(pg.db, repo)).toBe(true);
    expect((await listActivity(pg.db, { limit: 1 })).entries[0]).toMatchObject({ subject: { kind: "repo", repo }, actor: OWNER, action: "enabled_repo" });
    expect(await setRepoEnabled(pg.db, as(repo), true)).toBe("unchanged");
    expect(await setRepoEnabled(pg.db, as(RepoFullName.parse("acme/unknown")), true)).toBe("not_registered");
    expect(await listRepos(pg.db), "an unknown repo is not registered by enabling it").toEqual([{ fullName: repo, enabled: true, policy: { ...DEFAULT_REPO_POLICY, autonomy: "auto" } }]);
    expect(await pg.db.select({ payload: events.payload }).from(events).where(eq(events.stream, repoStream(repo))).orderBy(events.seq)).toEqual([
      { payload: { by: OWNER, request_id: disable.requestId, enabled: false } },
      { payload: { by: OWNER, request_id: expect.any(String), enabled: true } },
    ]);
    expect(await typesOn(RepoFullName.parse("acme/unknown"))).toEqual([]);
    await pg.db.delete(repos);
  });

  test("disableRepos disables only registered, enabled repos, and a second call converges", async () => {
    const [on, off, other] = ["acme/on", "acme/off", "acme/other"].map((name) => RepoFullName.parse(name)) as [RepoFullName, RepoFullName, RepoFullName];
    await pg.db.insert(repos).values([{ fullName: on }, { fullName: off, enabled: false }, { fullName: other }]);
    const lost = [RepoFullName.parse("Acme/On"), off, RepoFullName.parse("acme/unregistered")];
    expect(await disableRepos(pg.db, lost)).toEqual([on]);
    expect(await disableRepos(pg.db, lost)).toEqual([]);
    expect(await disableRepos(pg.db, [])).toEqual([]);
    expect(await typesOn(on), "a delivery is no person, so it leaves no activity").toEqual([]);
    expect((await listRepos(pg.db)).map((r) => [r.fullName, r.enabled])).toEqual([
      [off, false],
      [on, false],
      [other, true],
    ]);
    await pg.db.delete(repos);
  });

  test("db:migrate registers FACTORY_DEMO_REPO, and a second deploy registers it once", async () => {
    const env = { ...process.env, DATABASE_URL: database.url, FACTORY_DEMO_REPO: "acme/deployed" };
    await run("bun", [CLI, "migrate"], { env });
    await run("bun", [CLI, "migrate"], { env });
    expect(await listRepos(pg.db)).toEqual([{ fullName: RepoFullName.parse("acme/deployed"), enabled: true, policy: { ...DEFAULT_REPO_POLICY, autonomy: "auto" } }]);

    const { FACTORY_DEMO_REPO: _, ...unset } = env;
    expect((await run("bun", [CLI, "migrate"], { env: unset })).stdout).toBe("migrations applied\n");
    await pg.db.delete(repos);
  });

  const facts = (repo: RepoFullName) => pg.db.select({ payload: events.payload, key: events.idempotencyKey, version: events.streamVersion }).from(events).where(eq(events.stream, repoStream(repo))).orderBy(events.seq);

  test("setRepoPolicy writes the row and one repo.policy_changed naming only what changed, in the activity log under the repo", async () => {
    const repo = RepoFullName.parse("acme/policy");
    await seedRepo(pg.db, repo);
    const next: RepoPolicy = { autonomy: "trial", maxRunning: 2, defaultHarness: "codex", defaultModel: "gpt-6.2-sol", requireBugbot: true, defaultBranch: "main" };
    const requestId = randomUUID();
    expect(await setRepoPolicy(pg.db, { repo, next, by: OWNER, requestId })).toEqual({ kind: "changed", policy: next, revision: 1 });
    expect(await listRepos(pg.db)).toEqual([{ fullName: repo, enabled: true, policy: next }]);
    expect(await facts(repo)).toEqual([
      {
        key: `repo.policy_changed:${repo}:${requestId}`,
        version: 1,
        payload: { by: OWNER, request_id: requestId, changes: { autonomy: { from: "auto", to: "trial" }, max_running: { from: null, to: 2 }, default_harness: { from: null, to: "codex" }, default_model: { from: null, to: "gpt-6.2-sol" }, require_bugbot: { from: false, to: true } } },
      },
    ]);
    const [entry] = (await listActivity(pg.db, { limit: 1 })).entries;
    expect(entry).toMatchObject({ subject: { kind: "repo", repo }, action: "changed_repo_policy", actor: OWNER, detail: "Autonomy: Auto → Trial; Max running jobs: No repo cap → 2; Default harness: Workspace default → Codex; Default model: Harness default → GPT-6.2 Sol; Require Bugbot review: Off → On" });
    await pg.db.delete(repos);
  });

  test("setRepoPolicy writes nothing for a repeated request, a policy that matches the row, an unregistered repo or a model the harness lacks", async () => {
    const repo = RepoFullName.parse("acme/repeat");
    await seedRepo(pg.db, repo);
    const requestId = randomUUID();
    const set = async (next: RepoPolicy, id = randomUUID()) => (await setRepoPolicy(pg.db, { repo, next, by: OWNER, requestId: id })).kind;
    expect(await set({ ...DEFAULT_REPO_POLICY, maxRunning: 1 }, requestId)).toBe("changed");
    expect(await set({ ...DEFAULT_REPO_POLICY, maxRunning: 3 })).toBe("changed");
    expect(await set({ ...DEFAULT_REPO_POLICY, maxRunning: 1 }, requestId), "the same request id again").toBe("repeated");
    expect(await set({ ...DEFAULT_REPO_POLICY, maxRunning: 3 })).toBe("unchanged");
    expect(await setRepoPolicy(pg.db, { repo: RepoFullName.parse("acme/unknown"), next: DEFAULT_REPO_POLICY, by: OWNER, requestId: randomUUID() })).toEqual({ kind: "not_registered" });
    await expect(set({ ...DEFAULT_REPO_POLICY, defaultHarness: "claude", defaultModel: "gpt-6.2-sol" })).rejects.toThrow();
    expect((await listRepos(pg.db))[0]?.policy.maxRunning).toBe(3);
    expect((await facts(repo)).map((f) => f.version)).toEqual([1, 2]);
    await pg.db.delete(repos);
  });

  test("a policy save from a page that missed another policy change is stale and writes nothing; other repo facts leave it current", async () => {
    const repo = RepoFullName.parse("acme/stale");
    await seedRepo(pg.db, repo);
    const revision = async () => (await listRepoPolicies(pg.db)).find((row) => row.fullName === repo)?.revision;
    const loaded = await revision();
    expect(loaded).toBe(0);
    const set = async (next: RepoPolicy, basedOn: number | undefined) => (await setRepoPolicy(pg.db, { repo, next, by: OWNER, requestId: randomUUID(), ...(basedOn === undefined ? {} : { basedOn }) })).kind;
    expect(await set({ ...DEFAULT_REPO_POLICY, autonomy: "off" }, loaded), "tab A turns auto-merge off").toBe("changed");
    expect(await set({ ...DEFAULT_REPO_POLICY, autonomy: "auto", maxRunning: 9 }, loaded), "tab B still shows Auto").toBe("stale");
    expect((await listRepos(pg.db)).find((row) => row.fullName === repo)?.policy).toEqual({ ...DEFAULT_REPO_POLICY, autonomy: "off" });
    const after = await revision();
    expect(after).toBe(1);
    await saveRepoSecret(pg.db, sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: "a".repeat(32) }), { repo, name: "API_TOKEN", value: "x", by: OWNER, requestId: randomUUID() });
    expect(await revision(), "a saved secret is no policy change").toBe(after);
    expect(await set({ ...DEFAULT_REPO_POLICY, autonomy: "off", maxRunning: 9 }, after), "after a reload the save applies").toBe("changed");
    const own = await setRepoPolicy(pg.db, { repo, next: { ...DEFAULT_REPO_POLICY, autonomy: "off", maxRunning: 3 }, by: OWNER, requestId: randomUUID(), basedOn: (await revision()) as number });
    expect(own, "a save returns the revision it wrote, read under the lock").toEqual({ kind: "changed", policy: { ...DEFAULT_REPO_POLICY, autonomy: "off", maxRunning: 3 }, revision: (await revision()) as number });
    expect(await set({ ...DEFAULT_REPO_POLICY, autonomy: "off", maxRunning: 4 }, own.kind === "changed" ? own.revision : -1), "a save based on that revision is not stale").toBe("changed");
    expect(await set({ ...DEFAULT_REPO_POLICY, autonomy: "off", maxRunning: 5 }, undefined), "without a revision it applies over whatever is current").toBe("changed");
    expect((await facts(repo)).length).toBe(6);
    await pg.db.delete(repoSecrets);
    await pg.db.delete(repos);
  });
});
