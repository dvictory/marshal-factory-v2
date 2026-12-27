import { describe, expect, test } from "bun:test";
import { DEFAULT_REPO_POLICY, describeRepoPolicyChanges, RepoPolicy, repoHarness, repoPolicyChanges } from "./repo-policy";

describe("repo policy", () => {
  const messages = (input: unknown) => RepoPolicy.safeParse(input).error?.issues.map((i) => i.message);

  test("a model the harness does not offer, a model with no harness, and a cap out of bounds are refused", () => {
    expect(RepoPolicy.safeParse({ autonomy: "trial", maxRunning: 2, defaultHarness: "codex", defaultModel: "gpt-6.2-sol", requireBugbot: false, defaultBranch: "main" }).success).toBe(true);
    expect(RepoPolicy.safeParse(DEFAULT_REPO_POLICY).success).toBe(true);
    expect(messages({ ...DEFAULT_REPO_POLICY, defaultHarness: "codex", defaultModel: "grok-4.6" })).toEqual(["That harness does not offer this model. Pick one from the list."]);
    expect(messages({ ...DEFAULT_REPO_POLICY, defaultModel: "gpt-6.2-sol" })).toEqual(["That harness does not offer this model. Pick one from the list."]);
    expect(messages({ ...DEFAULT_REPO_POLICY, maxRunning: 0 })).toEqual(["At least one job must be able to run."]);
    expect(messages({ ...DEFAULT_REPO_POLICY, maxRunning: 51 })).toEqual(["At most 50 jobs can run at once."]);
    expect(RepoPolicy.safeParse({ ...DEFAULT_REPO_POLICY, autonomy: "yolo" }).success).toBe(false);
  });

  test("a repo with no default harness inherits, one with a harness brings its model", () => {
    expect(repoHarness(DEFAULT_REPO_POLICY)).toBeNull();
    expect(repoHarness({ ...DEFAULT_REPO_POLICY, defaultHarness: "grok", defaultModel: "grok-4.6" })).toEqual({ harness: "grok", model: "grok-4.6" });
  });

  test("repoPolicyChanges names only the fields that differ, and the activity line labels them", () => {
    expect(repoPolicyChanges(DEFAULT_REPO_POLICY, DEFAULT_REPO_POLICY)).toEqual({});
    const next = { autonomy: "trial", maxRunning: 1, defaultHarness: "codex", defaultModel: null, requireBugbot: true, defaultBranch: "develop" } as const;
    const changes = repoPolicyChanges(DEFAULT_REPO_POLICY, next);
    expect(changes).toEqual({ autonomy: { from: "auto", to: "trial" }, max_running: { from: null, to: 1 }, default_harness: { from: null, to: "codex" }, require_bugbot: { from: false, to: true }, default_branch: { from: "main", to: "develop" } });
    expect(describeRepoPolicyChanges(changes)).toBe("Autonomy: Auto → Trial; Max running jobs: No repo cap → 1; Default harness: Workspace default → Codex; Require Bugbot review: Off → On; Default branch: main → develop");
  });
});
