import { AttemptNumber, JobId, purposeOf, RECIPE_PATH, recipeChangeProblem, type RecipeChangeScope, type TaskAttempt, type TaskStarter, TurnId } from "@factory/core";
import { type Db, kickJob, loadPrHandoff, type PrHandoff, type PrResult, type PrSettled, recordPrHead, recordPrResult, Superseded } from "@factory/db";
import { driverHost, type DriverHostOptions, type HandedSecret, handedSecretsOf } from "@factory/driver/host";
import { GitHubError, type PrOutcome, type PrReader, type PullRequests, type ScreenshotsInput } from "@factory/github";
import type { SandboxClient } from "@factory/sandbox";
import { z } from "zod";
import { classify } from "../failure";

export const OpenPrInput = z.strictObject({
  job: JobId,
  attempt: AttemptNumber,
  turn_id: TurnId,
  request_seq: z.number().int().positive().nullable(),
});
export type OpenPrInput = z.infer<typeof OpenPrInput>;

export const PR_CRASH_POINTS = ["after-changes", "after-screenshots", "after-push"] as const;
export type PrCrashPoint = (typeof PR_CRASH_POINTS)[number];

export interface PrDeps {
  db: Db;
  tasks: TaskStarter;
  sandboxes: SandboxClient;
  driver: DriverHostOptions;
  pullRequests: (turn: TurnId, handed: readonly HandedSecret[]) => Promise<PullRequests | null>;
  prReader: () => Promise<PrReader | null>;
  crash: (point: PrCrashPoint) => void | Promise<void>;
  log: (msg: string, fields?: Record<string, unknown>) => void;
}

export type OpenPrRun = PrResult | { kind: "already"; settled: PrSettled } | { kind: "superseded" };

export async function openPr(deps: PrDeps, input: OpenPrInput, attempt: TaskAttempt): Promise<OpenPrRun> {
  const handoff = await loadPrHandoff(deps.db, { job: input.job, attempt: input.attempt, turn: input.turn_id, requestSeq: input.request_seq });
  if (handoff.settled) return { kind: "already", settled: handoff.settled };
  const superseded = (): OpenPrRun => {
    deps.log("openPr refused: a later turn was requested", { turn: input.turn_id, run: attempt.runId });
    return { kind: "superseded" };
  };
  if (handoff.superseded) return superseded();
  const settle = async (result: PrResult): Promise<OpenPrRun> => {
    try {
      await recordPrResult(deps.db, handoff, result, attempt.runId);
    } catch (error) {
      if (error instanceof Superseded) return superseded();
      throw error;
    }
    deps.log("openPr settled", { turn: input.turn_id, result: result.kind, ...(result.kind === "failed" ? { reason: result.reason } : {}) });
    await kickJob(deps.tasks, input.job, { cause: "pr", id: `${input.turn_id}:${attempt.runId}` });
    return result;
  };
  let result: PrResult;
  try {
    result = await attemptPr(deps, handoff, attempt.last);
  } catch (error) {
    if (error instanceof Superseded) return superseded();
    const failure = classify(error);
    deps.log("openPr failed", { turn: input.turn_id, run: attempt.runId, failure: failure.kind, lastAttempt: attempt.last, detail: failure.detail });
    if (failure.kind === "transient" && !attempt.last) throw error;
    const failed = await settle({ kind: "failed", reason: "open_failed", detail: failure.detail });
    if (failure.kind === "transient") throw error;
    return failed;
  }
  return settle(result);
}

async function attemptPr(deps: PrDeps, handoff: PrHandoff, lastAttempt: boolean): Promise<PrResult> {
  if (handoff.mode === "scratch") return { kind: "failed", reason: "scratch_workspace", detail: `base ${handoff.base.sha.slice(0, 7)} lives only in the sandbox` };

  if (handoff.prNumber !== null) {
    const reader = await deps.prReader();
    if (!reader) return { kind: "failed", reason: "no_github_app", detail: "create the App from GitHub App setup" };
    const state = await reader.pull(handoff.repo, handoff.prNumber).then(
      (pull) => pull.state,
      (error: unknown) => {
        if (error instanceof GitHubError && error.status === 404 && error.path.endsWith(`/pulls/${handoff.prNumber}`)) return "gone";
        throw error;
      },
    );
    if (state !== "open") return { kind: "failed", reason: "pr_gone", detail: `PR #${handoff.prNumber} is ${state} on GitHub` };
  }
  const host = driverHost(deps.sandboxes, handoff.sandboxId, deps.driver);
  const { set: changes, containsBase } = await host.changes(handoff.turn, handoff.base.sha);
  await deps.crash("after-changes");
  if (handoff.baseRefreshed && !containsBase) {
    return { kind: "failed", reason: "base_not_merged", detail: `the checkout's HEAD does not contain ${handoff.base.branch} at ${handoff.base.sha.slice(0, 12)}, which the factory fetched` };
  }
  if (changes.files.length === 0 && !changes.truncated) return { kind: "empty" };
  const scope = await recipeChangeScope(deps, handoff);
  if (!scope) return { kind: "failed", reason: "no_github_app", detail: "create the App from GitHub App setup" };
  const recipeProblem = recipeChangeProblem(changes, scope);
  if (recipeProblem) return { kind: "failed", reason: "invalid_recipe", detail: recipeProblem };
  const readout = handoff.claimedScreenshots ? await host.screenshots(handoff.turn, handoff.claimedScreenshots.claims) : null;
  // An earlier attempt may have opened the PR with these screenshots before it crashed, so a failed read retries rather than record them unreadable.
  if (handoff.claimedScreenshots && readout === null && !lastAttempt) throw new Error(`the sandbox handed back no screenshots for ${handoff.turn}`);
  const screenshots: ScreenshotsInput | undefined = handoff.claimedScreenshots ? { turn: handoff.turn, ...handoff.claimedScreenshots, readout } : undefined;
  await deps.crash("after-screenshots");

  const inputs = await Promise.all(handoff.attemptTurns.map((turn) => host.input(turn)));
  const pulls = await deps.pullRequests(handoff.turn, inputs.flatMap((input) => (input ? handedSecretsOf(input) : [])));
  if (!pulls) return { kind: "failed", reason: "no_github_app", detail: "create the App from GitHub App setup" };
  let outcome: PrOutcome;
  try {
    const heads = { baseOfOwned: handoff.baseOfOwnedHead, bases: handoff.bases, record: (sha: string) => recordPrHead(deps.db, handoff, sha) };
    outcome = await pulls.openOrUpdate({ repo: handoff.repo, base: handoff.base, head: handoff.head, ...handoff.text }, changes, heads, screenshots);
  } catch (error) {
    if (error instanceof GitHubError && error.status === 404 && error.path.endsWith("/installation")) {
      return { kind: "failed", reason: "not_installed", detail: `install the App on ${handoff.repo}` };
    }
    throw error;
  }
  if (outcome.kind === "refused") return outcome.reason === "empty" ? { kind: "empty" } : { kind: "failed", reason: outcome.reason, detail: outcome.detail };
  await deps.crash("after-push");
  return { kind: "opened", number: outcome.number, url: outcome.url, headSha: outcome.headSha, ...(outcome.evidence ? { evidence: outcome.evidence } : {}) };
}

/** An onboarding change must add the recipe, so the gate reads whether the base the change was made on already has one. */
async function recipeChangeScope(deps: PrDeps, handoff: PrHandoff): Promise<RecipeChangeScope | null> {
  if (purposeOf(handoff.job) === "work") return { purpose: "work" };
  const reader = await deps.prReader();
  return reader ? { purpose: "onboarding", baseHasRecipe: (await reader.readFile(handoff.repo, RECIPE_PATH, handoff.base.sha)) !== null } : null;
}
