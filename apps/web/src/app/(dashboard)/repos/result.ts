import { NEW_SECRET_NAME_MAX, RepoFullName } from "@factory/core";

export const REPOS_PATH = "/repos";

const RESULTS = {
  added: (repo: string) => `${repo} added. New jobs can use it. Its recipe is read from its default branch in the background.`,
  recipe_reading: () => "Reading the recipe on the default branch. This card updates when it lands.",
  recipe_not_started: (repo: string) => `The recipe read for ${repo} did not start. Try again in a minute.`,
  warm_rebuilding: (repo: string) => `Rebuilding ${repo}'s warm snapshot. Jobs keep starting from the current one, or the base, until it is ready.`,
  warm_not_started: (repo: string) => `The warm snapshot build for ${repo} did not start. Try again in a minute.`,
  warm_no_recipe: (repo: string) => `${repo} has no recipe read, so there is no warm snapshot to build. Refresh recipe first.`,
  enabled: (repo: string) => `${repo} enabled.`,
  disabled: (repo: string) => `${repo} disabled. The New job form no longer offers it; jobs already running carry on.`,
  not_registered: (repo: string) => `${repo} is not registered, so nothing changed.`,
  not_reachable: (repo: string) => `The GitHub App cannot reach ${repo}, so nothing changed. Install the App on it first.`,
  no_app: (repo: string) => `No GitHub App is stored, so ${repo} was not changed.`,
  unreachable: (repo: string) => `GitHub did not answer, so ${repo} was not changed. Try again in a minute.`,
} as const satisfies Record<string, (repo: string) => string>;
export type RepoResult = keyof typeof RESULTS;

/** What a secret's save or delete did, shown in place by the form that sent it. */
export const SECRET_RESULTS = {
  saved: (repo: string, name: string) => `${name} saved for ${repo}. Jobs that start from now on get it; its value is not shown again.`,
  deleted: (repo: string, name: string) => `${name} deleted from ${repo}. Jobs that start from now on run without it.`,
  not_found: (repo: string, name: string) => `${repo} has no secret ${name}, so nothing changed.`,
  checks_on: (repo: string, name: string) => `Recipe checks of ${repo} that start from now on get ${name}. Code the agent writes can read it.`,
  checks_off: (repo: string, name: string) => `Recipe checks of ${repo} that start from now on run without ${name}. Setup before the agent starts still gets it.`,
  not_registered: (repo: string) => `${repo} is not registered, so nothing was saved.`,
} as const;

/** Why a secret was not saved. The form shows it under the field it names and keeps what the owner typed. */
export const SECRET_REFUSALS = {
  not_in_recipe: (repo: string, name: string) => `${repo}'s recipe does not list ${name}, so setup would never get it. Nothing was saved.`,
  bad_name: () => "A secret's name takes letters, digits and underscores, and does not start with a digit. Nothing was saved.",
  reserved_name: (_repo: string, name: string) => `${name} is set by setup's shell or the factory, so a secret under it would break setup. Pick another name. Nothing was saved.`,
  long_name: () => `A secret's name is at most ${NEW_SECRET_NAME_MAX} characters. Nothing was saved.`,
  bad_value: () => "A secret's value must be one line of at most 16 384 characters. Nothing was saved.",
} as const satisfies Record<string, (repo: string, name: string) => string>;

export const resultPath = (result: RepoResult, repo: RepoFullName) => `${REPOS_PATH}?result=${result}&repo=${encodeURIComponent(repo)}`;

const DONE: ReadonlySet<RepoResult> = new Set(["added", "enabled", "disabled"]);
const UNDER_WAY: ReadonlySet<RepoResult> = new Set(["recipe_reading", "warm_rebuilding"]);

/** The notice's status tint: a refusal reads as an error, never as neutral info. */
export function noticeToneOf(result: unknown): "success" | "info" | "error" {
  if (typeof result !== "string" || !Object.hasOwn(RESULTS, result)) return "info";
  return DONE.has(result as RepoResult) ? "success" : UNDER_WAY.has(result as RepoResult) ? "info" : "error";
}

export function noticeOf(result: unknown, repo: unknown): string | null {
  const name = RepoFullName.safeParse(repo);
  if (typeof result !== "string" || !Object.hasOwn(RESULTS, result) || !name.success) return null;
  return RESULTS[result as RepoResult](name.data);
}
