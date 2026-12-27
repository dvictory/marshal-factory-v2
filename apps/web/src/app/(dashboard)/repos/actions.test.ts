import { actorOf, RepoFullName, type TaskName, type TaskStarter } from "@factory/core";
import { createDatabase, type Database, listActivity, listRepos, listRepoSecrets, recordRecipeRead, saveRepoSecret, schema, sealingKeysFrom, unsealRepoSecrets } from "@factory/db";
import { migrate } from "@factory/db/migrate";
import { type GitHubApp, gitHubApp } from "@factory/github";
import { describeDb, FakeGitHub, freshDatabase, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { redirect } from "next/navigation";
import * as services from "../../../services";

const KEYS = sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: "w".repeat(32) });
let signedIn: { id: string } | null = null;
let database: Database | undefined;
let github: FakeGitHub;
let app: GitHubApp | null = null;
let starts: { task: TaskName; args: unknown[]; key: string }[] = [];
let startRefusal: Error | null = null;
const starter: TaskStarter = {
  async start(task, args, key) {
    if (startRefusal) throw startRefusal;
    starts.push({ task, args, key });
    return { runId: `trn-${starts.length}` };
  },
  status: async () => "running",
  cancel: async () => "over",
};

mock.module("../../../principal", () => ({
  requireCan: async () => signedIn ?? redirect("/sign-in"),
}));
mock.module("../../../services", () => ({
  ...services,
  db: () => {
    if (!database) throw new Error("the action reached the database");
    return database;
  },
  tasks: async () => starter,
  sealingKey: () => KEYS,
}));
mock.module("../../../github/app", () => ({ storedApp: async () => app }));
const revalidated: string[] = [];
mock.module("next/cache", () => ({ revalidatePath: (path: string) => void revalidated.push(path) }));

const { addRepository, deleteSecret, rebuildWarmSnapshot, refreshRecipe, saveSecret, setRepositoryEnabled, setSecretChecks } = await import("./actions");

const IDLE = { kind: "idle" } as const;
const savedNote = (name: string) => ({ kind: "saved" as const, message: `${name} saved for acme/web. Jobs that start from now on get it; its value is not shown again.` });
const deletedNote = (name: string) => ({ kind: "deleted" as const, message: `${name} deleted from acme/web. Jobs that start from now on run without it.` });
const notFound = (name: string) => ({ kind: "error" as const, message: `acme/web has no secret ${name}, so nothing changed.` });

const REQUEST = "5f0c7f8e-2b1d-4c3a-9e8f-1a2b3c4d5e6f";

const form = (fields: Record<string, string>) => {
  const data = new FormData();
  data.set("requestId", randomUUID());
  for (const [name, value] of Object.entries(fields)) data.set(name, value);
  return data;
};

const redirectOf = async (pending: Promise<unknown>): Promise<string> => {
  const error = (await pending.then(
    () => null,
    (thrown: unknown) => thrown,
  )) as { digest?: string } | null;
  expect(error?.digest).toStartWith("NEXT_REDIRECT");
  return error!.digest!.split(";")[2]!;
};

const registered = async () => (await listRepos(database!.db)).map((row): [string, boolean] => [row.fullName, row.enabled]);

describeDb("the Repositories page's actions", () => {
  let pg: TestDatabase;

  beforeAll(async () => {
    pg = await freshDatabase({ setup: migrate });
    database = createDatabase(pg.url, 1);
  });
  beforeEach(async () => {
    signedIn = { id: "owner" };
    github = new FakeGitHub();
    github.seedRepo("acme/web", { "README.md": "web\n" }, 7);
    github.seedRepo("Acme/API", { "README.md": "api\n" }, 7);
    app = gitHubApp({ appId: github.appId, privateKey: github.privateKey }, { fetch: github.fetch });
    starts = [];
    startRefusal = null;
    await database!.db.delete(schema.repoSecrets);
    await database!.db.delete(schema.repoRecipes);
    await database!.db.delete(schema.repos);
  });
  afterAll(async () => {
    await database?.end();
    await pg?.drop();
  });

  test("a signed-out caller is sent to sign in and nothing is written", async () => {
    signedIn = null;
    expect(await redirectOf(addRepository(form({ repo: "acme/web" })))).toBe("/sign-in");
    expect(await registered()).toEqual([]);
  });

  test("Add registers a repo the App reaches, enabled, and starts the read of its recipe under the form's request", async () => {
    expect(await redirectOf(addRepository(form({ repo: "acme/web", requestId: REQUEST })))).toBe("/repos?result=added&repo=acme%2Fweb");
    expect(await registered()).toEqual([["acme/web", true]]);
    expect(starts).toEqual([{ task: "syncRepo", args: [{ repo: "acme/web" }], key: `syncRepo:acme/web:request:${REQUEST}` }]);
  });

  test("Add takes the branch GitHub calls the repo's default, or main when jobs could not work from it", async () => {
    github.defaultBranches.set("acme/web", "develop");
    github.defaultBranches.set("Acme/API", "factory/odd");
    await redirectOf(addRepository(form({ repo: "acme/web" })));
    await redirectOf(addRepository(form({ repo: "Acme/API" })));
    expect(Object.fromEntries((await listRepos(database!.db)).map((row) => [row.fullName, row.policy.defaultBranch]))).toEqual({ "acme/web": "develop", "Acme/API": "main" });
  });

  test("Add still registers the repo when the recipe read does not start", async () => {
    startRefusal = new Error("the queue is down");
    expect(await redirectOf(addRepository(form({ repo: "acme/web" })))).toBe("/repos?result=added&repo=acme%2Fweb");
    expect(await registered()).toEqual([["acme/web", true]]);
  });

  test("Refresh recipe starts a read for a registered repo only, and says when it did not start", async () => {
    expect(await redirectOf(refreshRecipe(form({ repo: "acme/web" })))).toBe("/repos?result=not_registered&repo=acme%2Fweb");
    expect(starts).toEqual([]);
    await redirectOf(addRepository(form({ repo: "acme/web" })));
    starts = [];
    expect(await redirectOf(refreshRecipe(form({ repo: "acme/web", requestId: "0e0d5b8a-3c2f-4e1d-8a7b-6c5d4e3f2a1b" })))).toMatch(/^\/repos\?result=recipe_reading&repo=acme%2Fweb&after=\d+&since=\d+$/);
    expect(starts.map((s) => s.key)).toEqual(["syncRepo:acme/web:request:0e0d5b8a-3c2f-4e1d-8a7b-6c5d4e3f2a1b"]);
    expect(await redirectOf(refreshRecipe(form({ repo: "acme/web", requestId: "not-a-uuid" })))).toBe("/repos");
    startRefusal = new Error("the queue is down");
    expect(await redirectOf(refreshRecipe(form({ repo: "acme/web" })))).toBe("/repos?result=recipe_not_started&repo=acme%2Fweb");
  });

  test("a signed-out caller cannot start a recipe read", async () => {
    signedIn = null;
    expect(await redirectOf(refreshRecipe(form({ repo: "acme/web" })))).toBe("/sign-in");
    expect(starts).toEqual([]);
  });

  test("Rebuild starts a warm build keyed by the press for a repo with a recipe, and says when it cannot", async () => {
    const web = RepoFullName.parse("acme/web");
    expect(await redirectOf(rebuildWarmSnapshot(form({ repo: "acme/web" })))).toBe("/repos?result=not_registered&repo=acme%2Fweb");
    await redirectOf(addRepository(form({ repo: "acme/web" })));
    starts = [];
    expect(await redirectOf(rebuildWarmSnapshot(form({ repo: "acme/web" })))).toBe("/repos?result=warm_no_recipe&repo=acme%2Fweb");
    await recordRecipeRead(database!.db, web, { branch: "main", mainSha: "f".repeat(40) }, { kind: "ok", recipe: { setup: ["true"], checks: {} } }, new Date(), "a".repeat(64));
    expect(await redirectOf(rebuildWarmSnapshot(form({ repo: "acme/web", requestId: REQUEST })))).toBe("/repos?result=warm_rebuilding&repo=acme%2Fweb");
    expect(starts).toEqual([{ task: "buildWarmSnapshot", args: [{ repo: "acme/web", rebuild: true }], key: `buildWarmSnapshot:rebuild:${REQUEST}` }]);
    startRefusal = new Error("the queue is down");
    expect(await redirectOf(rebuildWarmSnapshot(form({ repo: "acme/web" })))).toBe("/repos?result=warm_not_started&repo=acme%2Fweb");
    startRefusal = null;
    signedIn = null;
    starts = [];
    expect(await redirectOf(rebuildWarmSnapshot(form({ repo: "acme/web" })))).toBe("/sign-in");
    expect(starts).toEqual([]);
  });

  test("Add stores GitHub's spelling of the name", async () => {
    await redirectOf(addRepository(form({ repo: "acme/api" })));
    expect(await registered()).toEqual([["Acme/API", true]]);
  });

  test("Add refuses a repo the App does not reach, whatever the form says", async () => {
    expect(await redirectOf(addRepository(form({ repo: "evil/elsewhere" })))).toBe("/repos?result=not_reachable&repo=evil%2Felsewhere");
    expect(await redirectOf(addRepository(form({ repo: "not a repo" })))).toBe("/repos");
    expect(await registered()).toEqual([]);
  });

  test("Add writes nothing when no App is stored or GitHub fails", async () => {
    app = null;
    expect(await redirectOf(addRepository(form({ repo: "acme/web" })))).toBe("/repos?result=no_app&repo=acme%2Fweb");
    app = gitHubApp({ appId: github.appId, privateKey: github.privateKey }, { fetch: async () => Response.json({ message: "down" }, { status: 503 }) });
    expect(await redirectOf(addRepository(form({ repo: "acme/web" })))).toBe("/repos?result=unreachable&repo=acme%2Fweb");
    expect(await registered()).toEqual([]);
  });

  test("Disable and Enable flip a registered repo", async () => {
    await redirectOf(addRepository(form({ repo: "acme/web" })));
    expect(await redirectOf(setRepositoryEnabled(form({ repo: "acme/web", enabled: "false" })))).toBe("/repos?result=disabled&repo=acme%2Fweb");
    expect(await registered()).toEqual([["acme/web", false]]);
    expect(await redirectOf(setRepositoryEnabled(form({ repo: "acme/web", enabled: "true" })))).toBe("/repos?result=enabled&repo=acme%2Fweb");
    expect(await registered()).toEqual([["acme/web", true]]);
  });

  const activity = async () => (await listActivity(database!.db, { limit: 100 })).entries.map((e) => [e.actor, e.action, e.subject.kind === "repo" ? e.subject.repo : null, e.detail]);
  const activitySince = async (before: number) => {
    const rows = await activity();
    return rows.slice(0, rows.length - before);
  };

  test("Add, Disable and Enable each leave an activity row naming the owner and the repo, and a repeated press or a no-op leaves none", async () => {
    const before = (await activity()).length;
    const press = form({ repo: "acme/web" });
    await redirectOf(addRepository(press));
    await redirectOf(addRepository(press));
    await redirectOf(addRepository(form({ repo: "acme/web" })));
    const disable = form({ repo: "acme/web", enabled: "false" });
    await redirectOf(setRepositoryEnabled(disable));
    expect(await redirectOf(setRepositoryEnabled(disable))).toBe("/repos?result=disabled&repo=acme%2Fweb");
    await redirectOf(setRepositoryEnabled(form({ repo: "acme/web", enabled: "true" })));
    expect(await redirectOf(setRepositoryEnabled(form({ repo: "acme/web", enabled: "true" })))).toBe("/repos?result=enabled&repo=acme%2Fweb");
    expect(await activitySince(before)).toEqual([
      ["user:owner", "enabled_repo", "acme/web", ""],
      ["user:owner", "disabled_repo", "acme/web", ""],
      ["user:owner", "added_repo", "acme/web", ""],
    ]);
  });

  test("a press without a request id writes nothing", async () => {
    const data = form({ repo: "acme/web" });
    data.delete("requestId");
    expect(await redirectOf(addRepository(data))).toBe("/repos");
    expect(await registered()).toEqual([]);
  });

  test("Enable refuses a repo the App no longer reaches, and Disable still works for it", async () => {
    await redirectOf(addRepository(form({ repo: "acme/web" })));
    github.installations.delete("acme/web");
    expect(await redirectOf(setRepositoryEnabled(form({ repo: "acme/web", enabled: "false" })))).toBe("/repos?result=disabled&repo=acme%2Fweb");
    expect(await redirectOf(setRepositoryEnabled(form({ repo: "acme/web", enabled: "true" })))).toBe("/repos?result=not_reachable&repo=acme%2Fweb");
    expect(await registered()).toEqual([["acme/web", false]]);
  });

  test("Disable on an unregistered repo registers nothing", async () => {
    expect(await redirectOf(setRepositoryEnabled(form({ repo: "acme/web", enabled: "false" })))).toBe("/repos?result=not_registered&repo=acme%2Fweb");
    expect(await registered()).toEqual([]);
  });

  describe("secrets", () => {
    const VALUE = "sk-live-7d2e9b41c0a84f";
    const saved = async () => (await listRepoSecrets(database!.db)).map((s) => [s.repo, s.name]);
    const added = () => redirectOf(addRepository(form({ repo: "acme/web" })));

    test("Save seals the value, answers in place, without navigating, with a note that names the secret but never holds its value, and logs nothing", async () => {
      await added();
      const logged: unknown[] = [];
      const spies = (["log", "info", "warn", "error"] as const).map((level) => spyOn(console, level).mockImplementation((...args: unknown[]) => void logged.push(args)));
      revalidated.length = 0;
      try {
        expect(await saveSecret(IDLE, form({ repo: "acme/web", name: "API_TOKEN", value: VALUE }))).toEqual(savedNote("API_TOKEN"));
        expect(revalidated, "the page re-reads the secret list in place").toEqual(["/repos"]);
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
      expect(JSON.stringify(logged)).not.toContain(VALUE);
      expect(await saved()).toEqual([["acme/web", "API_TOKEN"]]);
      expect(JSON.stringify(await database!.db.select().from(schema.repoSecrets))).not.toContain(VALUE);
      expect(await unsealRepoSecrets(database!.db, KEYS, RepoFullName.parse("acme/web"))).toEqual([{ name: "API_TOKEN", value: VALUE, checks: false }]);
    });

    test("a signed-out caller saves and deletes nothing", async () => {
      await added();
      await saveSecret(IDLE, form({ repo: "acme/web", name: "API_TOKEN", value: VALUE }));
      signedIn = null;
      expect(await redirectOf(saveSecret(IDLE, form({ repo: "acme/web", name: "OTHER", value: VALUE })))).toBe("/sign-in");
      expect(await redirectOf(deleteSecret(IDLE, form({ repo: "acme/web", name: "API_TOKEN" })))).toBe("/sign-in");
      expect(await saved()).toEqual([["acme/web", "API_TOKEN"]]);
    });

    test("Save refuses a bad, reserved or overlong name, a bad value, an unregistered repo, and a name the recipe does not list, naming the field and never echoing the value", async () => {
      expect(await saveSecret(IDLE, form({ repo: "acme/web", name: "API_TOKEN", value: VALUE }))).toEqual({ kind: "error", message: "acme/web is not registered, so nothing was saved." });
      await added();
      const refused = (field: "name" | "value", message: string) => ({ kind: "error" as const, field, message: expect.stringContaining(message) as string });
      expect(await saveSecret(IDLE, form({ repo: "acme/web", name: "1BAD", value: VALUE }))).toEqual(refused("name", "letters, digits and underscores"));
      expect(await saveSecret(IDLE, form({ repo: "acme/web", name: "PATH", value: VALUE }))).toEqual(refused("name", "PATH is set by setup's shell"));
      expect(await saveSecret(IDLE, form({ repo: "acme/web", name: "FACTORY_X", value: VALUE }))).toEqual(refused("name", "FACTORY_X is set by setup's shell"));
      expect(await saveSecret(IDLE, form({ repo: "acme/web", name: "A".repeat(80), value: VALUE }))).toEqual(refused("name", "at most"));
      expect(await saveSecret(IDLE, form({ repo: "acme/web", name: "API_TOKEN", value: `${VALUE}\nsecond` }))).toEqual(refused("value", "one line"));
      expect(await saveSecret(IDLE, form({ repo: "acme/web", name: "API_TOKEN", value: "" }))).toEqual(refused("value", "one line"));
      await recordRecipeRead(database!.db, RepoFullName.parse("acme/web"), { branch: "main", mainSha: "f".repeat(40) }, { kind: "ok", recipe: { setup: ["true"], checks: {}, env: [{ name: "API_TOKEN", purpose: "", required: true }] } }, new Date(), null);
      expect(await saveSecret(IDLE, form({ repo: "acme/web", name: "OTHER", value: VALUE }))).toEqual(refused("name", "recipe does not list OTHER"));
      expect(await saved()).toEqual([]);
      expect(await saveSecret(IDLE, form({ repo: "acme/web", name: "API_TOKEN", value: VALUE }))).toEqual(savedNote("API_TOKEN"));
    });

    test("a secret saved before the name rules can still be updated and deleted", async () => {
      await added();
      const legacy = `A${"B".repeat(99)}`;
      await saveRepoSecret(database!.db, KEYS, { repo: RepoFullName.parse("acme/web"), name: legacy, value: VALUE, by: actorOf("owner1"), requestId: randomUUID() });
      await saveRepoSecret(database!.db, KEYS, { repo: RepoFullName.parse("acme/web"), name: "PATH", value: VALUE, by: actorOf("owner1"), requestId: randomUUID() });
      expect(await saveSecret(IDLE, form({ repo: "acme/web", name: legacy, value: `${VALUE}2` }))).toEqual(savedNote(legacy));
      expect(await saveSecret(IDLE, form({ repo: "acme/web", name: "PATH", value: `${VALUE}2` }))).toEqual(savedNote("PATH"));
      expect(await deleteSecret(IDLE, form({ repo: "acme/web", name: legacy }))).toEqual(deletedNote(legacy));
      expect(await saved()).toEqual([["acme/web", "PATH"]]);
    });

    test("Save and Delete each leave an activity row naming the owner, the repo and the secret, and no event holds the value", async () => {
      await added();
      const before = (await activity()).length;
      const save = form({ repo: "acme/web", name: "API_TOKEN", value: VALUE });
      await saveSecret(IDLE, save);
      await saveSecret(IDLE, save);
      const remove = form({ repo: "acme/web", name: "API_TOKEN" });
      await deleteSecret(IDLE, remove);
      expect(await deleteSecret(IDLE, remove), "a repeated press").toEqual(deletedNote("API_TOKEN"));
      expect(await deleteSecret(IDLE, form({ repo: "acme/web", name: "API_TOKEN" }))).toEqual(notFound("API_TOKEN"));
      expect(await activitySince(before)).toEqual([
        ["user:owner", "removed_secret", "acme/web", "API_TOKEN"],
        ["user:owner", "saved_secret", "acme/web", "API_TOKEN"],
      ]);
      const log = await database!.db.execute<{ row: string }>(sql`select row_to_json(e)::text as row from events e`);
      expect(log.rows.some((r) => r.row.includes(VALUE))).toBe(false);
    });

    test("Save and Delete without a request id write nothing", async () => {
      await added();
      const save = form({ repo: "acme/web", name: "API_TOKEN", value: VALUE });
      save.delete("requestId");
      expect(await saveSecret(IDLE, save)).toEqual({ kind: "error", message: expect.stringContaining("incomplete") as string });
      const remove = form({ repo: "acme/web", name: "API_TOKEN" });
      remove.delete("requestId");
      expect(await deleteSecret(IDLE, remove)).toEqual({ kind: "error", message: expect.stringContaining("incomplete") as string });
      expect(await saved()).toEqual([]);
    });

    test("Also available to recipe checks starts off, turns on and off with one fact and an activity row each, and refuses a secret that is not saved", async () => {
      await added();
      await saveSecret(IDLE, form({ repo: "acme/web", name: "API_TOKEN", value: VALUE }));
      const given = async () => (await unsealRepoSecrets(database!.db, KEYS, RepoFullName.parse("acme/web"))).map((s) => [s.name, s.checks]);
      expect(await given(), "a saved secret is kept from checks").toEqual([["API_TOKEN", false]]);
      const before = (await activity()).length;
      const on = form({ repo: "acme/web", name: "API_TOKEN", checks: "true" });
      revalidated.length = 0;
      expect(await setSecretChecks(IDLE, on)).toEqual({ kind: "changed", checks: true, message: expect.stringContaining("Code the agent writes can read it") as string });
      expect(revalidated).toEqual(["/repos"]);
      expect(await setSecretChecks(IDLE, on), "a repeated press").toMatchObject({ kind: "changed", checks: true });
      expect(await given()).toEqual([["API_TOKEN", true]]);
      expect(await setSecretChecks(IDLE, form({ repo: "acme/web", name: "API_TOKEN", checks: "false" }))).toMatchObject({ kind: "changed", checks: false });
      expect(await given()).toEqual([["API_TOKEN", false]]);
      expect(await activitySince(before)).toEqual([
        ["user:owner", "withheld_secret_from_checks", "acme/web", "API_TOKEN"],
        ["user:owner", "exposed_secret_to_checks", "acme/web", "API_TOKEN"],
      ]);
      expect(await setSecretChecks(IDLE, form({ repo: "acme/web", name: "OTHER", checks: "true" }))).toEqual(notFound("OTHER"));
      expect(await setSecretChecks(IDLE, form({ repo: "acme/web", name: "API_TOKEN", checks: "yes" }))).toEqual({ kind: "error", message: expect.stringContaining("incomplete") as string });
      expect(await given()).toEqual([["API_TOKEN", false]]);
    });

    test("a signed-out caller changes no secret's checks", async () => {
      await added();
      await saveSecret(IDLE, form({ repo: "acme/web", name: "API_TOKEN", value: VALUE }));
      signedIn = null;
      expect(await redirectOf(setSecretChecks(IDLE, form({ repo: "acme/web", name: "API_TOKEN", checks: "true" })))).toBe("/sign-in");
      expect((await listRepoSecrets(database!.db)).map((s) => s.checks)).toEqual([false]);
    });

    test("Delete removes the named secret and says when there was none", async () => {
      await added();
      await saveSecret(IDLE, form({ repo: "acme/web", name: "API_TOKEN", value: VALUE }));
      expect(await deleteSecret(IDLE, form({ repo: "acme/web", name: "API_TOKEN" }))).toEqual(deletedNote("API_TOKEN"));
      expect(await deleteSecret(IDLE, form({ repo: "acme/web", name: "API_TOKEN" }))).toEqual(notFound("API_TOKEN"));
      expect(await saved()).toEqual([]);
    });
  });
});
