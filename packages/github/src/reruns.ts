export interface SuiteRun {
  id: number;
  name: string;
  conclusion: string | null;
  suite: number | null;
}

export interface WorkflowRun {
  check_suite_id: number | null;
  workflow_id: number;
  event: string;
  head_branch: string | null;
}

const PASSED: ReadonlySet<string | null> = new Set(["success", "neutral", "skipped"]);
/** A run that ended without running its job says nothing about the commit, so it never hides an older failure. */
const NEVER_RAN: ReadonlySet<string | null> = new Set(["skipped", "cancelled", "stale"]);

const hasNewer = <R extends SuiteRun>(runs: readonly R[], run: R, sameSource: (newer: R) => boolean) =>
  runs.some((other) => other.name === run.name && other.id > run.id && other.suite !== run.suite && !NEVER_RAN.has(other.conclusion) && sameSource(other));

/** Whether a check that has not passed has a newer namesake, so only the workflow runs say which of the two counts. */
export const mayBeReplaced = (runs: readonly SuiteRun[]): boolean => runs.some((run) => !PASSED.has(run.conclusion) && hasNewer(runs, run, () => true));

/**
 * GitHub's `filter=latest` keeps the newest run per check suite, and every workflow run is a suite of its own. So a
 * workflow triggered twice on one commit lists both results. The newest one counts. Two workflows may each have a job
 * of the same name, and one workflow may run for a push and for a pull request: those are different checks and all count.
 */
export function withoutReplaced<R extends SuiteRun>(runs: readonly R[], workflowRuns: readonly WorkflowRun[]): R[] {
  const sources = new Map(workflowRuns.map((w) => [w.check_suite_id, JSON.stringify([w.workflow_id, w.event, w.head_branch])]));
  const sourceOf = (run: R) => (run.suite === null ? undefined : sources.get(run.suite));
  return runs.filter((run) => {
    const source = sourceOf(run);
    return source === undefined || !hasNewer(runs, run, (newer) => sourceOf(newer) === source);
  });
}
