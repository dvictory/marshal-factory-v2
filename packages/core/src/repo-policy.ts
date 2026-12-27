import { z } from "zod";
import { BranchName, DEFAULT_BRANCH } from "./branch";
import { HARNESS_IDS, harnessLabel, type JobHarness, modelLabel, offersModel } from "./harness";
import { type Autonomy, autonomySchema } from "./merge-decision";
import { MaxRunning, MODEL_ID_MAX } from "./settings";

/** What the owner sets per repo on /repos. A null harness inherits the workspace default; a null cap leaves only the global one. */
export const RepoPolicy = z
  .strictObject({
    autonomy: autonomySchema,
    maxRunning: MaxRunning.nullable(),
    defaultHarness: z.enum(HARNESS_IDS, "Pick a harness.").nullable(),
    defaultModel: z.string().min(1).max(MODEL_ID_MAX).nullable(),
    requireBugbot: z.boolean(),
    defaultBranch: BranchName,
  })
  .refine((p) => (p.defaultHarness === null ? p.defaultModel === null : offersModel(p.defaultHarness, p.defaultModel)), {
    message: "That harness does not offer this model. Pick one from the list.",
    path: ["defaultModel"],
  });
export type RepoPolicy = z.infer<typeof RepoPolicy>;

export const DEFAULT_REPO_POLICY: RepoPolicy = { autonomy: "auto", maxRunning: null, defaultHarness: null, defaultModel: null, requireBugbot: false, defaultBranch: DEFAULT_BRANCH };

export const repoHarness = (p: RepoPolicy): JobHarness | null => (p.defaultHarness === null ? null : { harness: p.defaultHarness, model: p.defaultModel });

const FIELD = { autonomy: "autonomy", max_running: "maxRunning", default_harness: "defaultHarness", default_model: "defaultModel", require_bugbot: "requireBugbot", default_branch: "defaultBranch" } as const satisfies Record<string, keyof RepoPolicy>;
export type RepoPolicyName = keyof typeof FIELD;
export const REPO_POLICY_NAMES = Object.keys(FIELD) as RepoPolicyName[];

export type RepoPolicyChanges = { [K in RepoPolicyName]?: { from: RepoPolicy[(typeof FIELD)[K]]; to: RepoPolicy[(typeof FIELD)[K]] } | undefined };

/** Only the fields that differ, keyed by their names in the `repo.policy_changed` payload. */
export function repoPolicyChanges(from: RepoPolicy, to: RepoPolicy): RepoPolicyChanges {
  const changes: Record<string, { from: unknown; to: unknown }> = {};
  for (const name of REPO_POLICY_NAMES) if (from[FIELD[name]] !== to[FIELD[name]]) changes[name] = { from: from[FIELD[name]], to: to[FIELD[name]] };
  return changes as RepoPolicyChanges;
}

export const AUTONOMY_LABEL: Record<Autonomy, string> = { off: "Off", trial: "Trial", auto: "Auto" };

const LABEL: Record<RepoPolicyName, string> = { autonomy: "Autonomy", max_running: "Max running jobs", default_harness: "Default harness", default_model: "Default model", require_bugbot: "Require Bugbot review", default_branch: "Default branch" };

const shown = (name: RepoPolicyName, value: string | number | boolean | null): string => {
  if (typeof value === "boolean") return value ? "On" : "Off";
  if (name === "autonomy") return AUTONOMY_LABEL[value as Autonomy] ?? String(value);
  if (name === "default_branch") return String(value);
  if (name === "max_running") return value === null ? "No repo cap" : String(value);
  if (name === "default_harness") return value === null ? "Workspace default" : harnessLabel(String(value));
  return value === null ? "Harness default" : modelLabel(String(value));
};

/** One line for the activity log, such as `Autonomy: Auto → Trial; Max running jobs: No repo cap → 1`. */
export const describeRepoPolicyChanges = (changes: RepoPolicyChanges): string =>
  REPO_POLICY_NAMES.flatMap((name) => {
    const change = changes[name];
    return change ? [`${LABEL[name]}: ${shown(name, change.from)} → ${shown(name, change.to)}`] : [];
  }).join("; ");
