import { describe, expect, test } from "bun:test";
import type { CommitStatuses } from "./pr-view";
import { comparedCommitOf, decideWatch, type MainObservation, mainObservationOf, WATCH } from "./watch";

const mergedAt = new Date("2026-11-27T10:00:00Z");
const merge = { at: mergedAt, branch: "main" };
const minutes = (n: number) => new Date(mergedAt.getTime() + n * 60_000);
const MERGE = "a".repeat(40);
const OLD_MAIN = "b".repeat(40);
const OLD = OLD_MAIN.slice(0, 7);

type Outcome = "success" | "failure" | "running" | "cancelled" | "skipped" | "neutral";
const runOf = ([name, outcome]: [string, Outcome], i: number) => ({ id: i + 1, name, status: outcome === "running" ? "in_progress" : "completed", conclusion: outcome === "running" ? null : outcome });
const noStatuses: CommitStatuses = { totalCount: 0, statuses: [] };

const observe = (sha: string, runs: [string, Outcome][], over: { at?: Date; runsTotal?: number; statuses?: CommitStatuses } = {}): MainObservation =>
  mainObservationOf(sha, { kind: "read", value: { runs: runs.map(runOf), runsTotal: over.runsTotal ?? runs.length, statuses: over.statuses ?? noStatuses } }, mergedAt, over.at ?? minutes(5));
const failing = (sha: string, ...names: string[]) => observe(sha, names.map((name) => [name, "failure"]));
const unreadable = (sha: string): MainObservation => mainObservationOf(sha, { kind: "missing_permission", grant: "checksRead", needs: ["checks"], detail: "422" }, mergedAt, minutes(5));

describe("decideWatch", () => {
  test("the verdict table, with red_preexisting compared at parents[0] for squash and at main_before for rebase", () => {
    expect(comparedCommitOf({ method: "squash", mainBefore: null })).toEqual({ kind: "parent" });
    expect(comparedCommitOf({ method: "merge", mainBefore: OLD_MAIN })).toEqual({ kind: "parent" });
    expect(comparedCommitOf({ method: "rebase", mainBefore: OLD_MAIN }), "a rebase's first parent is the previous rebased commit").toEqual({ kind: "sha", sha: OLD_MAIN });
    expect(comparedCommitOf({ method: "rebase", mainBefore: null })).toBeNull();

    const green = observe(MERGE, [["test", "success"], ["main-only", "success"]]);
    expect(decideWatch(merge, green, null, minutes(5))).toEqual({ kind: "end", state: "green", detail: `The checks on main passed at ${MERGE.slice(0, 7)}: test, main-only.` });

    const unfinished = { pending: observe(MERGE, [["test", "running"]]), none: observe(MERGE, []) };
    for (const [label, main] of Object.entries(unfinished)) {
      expect(decideWatch(merge, main, null, minutes(5)), `${label} before the window ends`).toEqual({ kind: "wait", until: minutes(6) });
      expect(decideWatch(merge, main, null, minutes(59.5)), "the last wait stops at the window's end").toEqual({ kind: "wait", until: minutes(WATCH.windowMs / 60_000) });
      expect(decideWatch(merge, main, null, minutes(60)), `${label} at the window's end never reverts`).toMatchObject({ kind: "end", state: "expired" });
    }

    const red = failing(MERGE, "main-only", "test");
    const greenBefore = observe(OLD_MAIN, [["test", "success"], ["main-only", "success"]]);
    expect(decideWatch(merge, red, greenBefore, minutes(5)), "green before the merge").toEqual({ kind: "revert", failed: ["main-only", "test"] });
    expect(decideWatch(merge, red, observe(OLD_MAIN, [["test", "failure"], ["main-only", "success"]]), minutes(5)), "only the names that did not fail before count").toEqual({ kind: "revert", failed: ["main-only"] });
    expect(decideWatch(merge, red, failing(OLD_MAIN, "test", "main-only", "lint"), minutes(5))).toEqual({
      kind: "end",
      state: "red_preexisting",
      detail: `main-only, test already failed at ${OLD}, before this merge.`,
    });
    expect(decideWatch(merge, red, null, minutes(5)), "a red main is never judged without the compared commit").toEqual({ kind: "wait", until: minutes(6) });
    const late = { ...red, at: minutes(60) };
    expect(decideWatch(merge, late, greenBefore, minutes(60)), "a red read after the window reverts nothing").toMatchObject({ kind: "end", state: "expired" });

    expect(decideWatch(merge, unreadable(MERGE), null, minutes(5))).toEqual({ kind: "end", state: "expired", detail: "The App needs Checks read, so the factory cannot judge main and never reverts on a guess." });
  });

  test("a compared commit whose checks are still running, not yet reported or unreadable is no evidence, so the watch waits and never reverts on it", () => {
    const red = failing(MERGE, "ci");
    const unsettled = {
      "still running": observe(OLD_MAIN, [["ci", "running"]]),
      "another name failed, ci still running": observe(OLD_MAIN, [["lint", "failure"], ["ci", "running"]]),
      "nothing reported within the grace": observe(OLD_MAIN, [], { at: minutes(2) }),
      unreadable: unreadable(OLD_MAIN),
    };
    for (const [label, compared] of Object.entries(unsettled)) {
      expect(decideWatch(merge, red, compared, minutes(5)), label).toEqual({ kind: "wait", until: minutes(6) });
      expect(decideWatch(merge, { ...red, at: minutes(59) }, compared, minutes(60)), `${label}, at the window's end`).toMatchObject({ kind: "end", state: "expired" });
    }
    expect(decideWatch(merge, red, observe(OLD_MAIN, [], { at: minutes(10) }), minutes(10)), "no CI at the commit before, past the grace, is doubt, never a verdict").toEqual({
      kind: "end",
      state: "expired",
      detail: `ci failed on main but has no pass or fail at ${OLD}, the commit before the merge, so this merge is not proven to have caused it, and nothing is reverted.`,
    });
    expect(decideWatch(merge, red, observe(OLD_MAIN, [["lint", "failure"], ["docs", "running"], ["ci", "success"]]), minutes(5)), "a name running there that main does not fail is no doubt").toEqual({ kind: "revert", failed: ["ci"] });
    const greenCi = (pending: string) => observe(OLD_MAIN, [["ci", "success"], [pending, "running"]]);
    expect(decideWatch(merge, red, greenCi("deploy"), minutes(5)), "ci green before, a deploy awaiting approval").toEqual({ kind: "revert", failed: ["ci"] });
    const vercel = observe(OLD_MAIN, [["ci", "success"]], { statuses: { totalCount: 1, statuses: [{ context: "vercel", state: "pending" }] } });
    expect(decideWatch(merge, red, vercel, minutes(5)), "ci green before, an external status left pending").toEqual({ kind: "revert", failed: ["ci"] });
  });

  test("a name failing on main with no run at the compared commit is doubt: it waits out the grace, then expires naming the check and the commit", () => {
    const canary = observe(MERGE, [["ci", "success"], ["main-canary", "failure"]]);
    const skipCi = observe(OLD_MAIN, [["ci", "success"]]);
    expect(decideWatch(merge, canary, skipCi, minutes(2)), "its run may still be queuing").toEqual({ kind: "wait", until: minutes(3) });
    expect(decideWatch(merge, canary, skipCi, minutes(4.5)), "the last wait stops at the grace's end").toEqual({ kind: "wait", until: minutes(5) });
    expect(decideWatch(merge, canary, skipCi, minutes(5)), "a main-only job, red on main already, absent at the commit before").toEqual({
      kind: "end",
      state: "expired",
      detail: `main-canary failed on main but has no pass or fail at ${OLD}, the commit before the merge, so this merge is not proven to have caused it, and nothing is reverted.`,
    });

    const e2eRed = observe(MERGE, [["lint", "success"], ["e2e", "failure"]]);
    const docsOnly = observe(OLD_MAIN, [["lint", "success"]]);
    expect(decideWatch(merge, e2eRed, docsOnly, minutes(6)), "a path-filtered workflow that never ran at a docs-only commit").toMatchObject({ kind: "end", state: "expired", detail: expect.stringContaining(`e2e failed on main but has no pass or fail at ${OLD}`) });

    expect(decideWatch(merge, e2eRed, observe(OLD_MAIN, [["lint", "success"], ["e2e", "success"]]), minutes(6)), "a name present and green at the commit before reverts").toEqual({ kind: "revert", failed: ["e2e"] });
    const bothRed = failing(MERGE, "test", "main-canary");
    expect(decideWatch(merge, bothRed, observe(OLD_MAIN, [["test", "success"]]), minutes(6)), "one proven name does not carry an unproven one").toMatchObject({ kind: "end", state: "expired" });
  });

  test("a skipped or neutral run at the compared commit is no evidence the name was green there, so it is doubt like an absent one", () => {
    const red = observe(MERGE, [["changes", "success"], ["test", "failure"]]);
    for (const conclusion of ["skipped", "neutral"] as const) {
      const docsCommit = observe(OLD_MAIN, [["changes", "success"], ["test", conclusion]]);
      expect(decideWatch(merge, red, docsCommit, minutes(2)), `${conclusion}, inside the grace`).toEqual({ kind: "wait", until: minutes(3) });
      expect(decideWatch(merge, red, docsCommit, minutes(8)), `${conclusion}, past the grace`).toEqual({
        kind: "end",
        state: "expired",
        detail: `test failed on main but has no pass or fail at ${OLD}, the commit before the merge, so this merge is not proven to have caused it, and nothing is reverted.`,
      });
    }
    expect(decideWatch(merge, red, observe(OLD_MAIN, [["test", "skipped"], ["test", "success"]]), minutes(8)), "a skipped copy beside a passing run of the same name").toEqual({ kind: "revert", failed: ["test"] });
    expect(observe(MERGE, [["test", "skipped"]]).checks, "main itself still reads a skipped job as passing").toEqual({ kind: "read", value: { kind: "success", names: ["test"] } });
  });

  test("a list past one page, or past 50 failing names, is doubt; failing names are matched in full, whatever order each commit lists them in", () => {
    const sixty = Array.from({ length: 60 }, (_, i) => `t${i}`);
    expect(decideWatch(merge, failing(MERGE, ...sixty), failing(OLD_MAIN, ...[...sixty].reverse()), minutes(5)), "60 names failing at both commits in different orders").toMatchObject({ kind: "end", state: "red_preexisting" });
    const allGreen = observe(OLD_MAIN, sixty.map((name) => [name, "success"]));
    expect(decideWatch(merge, failing(MERGE, ...sixty), allGreen, minutes(5)), "more failing names than a revert can carry").toEqual({ kind: "wait", until: minutes(6) });
    expect(decideWatch(merge, failing(MERGE, ...sixty), allGreen, minutes(60))).toMatchObject({ kind: "end", state: "expired", detail: expect.stringContaining("run past what one read lists") });

    const red = failing(MERGE, "ci");
    const ciGreen = (over: Parameters<typeof observe>[2]) => observe(OLD_MAIN, [["ci", "success"]], over);
    const truncated = {
      "check runs at the commit before": [red, ciGreen({ runsTotal: 101 })],
      "statuses at the commit before": [red, ciGreen({ statuses: { totalCount: 120, statuses: [{ context: "vercel", state: "success" }] } })],
      "check runs on main": [observe(MERGE, [["ci", "failure"]], { runsTotal: 101 }), ciGreen({})],
    } as const;
    for (const [label, [main, compared]] of Object.entries(truncated)) {
      expect(decideWatch(merge, main, compared, minutes(5)), label).toEqual({ kind: "wait", until: minutes(6) });
      expect(decideWatch(merge, { ...main, at: minutes(59) }, compared, minutes(60)), `${label}, at the window's end`).toMatchObject({ kind: "end", state: "expired" });
    }
    expect(decideWatch(merge, red, ciGreen({}), minutes(5)), "the same commits, each listed in full").toEqual({ kind: "revert", failed: ["ci"] });
  });

  test("a cancelled run on main is no verdict: it is left out, and its name waits for a completed run", () => {
    const cancelled = observe(MERGE, [["ci", "cancelled"]], { at: minutes(2) });
    expect(cancelled.checks, "within the grace, nothing else reported").toEqual({ kind: "read", value: { kind: "pending", names: [] } });
    expect(decideWatch(merge, cancelled, null, minutes(2))).toEqual({ kind: "wait", until: minutes(3) });
    const rerun = observe(MERGE, [["ci", "cancelled"], ["ci", "running"]], { at: minutes(2) });
    expect([rerun.checks, rerun.names]).toEqual([{ kind: "read", value: { kind: "pending", names: ["ci"] } }, { ci: "pending" }]);
    expect(cancelled.names, "a name with only a cancelled run has no verdict yet").toEqual({ ci: "pending" });

    const cancelledBefore = observe(OLD_MAIN, [["ci", "cancelled"], ["deploy", "running"]], { at: minutes(2) });
    expect(decideWatch(merge, failing(MERGE, "ci"), cancelledBefore, minutes(2)), "ci cancelled at the commit before is no evidence it passed there").toEqual({ kind: "wait", until: minutes(3) });

    const before = observe(OLD_MAIN, [["ci", "success"], ["deploy", "running"]], { at: minutes(2), statuses: { totalCount: 1, statuses: [{ context: "vercel", state: "pending" }] } });
    expect(decideWatch(merge, failing(MERGE, "ci"), before, minutes(2)), "ci passed before; a deploy awaiting approval and a pending status decide nothing").toEqual({ kind: "revert", failed: ["ci"] });
  });
});
