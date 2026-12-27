import { type Action, actorOf, can, DEFAULT_REPO_POLICY, RepoFullName, type Role } from "@factory/core";
import { claimJob, createDatabase, type Database, listRepoPolicies, listRepos, recordRecipeRead, repoStream, saveConnection, schema, sealingKeysFrom, seedRepo } from "@factory/db";
import { migrate } from "@factory/db/migrate";
import { type PrReader, prReader } from "@factory/github";
import { describeDb, FakeGitHub, freshDatabase, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, beforeEach, expect, mock, test } from "bun:test";
import { eq } from "drizzle-orm";
import { notFound } from "next/navigation";
import { randomUUID } from "node:crypto";
import * as services from "../../../services";

let role: Role = "owner";
const asked: Action[] = [];
const kicked: string[] = [];
let database: Database | undefined;
let github: FakeGitHub;
let reader: PrReader | null = null;

mock.module("../../../principal", () => ({
  requireCan: async (action: Action) => {
    asked.push(action);
    if (!can(role, action)) notFound();
    return { id: "owner1", actor: actorOf("owner1"), login: "octocat", role, sessionId: "s1" };
  },
}));
mock.module("../../../github/app", () => ({ storedReader: async () => reader }));
mock.module("next/cache", () => ({ revalidatePath: () => {} }));
mock.module("../../../services", () => ({
  ...services,
  db: () => {
    if (!database) throw new Error("the action reached the database");
    return database;
  },
  tasks: async () => ({
    start: async (_task: string, _args: unknown[], key: string) => {
      kicked.push(key);
      return { runId: "trn-1" };
    },
  }),
}));

const { saveRepoPolicy } = await import("./policy-action");

const REPO = RepoFullName.parse("acme/policy");

/** The policy revision the page shows now, as a fresh page load would send it. */
const loaded = async () => String((await listRepoPolicies(database!.db)).find((row) => row.fullName === REPO)?.revision ?? 0);

const formOf = async (fields: Record<string, string>) => {
  const form = new FormData();
  for (const [name, value] of Object.entries({ repo: REPO, requestId: randomUUID(), revision: await loaded(), autonomy: "auto", maxRunning: "", defaultHarness: "", defaultModel: "", defaultBranch: "main", ...fields })) form.set(name, value);
  return form;
};

describeDb("the Repositories page's policy action", () => {
  let pg: TestDatabase;
  const facts = () => database!.db.select({ payload: schema.events.payload }).from(schema.events).where(eq(schema.events.stream, repoStream(REPO)));
  const policy = async () => (await listRepos(database!.db)).find((row) => row.fullName === REPO)?.policy;

  beforeAll(async () => {
    pg = await freshDatabase({ setup: migrate });
    database = createDatabase(pg.url, 2);
  });
  beforeEach(async () => {
    role = "owner";
    asked.length = 0;
    kicked.length = 0;
    github = new FakeGitHub();
    github.seedRepo(REPO, { "README.md": "hi\n" });
    reader = prReader({ appId: github.appId, privateKey: github.privateKey }, github.fetch);
    await database!.db.delete(schema.repoRecipes);
    await seedRepo(database!.db, REPO);
    await database!.db.update(schema.repos).set(DEFAULT_REPO_POLICY).where(eq(schema.repos.fullName, REPO));
    await database!.db.delete(schema.events).where(eq(schema.events.stream, repoStream(REPO)));
    await database!.db.delete(schema.connections);
  });
  afterAll(async () => {
    await database?.end();
    await pg?.drop();
  });

  test("the owner's save asks for change_settings, writes the row and one fact, and kicks the job a raised cap frees", async () => {
    expect(await saveRepoPolicy({ kind: "idle" }, await formOf({ maxRunning: "1" }))).toMatchObject({ kind: "saved" });
    const first = await claimJob(database!.db, { source: "dashboard", externalId: randomUUID(), task: "Take the slot", repo: REPO, claimedBy: "owner" }, 50);
    const held = await claimJob(database!.db, { source: "dashboard", externalId: randomUUID(), task: "Wait for repo A", repo: REPO, claimedBy: "owner" }, 50);
    expect([first.turn === null, held.turn === null]).toEqual([false, true]);

    await saveConnection(database!.db, sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64") }), "codex", { method: "api_key", apiKey: "sk-test-p3-000000000000" }, actorOf("owner1"));
    const next = { autonomy: "trial", maxRunning: "2", defaultHarness: "codex", defaultModel: "gpt-6.2-sol", requireBugbot: "on" };
    expect(await saveRepoPolicy({ kind: "idle" }, await formOf(next))).toMatchObject({ kind: "saved" });
    expect(asked).toEqual(["change_settings", "change_settings"]);
    expect(await policy()).toEqual({ autonomy: "trial", maxRunning: 2, defaultHarness: "codex", defaultModel: "gpt-6.2-sol", requireBugbot: true, defaultBranch: "main" });
    expect(await facts()).toHaveLength(2);
    expect(kicked.filter((key) => key.startsWith(`advanceJob:${held.job}:intent:`)), "the waiting job is kicked once the cap rises").toHaveLength(1);
  });

  test("a checked Bugbot toggle requires the review, and an unchecked one, which the form leaves out, lifts it", async () => {
    expect(await saveRepoPolicy({ kind: "idle" }, await formOf({ requireBugbot: "on" }))).toMatchObject({ kind: "saved" });
    expect((await policy())?.requireBugbot).toBe(true);
    expect(await saveRepoPolicy({ kind: "idle" }, await formOf({}))).toMatchObject({ kind: "saved" });
    expect(await policy()).toEqual(DEFAULT_REPO_POLICY);
    expect((await facts()).map((row) => (row.payload as { changes: unknown }).changes)).toEqual([{ require_bugbot: { from: false, to: true } }, { require_bugbot: { from: true, to: false } }]);
  });

  test("a resubmit of the same request writes nothing more, and a save that changes nothing says so", async () => {
    const form = await formOf({ autonomy: "off" });
    expect(await saveRepoPolicy({ kind: "idle" }, form)).toMatchObject({ kind: "saved" });
    expect(await saveRepoPolicy({ kind: "idle" }, form)).toMatchObject({ kind: "saved" });
    expect(await saveRepoPolicy({ kind: "idle" }, await formOf({ autonomy: "off" }))).toMatchObject({ kind: "unchanged" });
    expect(await facts()).toHaveLength(1);
  });

  test.each([
    [{ defaultHarness: "claude", defaultModel: "gpt-6.2-sol" }, { message: "That harness does not offer this model. Pick one from the list.", field: "defaultModel" }],
    [{ maxRunning: "0" }, { message: "At least one job must be able to run.", field: "maxRunning" }],
    [{ maxRunning: "lots" }, { message: "Enter a whole number of jobs.", field: "maxRunning" }],
    [{ defaultHarness: "gemini" }, { message: "Pick a harness.", field: "defaultHarness" }],
    [{ defaultHarness: "codex" }, { message: "Codex is not connected, so jobs from issues would fail on it. Connect it under Harnesses, or pick another harness.", field: "defaultHarness" }],
    [{ repo: "acme/unknown" }, { message: "acme/unknown is not registered, so nothing changed." }],
  ] as const)("refuses %p with a reason and writes nothing", async (fields, refusal) => {
    expect(await saveRepoPolicy({ kind: "idle" }, await formOf({ autonomy: "trial", ...fields }))).toEqual({ kind: "error", ...refusal });
    expect(await policy()).toEqual(DEFAULT_REPO_POLICY);
    expect(await facts()).toEqual([]);
  });

  test("a save from a tab that missed another tab's policy change is refused as stale and writes nothing", async () => {
    const tabB = await loaded();
    expect(await saveRepoPolicy({ kind: "idle" }, await formOf({ autonomy: "off" })), "tab A turns auto-merge off").toMatchObject({ kind: "saved" });
    expect(await saveRepoPolicy({ kind: "idle" }, await formOf({ autonomy: "auto", maxRunning: "9", revision: tabB })), "tab B still shows Auto").toEqual({ kind: "stale" });
    expect(await policy()).toEqual({ ...DEFAULT_REPO_POLICY, autonomy: "off" });
    expect(await facts()).toHaveLength(1);
    expect(await saveRepoPolicy({ kind: "idle" }, await formOf({ autonomy: "off", maxRunning: "9" })), "after a reload tab B's save applies").toMatchObject({ kind: "saved" });
    expect(await policy()).toEqual({ ...DEFAULT_REPO_POLICY, autonomy: "off", maxRunning: 9 });
  });

  test("a save returns the policy and revision it wrote, so a cap typed as \" 3\" or \"03\" saves, and the next save based on that revision is not stale", async () => {
    const first = await saveRepoPolicy({ kind: "idle" }, await formOf({ maxRunning: " 3" }));
    expect(first).toEqual({ kind: "saved", policy: { ...DEFAULT_REPO_POLICY, maxRunning: 3 }, revision: 1 });
    const next = await formOf({ maxRunning: "04" });
    next.set("revision", String(first.kind === "saved" ? first.revision : -1));
    expect(await saveRepoPolicy({ kind: "idle" }, next)).toEqual({ kind: "saved", policy: { ...DEFAULT_REPO_POLICY, maxRunning: 4 }, revision: 2 });
  });

  test("a form without the revision it loaded is refused as incomplete", async () => {
    const form = await formOf({ autonomy: "off" });
    form.delete("revision");
    expect(await saveRepoPolicy({ kind: "idle" }, form)).toEqual({ kind: "error", message: "The policy form is incomplete. Reload the page." });
    expect(await facts()).toEqual([]);
  });

  const recipeReads = () => kicked.filter((key) => key.startsWith("syncRepo:"));

  test("a new default branch that GitHub has is saved, and the recipe is read again on it", async () => {
    github.pushAsHuman(REPO, "develop", { "README.md": "develop\n" });
    await recordRecipeRead(database!.db, REPO, { branch: "main", mainSha: "f".repeat(40) }, { kind: "ok", recipe: { setup: ["true"], checks: {} } }, new Date(), "a".repeat(64));
    const form = await formOf({ defaultBranch: " develop " });
    expect(await saveRepoPolicy({ kind: "idle" }, form)).toMatchObject({ kind: "saved", policy: { defaultBranch: "develop" } });
    expect((await facts()).map((row) => (row.payload as { changes: unknown }).changes)).toEqual([{ default_branch: { from: "main", to: "develop" } }]);
    expect(recipeReads()).toEqual([`syncRepo:${REPO}:request:${String(form.get("requestId"))}`]);

    kicked.length = 0;
    const reads = github.calls.length;
    expect(await saveRepoPolicy({ kind: "idle" }, await formOf({ autonomy: "off", defaultBranch: "main" }))).toMatchObject({ kind: "saved" });
    expect(recipeReads(), "the recipe on file is main's already").toEqual([]);
    expect(github.calls.length).toBeGreaterThan(reads);
  });

  test("a save that keeps the branch asks GitHub nothing", async () => {
    reader = null;
    expect(await saveRepoPolicy({ kind: "idle" }, await formOf({ autonomy: "off" }))).toMatchObject({ kind: "saved" });
  });

  test("a branch GitHub does not have, or could not be asked about, is refused beside its field and writes nothing", async () => {
    const save = async (defaultBranch: string) => saveRepoPolicy({ kind: "idle" }, await formOf({ defaultBranch }));
    expect(await save("develop")).toEqual({ kind: "error", field: "defaultBranch", message: "acme/policy has no branch develop that the GitHub App can read. Create it on GitHub first." });
    expect(await save("factory/x")).toEqual({ kind: "error", field: "defaultBranch", message: "The factory pushes its own work to factory/ branches. Pick another branch." });
    expect(await save("")).toEqual({ kind: "error", field: "defaultBranch", message: "Name a branch, such as main." });
    reader = null;
    expect(await save("develop")).toMatchObject({ kind: "error", field: "defaultBranch", message: expect.stringContaining("No GitHub App is stored") });
    reader = { ...prReader({ appId: github.appId, privateKey: github.privateKey }, github.fetch), branchHead: async () => Promise.reject(new Error("socket hang up")) };
    expect(await save("develop")).toMatchObject({ kind: "error", field: "defaultBranch", message: expect.stringContaining("GitHub did not answer") });
    expect(await policy()).toEqual(DEFAULT_REPO_POLICY);
    expect(await facts()).toEqual([]);
  });

  test("a member is refused with a 404 before anything is read or written", async () => {
    role = "member";
    await expect(saveRepoPolicy({ kind: "idle" }, await formOf({ autonomy: "off" }))).rejects.toMatchObject({ digest: expect.stringContaining("404") });
    expect(asked).toEqual(["change_settings"]);
    expect(await policy()).toEqual(DEFAULT_REPO_POLICY);
    expect(await facts()).toEqual([]);
  });
});
