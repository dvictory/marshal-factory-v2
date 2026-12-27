import { AS_FACTORY, FACTORY_ACTOR, type JobId, onboardingStepOf, type Recipe, RECIPE_PATH, type RecipeRead, recipeRead, RepoFullName, truncatedWarmFiles, warmFileLines } from "@factory/core";
import { ClaimSuperseded, type Db, loadSettings, loadRepoRecipe, loadWarmTarget, newestOnboardingJob, noRecipeReadHolds, recordRecipeRead, repoDefaultBranch, submitIntent, type Tx, warmFilesDigest } from "@factory/db";
import type { PrReader } from "@factory/github";
import { intake, uuidOf } from "@factory/sources";
import { z } from "zod";
import { Refused } from "../failure";
import { ensureWarmBuild, type WarmStart, type WarmStartDeps } from "../warm/build-warm-snapshot";

export const SyncRepoInput = z.strictObject({ repo: RepoFullName });
export type SyncRepoInput = z.infer<typeof SyncRepoInput>;

export interface SyncRepoDeps extends WarmStartDeps {
  db: Db;
  prReader: () => Promise<PrReader | null>;
  clock: () => Date;
}

export type SyncRepoResult = { read: RecipeRead["kind"]; branch: string; mainSha: string; recorded: boolean; warm: WarmStart | null; onboarding: JobId | null };

/**
 * Reads RECIPE_PATH and the warm key's files at the sha the repo's default branch points at now, records what it found, and
 * starts a warm snapshot build when that warm key has none, or the onboarding job that writes the recipe when the branch has
 * none. A recipe that lands there by other means stops a live onboarding job. It reads the branch, not the sha a push named,
 * so runs that finish out of order still settle on its newest head.
 */
export async function syncRepo(deps: SyncRepoDeps, { repo }: SyncRepoInput): Promise<SyncRepoResult> {
  const branch = await repoDefaultBranch(deps.db, repo);
  if (branch === null) throw new Refused(`${repo} is not registered`);
  const reader = await deps.prReader();
  if (!reader) throw new Refused("no GitHub App is set up");
  const resolvedAt = deps.clock();
  const mainSha = await reader.branchHead(repo, branch);
  const read = recipeRead(await reader.readFile(repo, RECIPE_PATH, mainSha));
  const kept = await keptRecipe(deps.db, repo, read);
  const warmFiles = kept ? await warmFilesAt(reader, repo, mainSha, kept) : null;
  const { recorded } = await recordRecipeRead(deps.db, repo, { branch, mainSha }, read, resolvedAt, warmFiles);
  const target = recorded ? await loadWarmTarget(deps.db, repo) : null;
  const warm = target ? await ensureWarmBuild(deps, target, resolvedAt) : null;
  const onboarding = recorded ? await advanceOnboarding(deps, repo, read.kind, resolvedAt) : null;
  return { read: read.kind, branch, mainSha, recorded, warm, onboarding };
}

/** Returns the onboarding job this read filed. The claim holds only while this read is still the newest, so a newer read that found the recipe never races a job in. A stop goes through the intent path, keyed by the attempt, so a repeat read converges. */
async function advanceOnboarding(deps: SyncRepoDeps, repo: RepoFullName, read: RecipeRead["kind"], readAt: Date): Promise<JobId | null> {
  const step = onboardingStepOf(repo, read, await newestOnboardingJob(deps.db, repo), readAt);
  if (!step) return null;
  const tasks = async () => deps.tasks;
  if (step.kind === "stop") {
    await submitIntent(deps.db, tasks, AS_FACTORY, step.job, { kind: "stop", requestId: uuidOf("recipe_landed", step.job, step.attempt), reason: "recipe_landed" });
    return null;
  }
  const holds = (tx: Tx) => noRecipeReadHolds(tx, repo, readAt);
  const result = await intake({ db: deps.db, tasks, settings: await loadSettings(deps.db) }, { source: "onboarding", ...step.draft, repo, by: FACTORY_ACTOR, holds }).catch((error: unknown) => {
    if (error instanceof ClaimSuperseded) return null;
    throw error;
  });
  return result?.kind === "claimed" ? result.claimed.job : null;
}

/** The recipe the row keeps after this read: the new one, the last good one past an invalid file, or none. */
async function keptRecipe(db: Db, repo: RepoFullName, read: RecipeRead): Promise<Recipe | null> {
  if (read.kind === "ok") return read.recipe;
  if (read.kind === "none") return null;
  return (await loadRepoRecipe(db, repo))?.recipe?.recipe ?? null;
}

async function warmFilesAt(reader: PrReader, repo: RepoFullName, mainSha: string, recipe: Recipe): Promise<string> {
  const tree = await reader.treeFiles(repo, mainSha);
  return tree.truncated ? truncatedWarmFiles(mainSha) : warmFilesDigest(warmFileLines(recipe, tree.files));
}
