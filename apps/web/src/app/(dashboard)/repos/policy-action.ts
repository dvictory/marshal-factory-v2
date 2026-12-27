"use server";

import { type JobId, RepoFullName, RepoPolicy } from "@factory/core";
import { jobsAwaitingMerge, jobsWaitingForSlot, kickJobs, listRepos, loadRepoRecipe, loadSettings, setRepoPolicy } from "@factory/db";
import { GitHubError } from "@factory/github";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requireCan } from "../../../principal";
import { db, tasks } from "../../../services";
import { storedReader } from "../../../github/app";
import { harnessConnected, unconnectedDefault } from "../../../jobs/start-job";
import { startRecipeRead } from "./recipe-read";
import { REPOS_PATH } from "./result";

export type RepoPolicyField = "autonomy" | "maxRunning" | "defaultHarness" | "defaultModel" | "requireBugbot" | "defaultBranch";
/**
 * `stale`: the policy changed in another tab since this form loaded, so this save would undo that change. `saved` and
 * `unchanged` carry the policy as it now stands and its revision, read under the save's lock, which the form adopts.
 * `field` names the input a refusal is about.
 */
export type RepoPolicyState =
  | { kind: "idle" }
  | { kind: "saved" | "unchanged"; policy: RepoPolicy; revision: number }
  | { kind: "stale" }
  | { kind: "error"; message: string; field?: RepoPolicyField };

const PolicyForm = z.object({ repo: RepoFullName, requestId: z.uuid(), revision: z.string().regex(/^\d+$/).transform(Number) });

const policyOf = (form: FormData) =>
  RepoPolicy.safeParse({
    autonomy: form.get("autonomy"),
    maxRunning: form.get("maxRunning") ? Number(form.get("maxRunning")) : null,
    defaultHarness: form.get("defaultHarness") || null,
    defaultModel: form.get("defaultModel") || null,
    requireBugbot: form.get("requireBugbot") === "on",
    defaultBranch: String(form.get("defaultBranch") ?? "").trim(),
  });

/** A raised cap frees slots, and a changed autonomy or Bugbot requirement changes the merge decision of the repo's open pull requests. */
async function kickAffected(repo: RepoFullName, requestId: string): Promise<void> {
  try {
    const { maxRunning } = await loadSettings(db().db);
    const jobs: JobId[] = [...(await jobsWaitingForSlot(db().db, maxRunning)), ...(await jobsAwaitingMerge(db().db, repo))];
    await kickJobs(await tasks(), jobs, { cause: "intent", id: requestId });
  } catch (error) {
    console.error(JSON.stringify({ level: "warn", component: "web", msg: "could not kick the jobs the repo policy affects", repo, error: String(error) }));
  }
}

/** Why jobs could not work from the branch, or null when GitHub has it. */
async function branchIssue(repo: RepoFullName, branch: string): Promise<string | null> {
  try {
    const reader = await storedReader();
    if (!reader) return "No GitHub App is stored, so the factory cannot check the branch. Nothing was saved.";
    await reader.branchHead(repo, branch);
    return null;
  } catch (error) {
    if (error instanceof GitHubError && error.status === 404) return `${repo} has no branch ${branch} that the GitHub App can read. Create it on GitHub first.`;
    console.error(JSON.stringify({ level: "warn", component: "web", msg: "could not check a default branch", repo, error: String(error) }));
    return "GitHub did not answer, so the branch was not checked and nothing was saved. Try again in a minute.";
  }
}

/** Once the default moved, the recipe on file is from another branch, or there is none. A read that does not start now is started by reconcile. */
async function rereadRecipe(repo: RepoFullName, branch: string, requestId: string): Promise<void> {
  const read = await loadRepoRecipe(db().db, repo);
  if (read?.branch !== branch) await startRecipeRead(repo, requestId);
}

export async function saveRepoPolicy(_previous: RepoPolicyState, form: FormData): Promise<RepoPolicyState> {
  const owner = await requireCan("change_settings");
  const ids = PolicyForm.safeParse({ repo: form.get("repo"), requestId: form.get("requestId"), revision: form.get("revision") });
  if (!ids.success) return { kind: "error", message: "The policy form is incomplete. Reload the page." };
  const next = policyOf(form);
  if (!next.success) {
    const issue = next.error.issues[0];
    return { kind: "error", message: issue?.message ?? "That policy is not valid.", field: issue?.path[0] as RepoPolicyField | undefined };
  }
  const { repo, requestId, revision } = ids.data;
  const harness = next.data.defaultHarness;
  const current = (await listRepos(db().db)).find((row) => row.fullName === repo)?.policy ?? null;
  if (harness !== null && harness !== current?.defaultHarness && !(await harnessConnected(db().db, harness))) return { kind: "error", message: unconnectedDefault(harness), field: "defaultHarness" };
  if (current && next.data.defaultBranch !== current.defaultBranch) {
    const issue = await branchIssue(repo, next.data.defaultBranch);
    if (issue) return { kind: "error", message: issue, field: "defaultBranch" };
  }
  const result = await setRepoPolicy(db().db, { repo, next: next.data, by: owner.actor, requestId, basedOn: revision });
  if (result.kind === "not_registered") return { kind: "error", message: `${repo} is not registered, so nothing changed.` };
  if (result.kind === "stale") return { kind: "stale" };
  if (result.kind === "unchanged") return { kind: "unchanged", policy: result.policy, revision: result.revision };
  revalidatePath(REPOS_PATH);
  revalidatePath("/");
  await kickAffected(repo, requestId);
  await rereadRecipe(repo, result.policy.defaultBranch, requestId);
  return { kind: "saved", policy: result.policy, revision: result.revision };
}
