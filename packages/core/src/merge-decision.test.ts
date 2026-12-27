import { describe, expect, test } from "bun:test";
import type { MergeAssessment } from "./assessment";
import { AUTONOMY_LEVELS, BUGBOT_LATE, BUGBOT_PENDING, BUGBOT_WAIT_MS, CHECKS_TIMEOUT_MS, decideMerge, factBlockers, FOREIGN_HEAD, mergeGate, type MergeInput, NO_CI, ONBOARDING_REVIEW, policyReasons } from "./merge-decision";
import { RECIPE_PATH } from "./recipe";

const HEAD = "a".repeat(40);
const confident: MergeAssessment = { recommendation: "merge", interpretation: "Create hello.txt.", assumptions: [], confidence: { confident: true } };
const success: MergeInput["pr"]["checks"] = { kind: "read", value: { kind: "success", names: ["test"] } };

const input = (over: Partial<MergeInput> = {}, pr: Partial<MergeInput["pr"]> = {}): MergeInput => ({
  pr: { headSha: HEAD, draft: false, mergeable: "mergeable", checks: success, bugbot: { state: "pending" }, baseRef: "main", author: "marshal-factory[bot]", reviews: [], files: [{ path: "hello.txt", additions: 1, deletions: 0 }], filesTruncated: false, ...pr },
  baseBranch: "main",
  headOwned: true,
  assessment: confident,
  limits: [],
  refused: null,
  autonomy: "auto",
  requireBugbot: false,
  waitedMs: 60_000,
  purpose: "work",
  ...over,
});

const changesRequested = { id: 9, by: "jan", human: true, state: "changes_requested", at: "2026-11-26T10:00:00.000Z", body: "Rename it." } as const;

describe("the merge decision", () => {
  test("an unowned head, a standing changes_requested review and a pending check are fact blockers, and checks none, a round cap and no assessment are policy reasons only", () => {
    const facts = input({ headOwned: false }, { reviews: [changesRequested], checks: { kind: "read", value: { kind: "pending", names: ["test"] } } });
    expect(factBlockers(facts)).toEqual([FOREIGN_HEAD, "Checks are still running on the latest commit.", "A reviewer requested changes: jan."]);
    expect(policyReasons(facts)).toEqual([]);

    const policy = input({ assessment: null, limits: ["The CI fix loop used all 3 rounds."] }, { checks: { kind: "read", value: { kind: "none" } } });
    expect(factBlockers(policy)).toEqual([]);
    expect(policyReasons(policy)).toEqual([NO_CI, "The agent didn't report an assessment.", "The CI fix loop used all 3 rounds."]);
    expect(decideMerge(policy)).toMatchObject({ outcome: "handover", blockers: [] });
    expect(mergeGate(policy, "owner"), "the owner overrules every policy reason").toEqual([]);
    expect(mergeGate(policy, "auto")).toEqual(expect.arrayContaining([NO_CI, "The CI fix loop used all 3 rounds."]));
  });

  test("a later approval or dismissal clears a reviewer's changes request, and a bot's review never stands", () => {
    const cleared = { ...changesRequested, id: 10, state: "approved" as const, body: "" };
    expect(factBlockers(input({}, { reviews: [changesRequested, cleared] }))).toEqual([]);
    expect(factBlockers(input({}, { reviews: [changesRequested, { ...changesRequested, id: 11, state: "commented" }] })), "a comment does not clear it").toEqual(["A reviewer requested changes: jan."]);
    expect(factBlockers(input({}, { reviews: [{ ...changesRequested, by: "cursor[bot]", human: false }] }))).toEqual([]);
  });

  test("conflicts, failures, a missing grant, another base and trusted edits are fact blockers", () => {
    expect(factBlockers(input({}, { mergeable: "conflicting", checks: { kind: "read", value: { kind: "failure", failed: [{ name: "test", runId: 1 }] } } }))).toEqual([
      "The pull request conflicts with its base branch.",
      "A check failed on the latest commit.",
    ]);
    expect(factBlockers(input({}, { checks: { kind: "missing_permission", grant: "checksRead", needs: ["checks"], detail: "422" } }))).toEqual(["The App needs Checks read."]);
    expect(factBlockers(input({}, { baseRef: "develop" }))).toEqual(["The PR is not the factory's own PR against main."]);
    expect(factBlockers(input({ baseBranch: "develop" }, { baseRef: "develop" })), "an attempt that works from develop merges there").toEqual([]);
    expect(factBlockers(input({ baseBranch: "develop" }))).toEqual(["The PR is not the factory's own PR against develop."]);
    expect(factBlockers(input({}, { files: [{ path: ".factory/setup.json", additions: 1, deletions: 0 }] }))).toEqual(["The pull request edits what the checks trust: .factory/setup.json."]);
  });

  test("a confident green PR merges at auto and is would_merge at trial, now that a revert is proven", () => {
    expect(decideMerge(input({ autonomy: "auto" }))).toEqual({ outcome: "merge", blockers: [], reasons: [], waitingOn: [] });
    expect(mergeGate(input({ autonomy: "auto" }), "auto")).toEqual([]);
    expect(decideMerge(input({ autonomy: "trial" }))).toEqual({ outcome: "would_merge", blockers: [], reasons: [], waitingOn: [] });
    expect(mergeGate(input({ autonomy: "trial" }), "auto")).toEqual(["The factory may not merge on its own while autonomy is trial."]);
    expect(decideMerge(input({ autonomy: "off" }))).toMatchObject({ outcome: "handover", reasons: ["Autonomy is off, so the factory does not merge on its own."] });
  });

  test("running checks and unknown mergeability are pending until the hour runs out, then a handover", () => {
    const waiting = input({}, { mergeable: "unknown", checks: { kind: "read", value: { kind: "pending", names: [] } } });
    expect(decideMerge(waiting)).toMatchObject({ outcome: "pending", waitingOn: ["GitHub's mergeability check", "checks"] });
    expect(decideMerge({ ...waiting, waitedMs: 61 * 60_000 })).toMatchObject({ outcome: "handover", reasons: ["GitHub's mergeability check, checks didn't finish within 60 minutes."] });
  });
});

describe("a required Bugbot review", () => {
  const bugbot = (state: MergeInput["pr"]["bugbot"], over: Partial<MergeInput> = {}) => input({ requireBugbot: true, waitedMs: 60_000, ...over }, { bugbot: state });
  const running: Partial<MergeInput["pr"]> = { checks: { kind: "read", value: { kind: "pending", names: ["test"] } } };
  const unreviewed: MergeInput["pr"]["bugbot"][] = [{ state: "pending" }, { state: "failed", conclusion: "cancelled" }];

  test("holds back the factory's merge but never the owner's", () => {
    for (const state of unreviewed) {
      for (const waitedMs of [60_000, BUGBOT_WAIT_MS, CHECKS_TIMEOUT_MS]) {
        const at = bugbot(state, { waitedMs });
        const label = `${state.state} at ${waitedMs}`;
        expect(decideMerge(at).outcome, label).not.toBe("merge");
        expect(decideMerge(at).blockers, label).toEqual([]);
        expect(mergeGate(at, "auto").length, label).toBeGreaterThan(0);
        expect(mergeGate(at, "owner"), label).toEqual([]);
      }
    }
  });

  test("a pending Bugbot with checks green waits up to 10 minutes from the head, then hands over naming Bugbot", () => {
    expect(decideMerge(bugbot({ state: "pending" }, { waitedMs: BUGBOT_WAIT_MS - 1 }))).toEqual({ outcome: "pending", blockers: [], reasons: [BUGBOT_PENDING], waitingOn: ["Bugbot"] });
    expect(decideMerge(bugbot({ state: "pending" }, { waitedMs: BUGBOT_WAIT_MS }))).toEqual({ outcome: "handover", blockers: [], reasons: [BUGBOT_LATE], waitingOn: ["Bugbot"] });
    expect(BUGBOT_LATE).toBe("Bugbot didn't review the latest commit within 10 minutes, and the repo requires its review.");
  });

  test("while checks still run, a pending Bugbot waits with them for the hour, not 10 minutes", () => {
    const past = bugbot({ state: "pending" }, { waitedMs: 30 * 60_000 });
    expect(decideMerge({ ...past, pr: { ...past.pr, ...running } })).toEqual({ outcome: "pending", blockers: ["Checks are still running on the latest commit."], reasons: [BUGBOT_PENDING], waitingOn: ["checks", "Bugbot"] });
    const late = bugbot({ state: "pending" }, { waitedMs: CHECKS_TIMEOUT_MS });
    expect(decideMerge({ ...late, pr: { ...late.pr, ...running } })).toMatchObject({ outcome: "handover", reasons: ["Checks, Bugbot didn't finish within 60 minutes."] });
  });

  test("a review merges under auto and would merge under trial, and a later review overturns a Bugbot handover", () => {
    expect(decideMerge(bugbot({ state: "reviewed" }))).toEqual({ outcome: "merge", blockers: [], reasons: [], waitingOn: [] });
    expect(decideMerge(bugbot({ state: "reviewed" }, { autonomy: "trial" }))).toEqual({ outcome: "would_merge", blockers: [], reasons: [], waitingOn: [] });
    expect(decideMerge(bugbot({ state: "reviewed" }, { waitedMs: 2 * BUGBOT_WAIT_MS })).outcome).toBe("merge");
    expect(mergeGate(bugbot({ state: "reviewed" }), "auto")).toEqual([]);
    expect(mergeGate(bugbot({ state: "reviewed" }), "owner")).toEqual([]);
  });

  test("a failed run hands over, and Bugbot's reason leads the others so the inbox row names it", () => {
    const failed = bugbot({ state: "failed", conclusion: "cancelled" }, { assessment: null });
    expect(decideMerge(failed)).toMatchObject({ outcome: "handover", reasons: ["Bugbot's run ended cancelled, and the repo requires its review.", "The agent didn't report an assessment."] });
  });

  test("a handover for another reason names that reason first, not the Bugbot wait", () => {
    expect(decideMerge(bugbot({ state: "pending" }, { assessment: null }))).toMatchObject({ outcome: "handover", reasons: ["The agent didn't report an assessment.", BUGBOT_PENDING] });
    expect(decideMerge(bugbot({ state: "pending" }, { autonomy: "off" })).reasons[0]).toBe("Autonomy is off, so the factory does not merge on its own.");
  });

  test("off, Bugbot changes no outcome", () => {
    for (const state of [...unreviewed, { state: "reviewed" } as const]) {
      for (const over of [{}, { autonomy: "trial" as const }, { assessment: null }, { waitedMs: BUGBOT_WAIT_MS }, { waitedMs: 2 * 60 * 60_000 }]) {
        for (const pr of [{}, running]) {
          const off = input(over, { ...pr, bugbot: state });
          const reviewed = input(over, { ...pr, bugbot: { state: "reviewed" } });
          expect(decideMerge(off), state.state).toEqual(decideMerge(reviewed));
          expect(mergeGate(off, "auto"), state.state).toEqual(mergeGate(reviewed, "auto"));
        }
      }
    }
  });
});

describe("an onboarding PR", () => {
  const recipeOnly = { files: [{ path: RECIPE_PATH, status: "added" as const, additions: 12, deletions: 0 }] };
  const onboarding = (over: Partial<MergeInput> = {}, pr: Partial<MergeInput["pr"]> = recipeOnly) => input({ purpose: "onboarding", ...over }, pr);

  test.each(AUTONOMY_LEVELS)("is handed to the owner, never merged by the factory, at autonomy %p", (autonomy) => {
    expect(decideMerge(onboarding({ autonomy }))).toMatchObject({ outcome: "handover", blockers: [], reasons: expect.arrayContaining([ONBOARDING_REVIEW]) });
    expect(mergeGate(onboarding({ autonomy }), "auto")).toContain(ONBOARDING_REVIEW);
  });

  test("the owner may merge it from the dashboard when it adds only the recipe", () => {
    expect(mergeGate(onboarding(), "owner")).toEqual([]);
  });

  test("any file beside the recipe, or a file list GitHub cut short, blocks it for the owner too", () => {
    const withReadme = { files: [...recipeOnly.files, { path: "README.md", additions: 1, deletions: 0 }] };
    expect(mergeGate(onboarding({}, withReadme), "owner")).toEqual([`The onboarding pull request may only add ${RECIPE_PATH}, and it also changes README.md.`]);
    const withCi = { files: [...recipeOnly.files, { path: ".github/workflows/ci.yml", additions: 1, deletions: 0 }] };
    expect(factBlockers(onboarding({}, withCi))).toEqual([`The onboarding pull request may only add ${RECIPE_PATH}, and it also changes .github/workflows/ci.yml.`]);
    expect(mergeGate(onboarding({}, { ...recipeOnly, filesTruncated: true }), "owner")).toEqual([`The onboarding pull request changes more files than the factory read, and it may only add ${RECIPE_PATH}.`]);
  });

  test("a recipe GitHub does not list as added, such as an edit of main's recipe or a snapshot read before statuses, blocks it for the owner too", () => {
    const blocker = `The onboarding pull request must add ${RECIPE_PATH}, and GitHub does not list it as added.`;
    expect(mergeGate(onboarding({}, { files: [{ path: RECIPE_PATH, status: "modified", additions: 1, deletions: 1 }] }), "owner")).toEqual([blocker]);
    expect(factBlockers(onboarding({}, { files: [{ path: RECIPE_PATH, additions: 12, deletions: 0 }] }))).toEqual([blocker]);
  });

  test("a pull request that lists no recipe, or only deletes it, blocks it for the owner too", () => {
    const blocker = `The onboarding pull request must add ${RECIPE_PATH}, and GitHub does not list it as added.`;
    expect(mergeGate(onboarding({}, { files: [] }), "owner")).toEqual([blocker]);
    expect(mergeGate(onboarding({}, { files: [{ path: RECIPE_PATH, status: "removed", additions: 0, deletions: 12 }] }), "owner")).toEqual([blocker]);
  });

  test("a work PR that edits the recipe keeps the trust blocker, so the owner merges it on GitHub", () => {
    expect(mergeGate(input({}, recipeOnly), "owner")).toEqual(["The pull request edits what the checks trust: .factory/setup.json."]);
    expect(policyReasons(input({}, recipeOnly))).not.toContain(ONBOARDING_REVIEW);
  });
});
