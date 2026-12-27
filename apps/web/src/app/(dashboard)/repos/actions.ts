"use server";

import { actorOf, BranchName, DEFAULT_BRANCH, NEW_SECRET_NAME_MAX, RepoFullName, reservedEnvName, SecretName, SecretValue, warmRebuildKey } from "@factory/core";
import { addRepo, deleteRepoSecret, isRegisteredRepo, listRepoSecrets, loadRepoRecipe, loadWarmTarget, saveRepoSecret, setRepoEnabled, setRepoSecretChecks } from "@factory/db";
import type { ReachableRepo } from "@factory/github";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { requireCan } from "../../../principal";
import { db, sealingKey, tasks } from "../../../services";
import { reachableRepos, sameRepo } from "./reach";
import { startRecipeRead } from "./recipe-read";
import { REPOS_PATH, resultPath, SECRET_REFUSALS, SECRET_RESULTS } from "./result";

/**
 * A save answers as form state, never by navigating, so the owner keeps their place on the page. A refused save names
 * the field it is about, so the form marks it and keeps both typed values.
 */
export type SecretState = { kind: "idle" } | { kind: "saved"; message: string } | { kind: "error"; message: string; field?: "name" | "value" };
export type DeleteSecretState = { kind: "idle" } | { kind: "deleted"; message: string } | { kind: "error"; message: string };
/** `checks` is what the secret stands at after the request, so the switch shows the stored state, not the click. */
export type SecretChecksState = { kind: "idle" } | { kind: "changed"; message: string; checks: boolean } | { kind: "error"; message: string };

/** The form names a repo; only GitHub's live answer says the App reaches it. Returns the repo as GitHub names it. */
async function reached(repo: RepoFullName): Promise<ReachableRepo> {
  const reach = await reachableRepos();
  if (reach.kind !== "listed") redirect(resultPath(reach.kind, repo));
  const found = reach.repos.find((candidate) => sameRepo(candidate.fullName, repo));
  if (!found) redirect(resultPath("not_reachable", repo));
  return found;
}

const RepoForm = z.object({ repo: RepoFullName, requestId: z.uuid() });

export async function addRepository(form: FormData): Promise<void> {
  const owner = await requireCan("change_settings");
  const parsed = RepoForm.safeParse({ repo: form.get("repo"), requestId: form.get("requestId") });
  if (!parsed.success) redirect(REPOS_PATH);
  const { fullName: name, defaultBranch } = await reached(parsed.data.repo);
  // A name the factory cannot work from leaves the repo on the factory's own default, which the owner changes in its policy.
  await addRepo(db().db, { repo: name, by: actorOf(owner.id), requestId: parsed.data.requestId }, BranchName.catch(DEFAULT_BRANCH).parse(defaultBranch));
  // A read that does not start now is started by reconcile, which reads every enabled repo never read.
  await startRecipeRead(name, parsed.data.requestId);
  redirect(resultPath("added", name));
}

export async function refreshRecipe(form: FormData): Promise<void> {
  await requireCan("change_settings");
  const parsed = RepoForm.safeParse({ repo: form.get("repo"), requestId: form.get("requestId") });
  if (!parsed.success) redirect(REPOS_PATH);
  const { repo, requestId } = parsed.data;
  if (!(await isRegisteredRepo(db().db, repo))) redirect(resultPath("not_registered", repo));
  // The card counts the read as landed once a read newer than the one recorded now is, whatever the clocks say.
  const after = (await loadRepoRecipe(db().db, repo))?.readAt.getTime() ?? 0;
  if (!(await startRecipeRead(repo, requestId))) redirect(resultPath("recipe_not_started", repo));
  redirect(`${resultPath("recipe_reading", repo)}&after=${after}&since=${Date.now()}`);
}

/** Starts a build of the repo's warm snapshot from its last recipe read, even over a ready one or past three failures. */
export async function rebuildWarmSnapshot(form: FormData): Promise<void> {
  await requireCan("change_settings");
  const parsed = RepoForm.safeParse({ repo: form.get("repo"), requestId: form.get("requestId") });
  if (!parsed.success) redirect(REPOS_PATH);
  const { repo, requestId } = parsed.data;
  if (!(await isRegisteredRepo(db().db, repo))) redirect(resultPath("not_registered", repo));
  if (!(await loadWarmTarget(db().db, repo))) redirect(resultPath("warm_no_recipe", repo));
  try {
    await (await tasks()).start("buildWarmSnapshot", [{ repo, rebuild: true }], warmRebuildKey(requestId));
  } catch (error) {
    console.error(JSON.stringify({ level: "warn", component: "web", msg: "buildWarmSnapshot did not start", repo, error: String(error) }));
    redirect(resultPath("warm_not_started", repo));
  }
  redirect(resultPath("warm_rebuilding", repo));
}

/**
 * Seals the value before anything else sees it, and answers with a note that names the secret but never holds its value.
 * A recipe that lists env names takes only those, since setup passes on no other.
 */
export async function saveSecret(_previous: SecretState, form: FormData): Promise<SecretState> {
  const owner = await requireCan("change_settings");
  const repo = RepoFullName.safeParse(form.get("repo"));
  const requestId = z.uuid().safeParse(form.get("requestId"));
  if (!repo.success || !requestId.success) return { kind: "error", message: "The secret form is incomplete. Reload the page." };
  const refuse = (reason: keyof typeof SECRET_REFUSALS, field: "name" | "value", name = ""): SecretState => ({ kind: "error", message: SECRET_REFUSALS[reason](repo.data, name), field });
  const name = SecretName.safeParse(form.get("name"));
  if (!name.success) return refuse("bad_name", "name");
  // The rules for a name apply to new secrets only: one saved before them can still be updated, and deleted.
  const known = (await listRepoSecrets(db().db)).some((secret) => secret.repo === repo.data && secret.name === name.data);
  if (!known && reservedEnvName(name.data)) return refuse("reserved_name", "name", name.data);
  if (!known && name.data.length > NEW_SECRET_NAME_MAX) return refuse("long_name", "name");
  const value = SecretValue.safeParse(form.get("value"));
  if (!value.success) return refuse("bad_value", "value");
  if (!(await isRegisteredRepo(db().db, repo.data))) return { kind: "error", message: SECRET_RESULTS.not_registered(repo.data) };
  const listed = (await loadRepoRecipe(db().db, repo.data))?.recipe?.recipe.env ?? [];
  if (listed.length > 0 && !listed.some((env) => env.name === name.data)) return refuse("not_in_recipe", "name", name.data);
  await saveRepoSecret(db().db, sealingKey(), { repo: repo.data, name: name.data, value: value.data, by: actorOf(owner.id), requestId: requestId.data });
  revalidatePath(REPOS_PATH);
  return { kind: "saved", message: SECRET_RESULTS.saved(repo.data, name.data) };
}

export async function deleteSecret(_previous: DeleteSecretState, form: FormData): Promise<DeleteSecretState> {
  const owner = await requireCan("change_settings");
  const repo = RepoFullName.safeParse(form.get("repo"));
  const name = SecretName.safeParse(form.get("name"));
  const requestId = z.uuid().safeParse(form.get("requestId"));
  if (!repo.success || !name.success || !requestId.success) return { kind: "error", message: "The delete form is incomplete. Reload the page." };
  const result = await deleteRepoSecret(db().db, { repo: repo.data, name: name.data, by: actorOf(owner.id), requestId: requestId.data });
  if (result === "not_found") return { kind: "error", message: SECRET_RESULTS.not_found(repo.data, name.data) };
  revalidatePath(REPOS_PATH);
  return { kind: "deleted", message: SECRET_RESULTS.deleted(repo.data, name.data) };
}

/** Lets the recipe's checks, which run the agent's code, read one saved secret, or takes that back. */
export async function setSecretChecks(_previous: SecretChecksState, form: FormData): Promise<SecretChecksState> {
  const owner = await requireCan("change_settings");
  const repo = RepoFullName.safeParse(form.get("repo"));
  const name = SecretName.safeParse(form.get("name"));
  const requestId = z.uuid().safeParse(form.get("requestId"));
  const checks = form.get("checks");
  if (!repo.success || !name.success || !requestId.success || (checks !== "true" && checks !== "false")) return { kind: "error", message: "The checks form is incomplete. Reload the page." };
  const result = await setRepoSecretChecks(db().db, { repo: repo.data, name: name.data, by: actorOf(owner.id), requestId: requestId.data }, checks === "true");
  if (result === "not_found") return { kind: "error", message: SECRET_RESULTS.not_found(repo.data, name.data) };
  revalidatePath(REPOS_PATH);
  const on = checks === "true";
  return { kind: "changed", checks: on, message: on ? SECRET_RESULTS.checks_on(repo.data, name.data) : SECRET_RESULTS.checks_off(repo.data, name.data) };
}

export async function setRepositoryEnabled(form: FormData): Promise<void> {
  const owner = await requireCan("change_settings");
  const parsed = RepoForm.safeParse({ repo: form.get("repo"), requestId: form.get("requestId") });
  const enabled = form.get("enabled");
  if (!parsed.success || (enabled !== "true" && enabled !== "false")) redirect(REPOS_PATH);
  const { repo, requestId } = parsed.data;
  if (enabled === "true") await reached(repo);
  const result = await setRepoEnabled(db().db, { repo, by: actorOf(owner.id), requestId }, enabled === "true");
  redirect(resultPath(result === "not_registered" ? "not_registered" : enabled === "true" ? "enabled" : "disabled", repo));
}
