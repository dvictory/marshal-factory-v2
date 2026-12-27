import { DEFAULT_NO_CI_GRACE_MS, type MergeMethod } from "./merge-decision";
import { type CheckReport, type CheckState, type ChecksAtHead, checkFactsOf, classifyReported, missingPermissionText, NAMES_MAX, type Readable } from "./pr-view";

export const WATCH = { windowMs: 60 * 60_000, pollMs: 60_000 } as const;

export const WATCH_ENDS = ["green", "expired", "red_preexisting", "reverted", "revert_failed"] as const;
export type WatchEnd = (typeof WATCH_ENDS)[number];
export const WATCH_DETAIL_MAX = 500;

export interface MainObservation {
  sha: string;
  checks: Readable<ChecksAtHead>;
  names: Readonly<Record<string, CheckState>>;
  listedInFull: boolean;
  at: Date;
}

const RANK: Readonly<Record<CheckState, number>> = { success: 0, pending: 1, failure: 2 };

export function mainObservationOf(sha: string, report: Readable<CheckReport & { runsTotal: number }>, mergedAt: Date, now: Date): MainObservation {
  if (report.kind !== "read") return { sha, checks: report, names: {}, listedInFull: false, at: now };
  const { runs: listed, runsTotal, statuses } = report.value;
  const runs = listed.filter((run) => run.conclusion !== "cancelled");
  const names: Record<string, CheckState> = {};
  const ran = runs.filter((run) => run.conclusion !== "skipped" && run.conclusion !== "neutral");
  for (const fact of checkFactsOf({ runs: ran, statuses })) {
    const was = names[fact.name];
    if (was === undefined || RANK[fact.state] > RANK[was]) names[fact.name] = fact.state;
  }
  for (const run of listed) if (run.conclusion === "cancelled") names[run.name] ??= "pending";
  const listedInFull = runsTotal <= listed.length && statuses.totalCount <= statuses.statuses.length;
  return { sha, checks: { kind: "read", value: classifyReported({ runs, statuses }, mergedAt, now) }, names, listedInFull, at: now };
}

export interface WatchedMerge {
  sha: string;
  method: MergeMethod;
  /** main's head read just before the PUT; only a rebase needs it. */
  mainBefore: string | null;
  at: Date;
}

/**
 * The commit main pointed to before the merge. A squash commit's and a merge commit's first parent is old main. A rebase's
 * first parent is the previous rebased commit, so it compares main_before instead.
 */
export type ComparedCommit = { kind: "parent" } | { kind: "sha"; sha: string };

export function comparedCommitOf(m: Pick<WatchedMerge, "method" | "mainBefore">): ComparedCommit | null {
  if (m.method !== "rebase") return { kind: "parent" };
  return m.mainBefore ? { kind: "sha", sha: m.mainBefore } : null;
}

export type WatchVerdict =
  | { kind: "wait"; until: Date }
  | { kind: "end"; state: Extract<WatchEnd, "green" | "expired" | "red_preexisting">; detail: string }
  | { kind: "revert"; failed: string[] };

export const watchUntil = (m: Pick<WatchedMerge, "at">) => new Date(m.at.getTime() + WATCH.windowMs);

export function decideWatch(m: Pick<WatchedMerge, "at"> & { branch: string }, main: MainObservation, compared: MainObservation | null, now: Date): WatchVerdict {
  const until = watchUntil(m);
  const doubt = (detail: string, waitUntil = until): WatchVerdict =>
    now < waitUntil ? { kind: "wait", until: new Date(Math.min(waitUntil.getTime(), now.getTime() + WATCH.pollMs)) } : { kind: "end", state: "expired", detail };
  if (main.checks.kind === "missing_permission") return { kind: "end", state: "expired", detail: `${missingPermissionText(main.checks)}, so the factory cannot judge ${m.branch} and never reverts on a guess.` };
  const checks = main.checks.value;
  if (checks.kind === "success") return { kind: "end", state: "green", detail: `The checks on ${m.branch} passed at ${main.sha.slice(0, 7)}: ${checks.names.join(", ") || "every check passed"}.` };
  if (checks.kind === "pending" || checks.kind === "none") return doubt(checks.kind === "none" ? `No CI ran on ${m.branch} within the watch, so nothing is reverted.` : `The checks on ${m.branch} did not finish within the watch.`);
  if (main.at >= until) return { kind: "end", state: "expired", detail: `The checks on ${m.branch} were read as failed only after the watch ended, so nothing is reverted.` };
  const failed = Object.keys(main.names).filter((name) => main.names[name] === "failure");
  const caused = failed.filter((name) => compared?.names[name] !== "failure");
  if (compared && caused.length === 0) return { kind: "end", state: "red_preexisting", detail: `${failed.join(", ")} already failed at ${compared.sha.slice(0, 7)}, before this merge.` };
  const unreported = compared?.checks.kind !== "read" || (compared.checks.value.kind === "pending" && compared.checks.value.names.length === 0);
  if (!compared || unreported) return doubt("The commit before the merge never finished its checks within the watch, so nothing is reverted.");
  const at = `${compared.sha.slice(0, 7)}, the commit before the merge`;
  if (!main.listedInFull || !compared.listedInFull || failed.length > NAMES_MAX) return doubt(`The checks of ${m.branch} or of ${at}, run past what one read lists, so the factory cannot tell which failures this merge caused, and nothing is reverted.`);
  const running = caused.filter((name) => compared.names[name] === "pending");
  if (running.length > 0) return doubt(`${running.join(", ")} never finished at ${at}, so nothing is reverted.`);
  const absent = caused.filter((name) => compared.names[name] === undefined);
  if (absent.length > 0) {
    const graceEnds = new Date(Math.min(until.getTime(), m.at.getTime() + DEFAULT_NO_CI_GRACE_MS));
    return doubt(`${absent.join(", ")} failed on ${m.branch} but has no pass or fail at ${at}, so this merge is not proven to have caused it, and nothing is reverted.`, graceEnds);
  }
  return { kind: "revert", failed: caused };
}
