import { actorOf, DEFAULT_REPO_POLICY, type Recipe, recipeRead, RepoFullName } from "@factory/core";
import { randomUUID } from "node:crypto";
import { describeDb, freshDatabase, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { migrate } from "./migrate";
import { createDatabase, type Database } from "./pool";
import { listRepoRecipes, loadRepoRecipe, recipeHashOf, recordRecipeRead, unreadRecipeRepos } from "./recipes";
import { seedRepo, setRepoEnabled, setRepoPolicy } from "./repos";
import { recipes, repoRecipes, repos } from "./schema";

const repo = RepoFullName.parse("acme/app");
const good: Recipe = { setup: ["bun install"], checks: { test: "bun test" } };
const better: Recipe = { setup: ["bun install --frozen-lockfile"], checks: { test: "bun test" } };
const at = (minute: number) => new Date(Date.UTC(2026, 11, 7, 12, minute));
const ok = (recipe: Recipe) => ({ kind: "ok" as const, recipe });

describeDb("recipe reads on Postgres", () => {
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
  beforeEach(async () => {
    await pg.db.delete(repoRecipes);
    await pg.db.delete(recipes);
    await pg.db.delete(repos);
    await seedRepo(pg.db, repo);
  });

  test("a valid recipe is stored once under its hash, and the repo points at it", async () => {
    expect(await recordRecipeRead(pg.db, repo, { branch: "main", mainSha: "sha1" }, ok(good), at(0), null)).toEqual({ recorded: true });
    expect(await recordRecipeRead(pg.db, repo, { branch: "main", mainSha: "sha1" }, ok(good), at(0), null), "a retry lands on the same row").toEqual({ recorded: true });
    expect(await loadRepoRecipe(pg.db, repo)).toEqual({ repo, branch: "main", mainSha: "sha1", readAt: at(0), error: null, recipe: { hash: recipeHashOf(good), recipe: good } });
    expect(await pg.db.select().from(recipes)).toHaveLength(1);
  });

  test("the hash is sha256 of the canonical text, so key order does not change it", () => {
    const reordered = recipeRead(JSON.stringify({ checks: { test: "bun test" }, setup: ["bun install"] }));
    expect(reordered.kind === "ok" && recipeHashOf(reordered.recipe)).toBe(recipeHashOf(good));
    expect(recipeHashOf(good)).toMatch(/^[0-9a-f]{64}$/);
    expect(recipeHashOf(better)).not.toBe(recipeHashOf(good));
  });

  test("an invalid read keeps the last good recipe and records why; the next good read clears the error", async () => {
    await recordRecipeRead(pg.db, repo, { branch: "main", mainSha: "sha1" }, ok(good), at(0), null);
    await recordRecipeRead(pg.db, repo, { branch: "main", mainSha: "sha2" }, recipeRead("{"), at(1), null);
    expect(await loadRepoRecipe(pg.db, repo)).toEqual({
      repo,
      branch: "main",
      mainSha: "sha2",
      readAt: at(1),
      error: ".factory/setup.json is not valid JSON.",
      recipe: { hash: recipeHashOf(good), recipe: good },
    });
    await recordRecipeRead(pg.db, repo, { branch: "main", mainSha: "sha3" }, ok(better), at(2), null);
    expect(await loadRepoRecipe(pg.db, repo)).toMatchObject({ mainSha: "sha3", error: null, recipe: { hash: recipeHashOf(better) } });
    expect(await pg.db.select().from(recipes), "an older recipe stays, for the jobs pinned to it").toHaveLength(2);
  });

  test("an invalid first read records the error with no recipe", async () => {
    await recordRecipeRead(pg.db, repo, { branch: "main", mainSha: "sha1" }, { kind: "invalid", error: "bad" }, at(0), null);
    expect(await loadRepoRecipe(pg.db, repo)).toMatchObject({ error: "bad", recipe: null });
  });

  test("no file clears the recipe and the error", async () => {
    await recordRecipeRead(pg.db, repo, { branch: "main", mainSha: "sha1" }, ok(good), at(0), null);
    await recordRecipeRead(pg.db, repo, { branch: "main", mainSha: "sha2" }, { kind: "invalid", error: "bad" }, at(1), null);
    await recordRecipeRead(pg.db, repo, { branch: "main", mainSha: "sha3" }, recipeRead(null), at(2), null);
    expect(await loadRepoRecipe(pg.db, repo)).toEqual({ repo, branch: "main", mainSha: "sha3", readAt: at(2), error: null, recipe: null });
  });

  test("a read that resolved main before the recorded one changes nothing", async () => {
    await recordRecipeRead(pg.db, repo, { branch: "main", mainSha: "new" }, ok(better), at(5), null);
    expect(await recordRecipeRead(pg.db, repo, { branch: "main", mainSha: "old" }, ok(good), at(4), null)).toEqual({ recorded: false });
    expect(await loadRepoRecipe(pg.db, repo)).toMatchObject({ mainSha: "new", recipe: { hash: recipeHashOf(better) } });
  });

  test("a repo never read loads null, and only enabled repos without a read are unread", async () => {
    const other = RepoFullName.parse("acme/other");
    const off = RepoFullName.parse("acme/off");
    await seedRepo(pg.db, other);
    await seedRepo(pg.db, off);
    await setRepoEnabled(pg.db, { repo: off, by: actorOf("owner1"), requestId: randomUUID() }, false);
    expect(await loadRepoRecipe(pg.db, other)).toBeNull();
    expect(await unreadRecipeRepos(pg.db)).toEqual([repo, other]);
    await recordRecipeRead(pg.db, repo, { branch: "main", mainSha: "sha1" }, recipeRead(null), at(0), null);
    expect(await unreadRecipeRepos(pg.db)).toEqual([other]);
    expect((await listRepoRecipes(pg.db)).map((r) => r.repo)).toEqual([repo]);
  });

  test("a recipe read before reads recorded warm files is read again, once", async () => {
    await recordRecipeRead(pg.db, repo, { branch: "main", mainSha: "sha1" }, ok(good), at(0), null);
    expect(await unreadRecipeRepos(pg.db)).toEqual([repo]);
    await recordRecipeRead(pg.db, repo, { branch: "main", mainSha: "sha1" }, ok(good), at(1), "f".repeat(64));
    expect(await unreadRecipeRepos(pg.db)).toEqual([]);
  });

  test("once the owner moves the default branch, the recipe reads as unread until it is read there, and a late read of the old branch changes nothing", async () => {
    await recordRecipeRead(pg.db, repo, { branch: "main", mainSha: "sha1" }, ok(good), at(0), "f".repeat(64));
    expect(await unreadRecipeRepos(pg.db)).toEqual([]);
    await setRepoPolicy(pg.db, { repo, next: { ...DEFAULT_REPO_POLICY, defaultBranch: "develop" }, by: actorOf("owner1"), requestId: randomUUID() });
    expect(await unreadRecipeRepos(pg.db)).toEqual([repo]);
    expect(await recordRecipeRead(pg.db, repo, { branch: "main", mainSha: "sha2" }, ok(better), at(1), null)).toEqual({ recorded: false });
    expect(await loadRepoRecipe(pg.db, repo)).toMatchObject({ branch: "main", mainSha: "sha1" });
    expect(await recordRecipeRead(pg.db, repo, { branch: "develop", mainSha: "sha3" }, ok(better), at(2), "f".repeat(64))).toEqual({ recorded: true });
    expect(await loadRepoRecipe(pg.db, repo)).toMatchObject({ branch: "develop", mainSha: "sha3", recipe: { hash: recipeHashOf(better) } });
    expect(await unreadRecipeRepos(pg.db)).toEqual([]);
  });

  test("an unregistered repo cannot be recorded", async () => {
    await expect(recordRecipeRead(pg.db, RepoFullName.parse("acme/unknown"), { branch: "main", mainSha: "sha1" }, ok(good), at(0), null)).rejects.toThrow();
    expect(await pg.db.select().from(recipes), "the transaction leaves no orphan recipe").toHaveLength(0);
  });
});
