import { actorOf, type Recipe, RepoFullName, SandboxGroupId, type TaskAttempt } from "@factory/core";
import { attemptStream, checksSandboxNameOf, claimJob, createDatabase, type Database, insertEvents, readStream, recipeHashOf, recordRecipeRead, saveRepoSecret, schema, sealingKeysFrom, seedRepo, setRepoSecretChecks, unsealRepoSecrets } from "@factory/db";
import { migrate } from "@factory/db/migrate";
import { sandboxReserved } from "@factory/events";
import { baseProvision, type SandboxApi, SandboxClient } from "@factory/sandbox";
import { describeDb, freshDatabase, GitHttpRepo, LocalSandboxApi, NO_LIMIT, started, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { eq, sql } from "drizzle-orm";
import { seedReadyBaseSnapshot } from "../dev/seed-base-snapshot";
import type { CloneCredential, WorkspaceSource } from "../turn/deps";
import { ALIVE } from "../turn/ensure-sandbox";
import { setupFiles } from "../turn/setup-workspace";
import { type ChecksCrashPoint, type ChecksDeps, runChecks } from "./run-checks";

const GROUP = SandboxGroupId.parse("sbg-local000000000000000");
const KEYS = sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: "k".repeat(32) });
const TIMEOUT = 60_000;
// Shorter than the 40 characters logExcerpt redacts by shape, so only the value redaction can hide it.
const TOKEN_SECRET = `s3cr3t-${randomUUID().slice(0, 8)}`;

const RECIPES = {
  mixed: {
    setup: ["echo ran >> .setup-ran"],
    checks: { test: "test -f README.md && test -f .setup-ran", lint: 'echo "lint saw $API_TOKEN"; exit 1' },
    env: [{ name: "API_TOKEN", purpose: "the test API", required: true }],
  },
  // Setup and the check print the names of the secrets they were given, never a value, and the check needs API_TOKEN.
  env: {
    setup: ['env | cut -d= -f1 | grep -E "^(API_TOKEN|OTHER_TOKEN)$" > .setup-names || true'],
    checks: { test: 'echo "setup had: $(tr "\\n" " " < .setup-names)"; echo "check has: $(env | cut -d= -f1 | grep -E "^(API_TOKEN|OTHER_TOKEN)$" | tr "\\n" " ")"; test -n "${API_TOKEN:-}"' },
    env: [
      { name: "API_TOKEN", purpose: "the test API", required: true },
      { name: "OTHER_TOKEN", purpose: "a deploy key", required: false },
    ],
  },
  // Leaves the token in the checkout, which the scan after setup must catch.
  leaky: { setup: ['echo "$API_TOKEN" > .leaked-token'], checks: { test: "true" }, env: [{ name: "API_TOKEN", purpose: "the test API", required: true }] },
  unused: { setup: ["true"], checks: { test: "true" }, env: [{ name: "API_TOKEN", purpose: "the test API", required: true }] },
  broken: { setup: ['echo "npm ERR! the registry said no"; exit 1'], checks: { test: "echo never ran > .test-ran" } },
  dirty: { setup: ["echo ran >> .setup-ran"], checks: { test: "echo edited >> README.md" } },
} satisfies Record<string, Recipe>;

const LEAKED_SECRET = `leak-${randomUUID().slice(0, 12)}`;
// Committed in the repo: values of secrets this sandbox is never given, one withheld from checks and one the recipe leaves out.
const IN_REPO = { withheld: `inrepo-${randomUUID().slice(0, 12)}`, unlisted: `inrepo-${randomUUID().slice(0, 12)}` } as const;

const run = (runId: string, last = false): TaskAttempt => ({ runId, last });

class Crash extends Error {
  override readonly name = "Crash";
}

describeDb("runChecks against Postgres, a local sandbox and a git server", () => {
  let database: TestDatabase;
  let pg: Database;
  let api: LocalSandboxApi;
  let origin: GitHttpRepo;
  const minted: string[] = [];
  const revoked: string[] = [];

  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 4);
    api = new LocalSandboxApi();
    mkdirSync(`${api.root}/workspace`, { recursive: true });
    origin = new GitHttpRepo("checked", { "README.md": "hello\n", "fixtures.txt": `${IN_REPO.withheld}\n${IN_REPO.unlisted}\n` });
    await seedReadyBaseSnapshot(pg, baseProvision().hash, GROUP, "snp-local");
    for (const [name, recipe] of Object.entries(RECIPES)) {
      const repo = RepoFullName.parse(`acme/checks-${name}`);
      await seedRepo(pg.db, repo);
      await recordRecipeRead(pg.db, repo, { branch: "main", mainSha: "f".repeat(40) }, { kind: "ok", recipe }, new Date(), null);
    }
    await seedRepo(pg.db, RepoFullName.parse("acme/checks-none"));
    await saveRepoSecret(pg.db, KEYS, { repo: RepoFullName.parse("acme/checks-mixed"), name: "API_TOKEN", value: TOKEN_SECRET, by: actorOf("owner1"), requestId: randomUUID() });
    await setRepoSecretChecks(pg.db, { repo: RepoFullName.parse("acme/checks-mixed"), name: "API_TOKEN", by: actorOf("owner1"), requestId: randomUUID() }, true);
    await saveRepoSecret(pg.db, KEYS, { repo: RepoFullName.parse("acme/checks-leaky"), name: "API_TOKEN", value: LEAKED_SECRET, by: actorOf("owner1"), requestId: randomUUID() });
    await setRepoSecretChecks(pg.db, { repo: RepoFullName.parse("acme/checks-leaky"), name: "API_TOKEN", by: actorOf("owner1"), requestId: randomUUID() }, true);
    await saveRepoSecret(pg.db, KEYS, { repo: RepoFullName.parse("acme/checks-unused"), name: "API_TOKEN", value: IN_REPO.withheld, by: actorOf("owner1"), requestId: randomUUID() });
    await saveRepoSecret(pg.db, KEYS, { repo: RepoFullName.parse("acme/checks-unused"), name: "UNLISTED_TOKEN", value: IN_REPO.unlisted, by: actorOf("owner1"), requestId: randomUUID() });
    for (const name of ["API_TOKEN", "OTHER_TOKEN"]) await saveRepoSecret(pg.db, KEYS, { repo: RepoFullName.parse("acme/checks-env"), name, value: `${name}-${randomUUID()}`, by: actorOf("owner1"), requestId: randomUUID() });
  });
  afterAll(async () => {
    api?.dispose();
    origin?.dispose();
    await pg?.end();
    await database?.drop();
  });

  const mint = async (): Promise<CloneCredential> => {
    minted.push(origin.token);
    const url = new URL(origin.cloneUrl);
    url.username = "";
    url.password = "";
    return { cloneUrl: url.toString(), token: origin.token, revoke: async () => void revoked.push(origin.token) };
  };

  function deps(crash: (point: ChecksCrashPoint) => void = () => {}, over: Partial<ChecksDeps> = {}) {
    const sandboxes = new SandboxClient(api as unknown as SandboxApi, { pollMs: 10 });
    const created: string[] = [];
    const create = sandboxes.create.bind(sandboxes);
    sandboxes.create = async (spec) => (created.push(spec.name ?? ""), create(spec));
    const d: ChecksDeps = {
      db: pg.db,
      sandboxes,
      groupId: GROUP,
      provisionHash: baseProvision().hash,
      networkPolicy: { type: "allow-all" },
      repoSecrets: (repo) => unsealRepoSecrets(pg.db, KEYS, repo),
      driver: { root: `${api.root}/factory` },
      workspace: { rootInSandbox: `${api.root}/workspace`, user: null },
      source: { mode: "clone", access: async () => ({ kind: "granted" }), mint },
      clock: () => new Date(),
      timings: { segmentMs: 30_000, reattachDelayMs: () => 10, batchLines: 4, batchMs: 20, setupMs: 60_000 },
      crash,
      log: () => {},
      ...over,
    };
    return { deps: d, created };
  }

  /** A claimed job whose attempt pinned the repo's recipe, as sandbox.reserved does in a turn. */
  async function pinned(name: keyof typeof RECIPES | "none") {
    const repo = RepoFullName.parse(`acme/checks-${name}`);
    const c = await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Check it", repo, claimedBy: "test" }, NO_LIMIT).then(started);
    const recipe_hash = name === "none" ? null : recipeHashOf(RECIPES[name]);
    await pg.db.transaction((tx) => insertEvents(tx, attemptStream(c.job, c.attempt), [{ type: sandboxReserved, source: "test", payload: { name: `fx-${c.job}`, recipe_hash } }]));
    return { job: c.job, attempt: c.attempt, sha: origin.head };
  }

  const finished = async (ref: { job: string; attempt: number }) =>
    (await readStream(pg.db, `attempt:${ref.job}#${ref.attempt}`)).filter((e) => e.type === "checks.finished").map((e) => e.payload as Record<string, unknown> & { checks: { name: string; passed: boolean; outputTail: string; exitCode: number | null }[] });
  const lines = (tail: string | undefined) => (tail ?? "").split("\n").map((line) => line.trimEnd());
  const alive = async (ref: { job: string; attempt: number; sha: string }) => deps().deps.sandboxes.listFirstPage({ name: checksSandboxNameOf(ref.job as never, ref.attempt as never, ref.sha), status: ALIVE });
  const filesHolding = (value: string) =>
    [...new Bun.Glob("**/*").scanSync({ cwd: api.root, dot: true, onlyFiles: true })].filter((path) => {
      try {
        return readFileSync(`${api.root}/${path}`, "utf8").includes(value);
      } catch {
        return false;
      }
    });

  test(
    "the run records its own start before its result, once, so the result always follows its head's start in the log",
    async () => {
      const ref = await pinned("dirty");
      const { deps: d } = deps();
      await runChecks(d, ref, run("trn-s1"));
      await runChecks(d, ref, run("trn-s1"));
      const order = (await readStream(pg.db, `attempt:${ref.job}#${ref.attempt}`)).filter((e) => e.type.startsWith("checks.")).map((e) => [e.type, (e.payload as { sha: string }).sha]);
      expect(order).toEqual([
        ["checks.started", ref.sha],
        ["checks.finished", ref.sha],
      ]);
    },
    TIMEOUT,
  );

  test(
    "a check that edits the tree without moving HEAD is recorded as not clean",
    async () => {
      const ref = await pinned("dirty");
      const { deps: d } = deps();
      await runChecks(d, ref, run("trn-d1"));
      const [result] = await finished(ref);
      expect(result).toMatchObject({ sha: ref.sha, clean: false });
    },
    TIMEOUT,
  );

  test(
    "records a passing and a failing check at the head, with the setup the pinned recipe names, and terminates its sandbox",
    async () => {
      const ref = await pinned("mixed");
      const { deps: d } = deps();
      expect(await runChecks(d, ref, run("trn-c1"))).toEqual({ kind: "recorded", passed: 1, failed: 1, error: null });
      const [result, ...more] = await finished(ref);
      expect(more).toEqual([]);
      expect(result).toMatchObject({ sha: ref.sha, producer: "runner", source: "recipe", clean: true, error: null, repo: "acme/checks-mixed" });
      expect(result?.checks.map((c) => [c.name, c.passed, c.exitCode])).toEqual([
        ["test", true, 0],
        ["lint", false, 1],
      ]);
      expect(await alive(ref), "the sandbox is gone").toEqual([]);
      const [row] = await pg.db.select({ evidence: schema.jobs.evidence }).from(schema.jobs).where(eq(schema.jobs.id, ref.job));
      expect(row?.evidence).toMatchObject({ sha: ref.sha, producer: "runner", checks: [{ name: "test", passed: true }, { name: "lint", passed: false }] });
    },
    TIMEOUT,
  );

  test(
    "a secret a check prints is [redacted] in its tail and in no event, and no file or command keeps the clone token",
    async () => {
      const ref = await pinned("mixed");
      const [execs, mints, revokes] = [api.execs.length, minted.length, revoked.length];
      await runChecks(deps().deps, ref, run("trn-c2"));
      const lint = (await finished(ref))[0]?.checks.find((c) => c.name === "lint");
      expect(lint?.outputTail).toContain("lint saw [redacted]");
      expect((await pg.db.execute(sql`select type from events where payload::text like ${`%${TOKEN_SECRET}%`}`)).rows).toEqual([]);
      expect(minted.length - mints, "one token for the fetch").toBe(1);
      expect(revoked.length - revokes, "and it is revoked").toBe(1);
      expect(filesHolding(origin.token), "no file holds the token").toEqual([]);
      expect(api.execs.slice(execs).filter((command) => command.includes(origin.token)), "no command carries the token").toEqual([]);
      expect(filesHolding(TOKEN_SECRET), "the secrets file is gone").toEqual([]);
    },
    TIMEOUT,
  );

  test(
    "setup and checks of the agent's commit get no secret until the owner lets checks read it, then only that one, and a failed check names those it did not get",
    async () => {
      const withheld = await pinned("env");
      expect(await runChecks(deps().deps, withheld, run("trn-e1"))).toMatchObject({ kind: "recorded", passed: 0, failed: 1 });
      const [none] = (await finished(withheld))[0]?.checks ?? [];
      expect(lines(none?.outputTail)).toContain("setup had:");
      expect(lines(none?.outputTail)).toContain("check has:");
      expect(none?.outputTail).toContain('The checks ran without the secrets API_TOKEN, OTHER_TOKEN. If this check needs one, turn on "Also available to recipe checks" for it on /repos.');

      await setRepoSecretChecks(pg.db, { repo: RepoFullName.parse("acme/checks-env"), name: "API_TOKEN", by: actorOf("owner1"), requestId: randomUUID() }, true);
      const given = await pinned("env");
      expect(await runChecks(deps().deps, given, run("trn-e2"))).toMatchObject({ kind: "recorded", passed: 1, failed: 0 });
      const [one] = (await finished(given))[0]?.checks ?? [];
      expect(lines(one?.outputTail)).toEqual(["setup had: API_TOKEN", "check has: API_TOKEN"]);
      expect(one?.outputTail).not.toContain("OTHER_TOKEN");
    },
    TIMEOUT,
  );

  test(
    "a retry after the owner took a secret back from checks still finds what an earlier setup that had it left behind",
    async () => {
      const ref = await pinned("leaky");
      const dying = deps((point) => {
        if (point === "after-setup-launch") throw new Crash(point);
      });
      await expect(runChecks(dying.deps, ref, run("trn-l1"))).rejects.toBeInstanceOf(Crash);
      await setRepoSecretChecks(pg.db, { repo: RepoFullName.parse("acme/checks-leaky"), name: "API_TOKEN", by: actorOf("owner1"), requestId: randomUUID() }, false);
      expect(await runChecks(deps().deps, ref, run("trn-l1"))).toMatchObject({ kind: "recorded", passed: 0, failed: 1 });
      const [setup] = (await finished(ref))[0]?.checks ?? [];
      expect(setup).toMatchObject({ name: "custom", passed: false, exitCode: null });
      expect(setup?.outputTail).toContain("setup left API_TOKEN on disk");
      expect(setup?.outputTail).not.toContain(LEAKED_SECRET);
    },
    TIMEOUT,
  );

  test(
    "a name a concurrent run records while setup runs is in the scan after setup, so what that run's launch left is found",
    async () => {
      await setRepoSecretChecks(pg.db, { repo: RepoFullName.parse("acme/checks-leaky"), name: "API_TOKEN", by: actorOf("owner1"), requestId: randomUUID() }, false);
      const ref = await pinned("leaky");
      const name = checksSandboxNameOf(ref.job, ref.attempt, ref.sha);
      const { deps: d } = deps(async (point) => {
        if (point !== "after-setup-launch") return;
        // A zombie run that still had API_TOKEN records it and its launch leaves the value, while this run waits on setup.
        const f = setupFiles(d, name);
        appendFileSync(f.given, "API_TOKEN\n");
        writeFileSync(`${api.root}/workspace/${name}/.zombie-leak`, LEAKED_SECRET);
      });
      expect(await runChecks(d, ref, run("trn-z1"))).toMatchObject({ kind: "recorded", passed: 0, failed: 1 });
      const [setup] = (await finished(ref))[0]?.checks ?? [];
      expect(setup?.outputTail).toContain("setup left API_TOKEN on disk");
    },
    TIMEOUT,
  );

  test(
    "a secret never given to the sandbox is not looked for, so its value in the repo does not fail setup",
    async () => {
      const ref = await pinned("unused");
      expect(await runChecks(deps().deps, ref, run("trn-u1"))).toEqual({ kind: "recorded", passed: 1, failed: 0, error: null });
      expect((await finished(ref))[0]?.checks.map((c) => [c.name, c.passed])).toEqual([["test", true]]);
    },
    TIMEOUT,
  );

  test(
    "a setup that fails records one failed Setup check with its scrubbed excerpt and runs no check",
    async () => {
      const ref = await pinned("broken");
      expect(await runChecks(deps().deps, ref, run("trn-c3"))).toMatchObject({ kind: "recorded", passed: 0, failed: 1 });
      const [result] = await finished(ref);
      expect(result?.checks).toHaveLength(1);
      expect(result?.checks[0]).toMatchObject({ name: "custom", passed: false, exitCode: 20 });
      expect(result?.checks[0]?.outputTail).toContain("a setup command failed");
      expect(result?.checks[0]?.outputTail).toContain("npm ERR! the registry said no");
      expect(filesHolding("never ran"), "no check ran after the failed setup").toEqual([]);
      expect(await alive(ref)).toEqual([]);
    },
    TIMEOUT,
  );

  test(
    "a run that dies before it records, and its retry, record one result; a later run finds it recorded and only cleans up",
    async () => {
      const ref = await pinned("mixed");
      const dying = deps((point) => {
        if (point === "after-checks") throw new Crash(point);
      });
      await expect(runChecks(dying.deps, ref, run("trn-c4"))).rejects.toBeInstanceOf(Crash);
      expect(await finished(ref)).toEqual([]);
      expect(await alive(ref), "the dead run's sandbox was terminated on its way out").toEqual([]);
      expect(await runChecks(deps().deps, ref, run("trn-c4"))).toMatchObject({ kind: "recorded" });
      expect(await runChecks(deps().deps, ref, run("trn-c4"))).toEqual({ kind: "already" });
      expect(await finished(ref)).toHaveLength(1);
    },
    TIMEOUT,
  );

  test(
    "a retry reuses the sandbox a killed run left under the input's name and terminates it",
    async () => {
      const ref = await pinned("mixed");
      const name = checksSandboxNameOf(ref.job, ref.attempt, ref.sha);
      const left = await deps().deps.sandboxes.create({ name, groupId: GROUP, source: { kind: "base-image" }, networkPolicy: { type: "allow-all" } });
      const retry = deps();
      expect(await runChecks(retry.deps, ref, run("trn-c5"))).toMatchObject({ kind: "recorded" });
      expect(retry.created, "no second sandbox").toEqual([]);
      expect((await alive(ref)).map((s) => s.id)).not.toContain(left.id);
    },
    TIMEOUT,
  );

  test(
    "a fetch that fails throws on an attempt the queue will retry and records why on the last; the sandbox goes both times",
    async () => {
      const ref = await pinned("mixed");
      const refused: WorkspaceSource = { mode: "clone", access: async () => ({ kind: "granted" }), mint: async () => ({ ...(await mint()), token: "ghs_wrong" }) };
      await expect(runChecks(deps(() => {}, { source: refused }).deps, ref, run("trn-c6"))).rejects.toThrow(/exited 1/);
      expect(await alive(ref)).toEqual([]);
      expect(await finished(ref)).toEqual([]);
      expect(await runChecks(deps(() => {}, { source: refused }).deps, ref, run("trn-c6", true))).toMatchObject({ kind: "recorded", passed: 0, failed: 0 });
      const [result] = await finished(ref);
      expect(result).toMatchObject({ checks: [], sha: ref.sha });
      expect(String(result?.error)).toContain("exited 1");
      expect(await alive(ref)).toEqual([]);
    },
    TIMEOUT,
  );

  test(
    "an attempt that pinned no recipe records that there is nothing to run, without making a sandbox",
    async () => {
      const ref = await pinned("none");
      const d = deps();
      expect(await runChecks(d.deps, ref, run("trn-c7"))).toMatchObject({ kind: "recorded", error: expect.stringContaining("pinned no recipe") });
      expect(d.created).toEqual([]);
    },
    TIMEOUT,
  );
});
