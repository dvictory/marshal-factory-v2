import { expect, test } from "bun:test";
import { mayBeReplaced, type SuiteRun, withoutReplaced, type WorkflowRun } from "./reruns";

const run = (id: number, suite: number | null, conclusion: string | null, name = "test"): SuiteRun => ({ id, suite, conclusion, name });
const from = (suite: number, over: Partial<WorkflowRun> = {}): WorkflowRun => ({ check_suite_id: suite, workflow_id: 9, event: "pull_request", head_branch: "fix", ...over });
const kept = (runs: SuiteRun[], workflows: WorkflowRun[]) => withoutReplaced(runs, workflows).map((r) => r.id);
const failedThenPassed = [run(1, 10, "failure"), run(2, 20, "success")];

test("the newest run of a workflow on one commit counts, whichever way it ended", () => {
  expect(kept(failedThenPassed, [from(10), from(20)])).toEqual([2]);
  expect(kept([run(1, 10, "success"), run(2, 20, "failure")], [from(10), from(20)])).toEqual([2]);
});

test("a job of the same name from another workflow, event or branch is a check of its own", () => {
  for (const other of [{ workflow_id: 8 }, { event: "push" }, { head_branch: "main" }]) expect(kept(failedThenPassed, [from(10), from(20, other)])).toEqual([1, 2]);
});

test("a newer run that was skipped or cancelled does not hide a failure, and a newer run replaces a cancelled one", () => {
  for (const conclusion of ["skipped", "cancelled", "stale"]) {
    const runs = [run(1, 10, "failure"), run(2, 20, conclusion)];
    expect(mayBeReplaced(runs)).toBe(false);
    expect(kept(runs, [from(10), from(20)])).toEqual([1, 2]);
  }
  expect(kept([run(1, 10, "cancelled"), run(2, 20, "success")], [from(10), from(20)])).toEqual([2]);
});

test("a job the newer run has not reported keeps its older failure", () => {
  expect(kept([run(1, 10, "failure"), run(2, 20, "success", "build")], [from(10), from(20)])).toEqual([1, 2]);
});

test("two jobs of one name in the same workflow run both count", () => {
  expect(kept([run(1, 10, "failure"), run(2, 10, "success")], [from(10)])).toEqual([1, 2]);
});

test("a run whose workflow is unknown always counts", () => {
  expect(kept(failedThenPassed, [])).toEqual([1, 2]);
  expect(kept(failedThenPassed, [from(20)])).toEqual([1, 2]);
  expect(kept([run(1, null, "failure"), run(2, null, "success")], [from(10)])).toEqual([1, 2]);
});
