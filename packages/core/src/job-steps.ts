import type { MergeAssessment } from "./assessment";
import { COMMAND_POLL_MS, COMMAND_STOP_DEADLINE_MS, type CommandId, type CommandsView, type OpenCommand } from "./commands";
import type { ControlId, ControlKind } from "./controls";
import { closeEffectId, commentEffectId, type Effect, EffectId, EFFECT_RETRY, type EffectOf, type EffectView, isOpenEffect, mergedByFactory, mergeEffectId, nextEffectAttempt, NOTE_LIMITS, noteEffectId, revertEffectId, revertMergeEffectId, type SourceNote } from "./effects";
import { AttemptNumber, type JobId, type RepoFullName, type SandboxId, type TurnId } from "./ids";
import { type Autonomy, BUGBOT_WAIT_MS, CHECKS_TIMEOUT_MS, decideMerge, DEFAULT_NO_CI_GRACE_MS, MERGE_METHOD, type MergeInput, type MergeMethod, type MergeVerdict, refusedReason } from "./merge-decision";
import { purposeOf } from "./onboarding";
import type { ReactorFailure } from "./reactor-failure";
import { clipText, type FailedCheck, fingerprintOf, hashOf, type PrObservation, type PrSnapshot, type RequiredAtHead } from "./pr-view";
import { factoryEventId, type Stage, type StoredCause } from "./stages";
import type { RunStatus } from "./dispatch";
import { type AttemptBrief, type CiEvidence, composeStartPrompt, composeTurnPrompt, EVIDENCE_MAX, type ReviewEvidence, reviewEvidenceOf, type TurnOrigin } from "./prompts";
import type { Answer, Question, QuestionId } from "./questions";
import { briefOf, failureText, isFailureCause, MAX_ATTEMPTS, type RetryRecord, retryRecordOf, type RetryRequest } from "./retry";
import { type ExternalSource, sourceRefOf } from "./source-ref";
import { causeKey, controlOf, type SandboxSlot, type TurnCause, type TurnKind, type TurnOutcome, type TurnState } from "./turns";
import { type Driver, driverOf, originOf } from "./takeover";
import { type ComparedCommit, comparedCommitOf, decideWatch, type MainObservation, WATCH, WATCH_DETAIL_MAX, type WatchEnd, watchUntil } from "./watch";

export const JOB_LIMITS = {
  keptSandboxMs: 3 * 24 * 3_600_000,
  slotPollMs: 30_000,
  silentTurnMs: 2 * 60_000,
  turnGenerations: 5,
  pendingTurnPollMs: 2_000,
  stoppedTurnAbandonMs: 5 * 60_000,
  /** A wait that only yields the run's GitHub budget, so the next run picks the work up. */
  busyPrPollMs: 60_000,
  /** The fallback read while checks run. check_run, check_suite and status webhooks wake the job as soon as CI moves. */
  ciPollMs: 60 * 60_000,
  /** The CI fallback while GitHub has delivered no webhook for `webhooksQuietMs`, so a broken webhook costs minutes, not an hour. */
  ciPollWebhooksQuietMs: 5 * 60_000,
  /** Longer than `CHECKS_TIMEOUT_MS`, so a CI run that goes silent between its start and its end never trips it. */
  webhooksQuietMs: 2 * 3_600_000,
  /** The read of a PR waiting for its owner, of a failed job's open PR, and of a PR GitHub would not show. */
  quietPrPollMs: 60 * 60_000,
  freshHeadMs: 15 * 60_000,
  failedPrWatchMs: 7 * 24 * 3_600_000,
  ciFixRounds: 3,
  conflictRounds: 3,
  reviewRounds: 5,
  turnsPerAttempt: 15,
  /** How often a live runChecks run's status is read; its checks.finished wakes the job sooner. */
  checksPollMs: 10 * 60_000,
} as const;

/** GitHub answers `mergeable: null` while it computes. */
export const MERGEABILITY_POLL = { everyMs: 5_000, rereads: 3, thenMs: 60_000 } as const;

/**
 * GitHub requests one reactor run may make (the perf budget), and the most a full read of a PR costs: the installation
 * lookup, the pull, check runs, statuses, reviews, one page of files, and the base's rulesets and branch for its required
 * checks. A pull re-read costs one. Telling a rerun check from another of its name costs `workflowRuns` on top, at a
 * commit where a check that has not passed has a newer namesake.
 */
export const GITHUB_READS = { perRun: 8, fullObserve: 8, workflowRuns: 1, ciEvidence: 1 + 2 * EVIDENCE_MAX.checks, reviewEvidence: 1, branchPr: 1 } as const;

export const MERGE_REVERT_POLL = { reads: 3, everyMs: 5_000 } as const;
export const MERGE_REVERT_FILE_PAGES = 1;

const CHECKS_AT_COMMIT = 2;
const REREAD_AFTER_REFUSED_PUT = 1;
const LIST_PULLS = 1;
const HEAD_COMMIT = 1;
const COMMENT_LIST = 1;
const BOT_LOGIN = 1;
const ISSUE_READ = 1;

export const EFFECT_GETS: Readonly<Record<Effect["op"], number>> = {
  merge_pr: 1,
  revert_pr: LIST_PULLS + HEAD_COMMIT,
  merge_revert: MERGE_REVERT_POLL.reads + 2 * MERGE_REVERT_FILE_PAGES + REREAD_AFTER_REFUSED_PUT,
  pr_comment: COMMENT_LIST,
  close_pr: COMMENT_LIST,
  source_note: COMMENT_LIST + BOT_LOGIN + ISSUE_READ,
};

const PARENT_READ = 1;
export const OBSERVE_MAIN_GETS = CHECKS_AT_COMMIT + PARENT_READ + CHECKS_AT_COMMIT;

/** The costs above leave out the installation lookup, which a run's first GitHub read makes once. */
export const affordableGets = (reads: Pick<RunMemory, "githubGets">, gets: number) => reads.githubGets + (reads.githubGets === 0 ? 1 : 0) + gets <= GITHUB_READS.perRun;

export interface TurnView {
  id: TurnId;
  n: number;
  state: TurnState;
  dispatch: { generation: number; runId: string } | null;
  requestedAt: Date;
  /** DB time of the turn's latest fact on its own stream or the attempt stream. */
  lastFactAt: Date;
  pr: "none" | "dispatched" | "opened" | "failed";
  prDispatchSeq: number | null;
  prRunId: string | null;
  cause: TurnCause;
  controls: readonly { id: string; receivedSeq: number }[];
  lastSteerPromptSeq: number | null;
  outcome: TurnOutcome | null;
}

/**
 * `source`: a person stopped the job from its source thread, by removing the label or closing the issue. `recipe_landed`:
 * main got a recipe by other means while the onboarding job that writes one was live.
 */
export type ControlReason = "owner" | "pr_closed" | "source" | "recipe_landed";

/** A person's stop (dashboard or source thread) cancels and settles as a stop; a PR closed on GitHub interrupts and settles as closed. */
export const STOP_CAUSE: Readonly<Record<ControlReason, "stop" | "closed">> = { owner: "stop", source: "stop", recipe_landed: "stop", pr_closed: "closed" };
export const stoppedTurnOutcome = (reason: ControlReason) => (STOP_CAUSE[reason] === "stop" ? "cancelled" : "interrupted");

export interface ControlState {
  id: ControlId;
  kind: ControlKind;
  text: string | null;
  reason: ControlReason;
  requestedAt: Date;
  delivered: { turn: TurnId; at: Date } | null;
  settled: ControlSettle | null;
}

export type ControlSettle = "no_turn" | "superseded_by_stop" | "superseded_by_interrupt";

export interface PrRetry {
  requestId: string;
  turn: TurnId;
  seq: number;
}

export interface PrView {
  number: number;
  url: string;
  /** The newest head the attempt knows: its latest pr.opened or pr.observed, whichever came last. */
  head: string;
  headSeenAt: ReadonlyMap<string, Date>;
  observed: { fingerprint: string; state: PrSnapshot["state"]; author: string } | null;
  /** The newest required checks an observation recorded. */
  required: RequiredAtHead | null;
  assessments: ReadonlyMap<string, MergeAssessment | null>;
}

/** A runChecks run the reactor started for one head of the attempt. */
export interface ChecksRun {
  runId: string;
  startedAt: Date;
}

export interface ChecksView {
  /** The attempt's pinned recipe names at least one check. */
  planned: boolean;
  /** By head sha. A fast run can finish before its start is recorded, so the two are kept apart. */
  started: ReadonlyMap<string, ChecksRun>;
  finished: ReadonlySet<string>;
}

export interface RecordedDecision extends MergeVerdict {
  headSha: string;
  fingerprint: string;
  /** The merge.decided's job stream version, so a decision that returns to an earlier outcome is commented again. */
  seq: number;
}

export interface MergeApproval {
  requestId: string;
  headSha: string;
  by: string;
}

export interface WatchEnded {
  state: WatchEnd;
  /** The owner's one Retry revert ends the watch a second, final time. */
  retry: boolean;
  compared: string | null;
  detail: string;
  revertNumber: number | null;
}

/** merge.recorded and the watch facts on it. `id` is `<job>#<attempt>`, the merge id every revert id derives from. */
export interface MergeView {
  id: string;
  via: "human" | "factory";
  sha: string | null;
  number: number;
  method: MergeMethod | null;
  mainBefore: string | null;
  at: Date;
  ended: readonly WatchEnded[];
  retry: { requestId: string; by: string } | null;
}

export interface JobProgress {
  job: { id: JobId; key: string; repo: RepoFullName; task: string; branch: string; stage: Stage; stageAt: Date; stageCause: StoredCause | null; stageEventId: string | null; version: number };
  wake: { version: number; hintedAt: Date | null };
  attempt: {
    n: AttemptNumber;
    version: number;
    /** The branch the attempt works from. Before it reserves a sandbox nothing is pinned, and nothing reads this. */
    baseBranch: string;
    sandbox: SandboxSlot;
    released: boolean;
    /** sandbox.release_requested: the sandbox goes as soon as no turn or command holds it, kept window or not, until released. */
    releaseRequested: boolean;
    retryRecord: RetryRecord | null;
    turns: readonly TurnView[];
    ownedHeads: ReadonlySet<string>;
  };
  retry: RetryRequest | null;
  live: TurnView | null;
  question: Question | null;
  intents: {
    prRetries: readonly PrRetry[];
    answers: ReadonlyMap<QuestionId, Answer>;
    /** Steers and interrupts in job stream order, never in control id order: ops ids do not sort by time. */
    controls: readonly ControlState[];
    stop: ControlState | null;
  };
  /** Whether this job would get a slot for a new turn now, from `admit` over every live and waiting job. */
  capacity: "free" | "full";
  spend: { usd: number; jobUsd: number };
  pr: PrView | null;
  merge: MergeView | null;
  policy: { autonomy: Autonomy; keptSandboxMs: number; requireBugbot: boolean };
  decision: RecordedDecision | null;
  approvals: readonly MergeApproval[];
  effects: ReadonlyMap<EffectId, EffectView>;
  driver: Driver | null;
  commands: CommandsView;
  checks: ChecksView;
  /** When GitHub last delivered any webhook to the factory, which tells the CI fallback poll whether webhooks still arrive. */
  webhooks: { lastDeliveryAt: Date | null };
  /** The current attempt's running reactor failure, until a run that reaches a wait records reactor.recovered. A give-up is not here. */
  reactorFailure: ReactorFailure | null;
}

export interface RunMemory {
  triedRetries: ReadonlySet<string>;
  checkedPrDispatch: ReadonlySet<TurnId>;
  runs: ReadonlyMap<string, RunStatus>;
  /** Runs this advanceJob run asked the queue to cancel, so a refused cancel is not asked again. */
  cancelledRuns: ReadonlySet<string>;
  /** Stopped turns this run followed to their end, so a follow that could not end one falls to turn health. */
  followedTurns: ReadonlySet<TurnId>;
  pr: PrObservation | null;
  unknownRereads: number;
  /** A PR read that failed this run, and when to try again: a minute for a transient failure, the quiet poll otherwise. */
  prUnreadable: { reason: string; retryMs: number } | null;
  branchPr: { found: BranchPr | null } | null;
  /** When this run's last full read of the PR was taken; null before one. */
  prReadAt: Date | null;
  githubGets: number;
  evidence: EvidenceRead | null;
  main: MainRead | null;
  runId: string;
}

export type PullHead = Pick<PrObservation, "number" | "state" | "headSha" | "author">;

export type BranchPr = PullHead & { state: "open"; url: string };

export type MainRead = { mergeId: string; main: MainObservation; compared: MainObservation | null } | { mergeId: string; failed: string; at: Date };

export const freshRunMemory = (runId = "local"): RunMemory => ({
  triedRetries: new Set(),
  checkedPrDispatch: new Set(),
  runs: new Map(),
  cancelledRuns: new Set(),
  followedTurns: new Set(),
  pr: null,
  unknownRereads: 0,
  prUnreadable: null,
  branchPr: null,
  prReadAt: null,
  githubGets: 0,
  evidence: null,
  main: null,
  runId,
});

export type EvidenceNeed =
  | { kind: "ci"; key: string; number: number; head: string; failed: readonly FailedCheck[] }
  | { kind: "review"; key: string; number: number; review: PrSnapshot["reviews"][number] };

export type Evidence = { kind: "ci"; ci: CiEvidence } | { kind: "review"; review: ReviewEvidence };

export type EvidenceRead = { key: string; read: Evidence } | { key: string; failed: "refused" | "outage"; reason: string };

export type WaitReason = "turn" | "slot" | "answer" | "kept_sandbox" | "settled" | "ci" | "mergeability" | "owner" | "pr" | "effect" | "watch" | "driver" | "command" | "checks";

export interface TurnMove {
  stage: Stage;
  eventId: string;
}

export type JobStep =
  | { kind: "request_turn"; kindOf: TurnKind; cause: TurnCause; prompt: string; move: TurnMove | null }
  | { kind: "dispatch_turn"; turn: TurnId }
  | { kind: "check_run"; runId: string }
  | { kind: "revive_turn"; turn: TurnId; runId: string }
  | { kind: "end_lost_turn"; turn: TurnId }
  | { kind: "dispatch_pr"; turn: TurnId }
  | { kind: "revive_pr"; turn: TurnId; requestId: string }
  | { kind: "release"; sandboxId: SandboxId }
  | { kind: "cancel_run"; turn: TurnId; runId: string }
  | { kind: "deliver_control"; control: ControlState; turn: TurnId; sandboxId: SandboxId }
  | { kind: "follow_turn"; turn: TurnId; until: Date }
  | { kind: "end_pending_turn"; turn: TurnId; outcome: "cancelled" | "interrupted" }
  /** `release`: the stop never reached the driver, which may still run, so the sandbox is terminated with the turn. */
  | { kind: "abandon_turn"; turn: TurnId; outcome: "cancelled" | "interrupted"; release: SandboxId | null }
  | { kind: "observe_pr"; number: number; only: "mergeability" | null }
  | { kind: "find_pr"; branch: string }
  | { kind: "observe_main"; mergeId: string; sha: string; compare: ComparedCommit }
  | { kind: "collect_evidence"; need: EvidenceNeed }
  | { kind: "request_stop"; reason: "pr_closed" }
  | { kind: "cancel_effect"; effect: Effect; attempt: number; reason: string }
  | { kind: "give_up_effect"; effect: Effect; attempt: number; error: string }
  | { kind: "perform_effect"; effect: Effect; attempt: number; fresh: boolean; gate: (MergeInput & { observed: PrObservation }) | null }
  | { kind: "dispatch_command"; command: CommandId; sandboxId: SandboxId }
  /**
   * `deadline`: the stop kept failing past COMMAND_STOP_DEADLINE_MS, so no stop-command is tried again. `terminate` when the job
   * is done with its sandbox anyway (failed, merged or stopping); `leave` when a person or a next turn still needs it.
   */
  | { kind: "end_lost_command"; command: CommandId; sandboxId: SandboxId | null; deadline: "terminate" | "leave" | null }
  | { kind: "start_checks"; sha: string }
  | { kind: "record"; fact: ReactorFact }
  /** `slot`: some decider waits for a slot, so the job queues for one as a follow-up whatever wait comes first. */
  | { kind: "wait"; until: Date | null; on: WaitReason; handover?: string; slot?: true };

export type ReactorFact =
  | { kind: "control_settled"; control: ControlId; result: ControlSettle }
  | { kind: "job_settled"; cause: "stop" | "closed" }
  | { kind: "pr_observed"; observation: PrObservation; fingerprint: string; headOwned: boolean }
  | { kind: "human_merge"; observation: PrObservation }
  | { kind: "merge_decided"; headSha: string; verdict: MergeVerdict; fingerprint: string }
  | ({ kind: "watch_ended"; mergeId: string } & WatchEnded)
  | { kind: "attempt_opened"; record: RetryRecord }
  | { kind: "retry_refused"; requestId: string; reason: RetryRefusal; detail: string }
  | { kind: "command_ended"; command: CommandId; outcome: "refused" }
  | { kind: "checks_lost"; sha: string; status: RunStatus };

export type RetryRefusal = "pr_not_owned" | "close_refused" | "close_failed";

type Wait = Extract<JobStep, { kind: "wait" }>;

const wait = (until: Date | null, on: WaitReason): Wait => ({ kind: "wait", until, on });

/** A pending turn with no dispatch holds nothing: no run will start it on a terminal job. */
const hasStartedTurn = (p: JobProgress) => p.live !== null && (p.live.state === "running" || p.live.dispatch !== null);

export function decideRelease(p: JobProgress, _reads: RunMemory, now: Date): JobStep | null {
  const { sandbox, released } = p.attempt;
  if (hasStartedTurn(p) || p.commands.open || released || sandbox.state !== "attached") return null;
  if (p.job.stage === "merged" || p.attempt.releaseRequested) return { kind: "release", sandboxId: sandbox.sandboxId };
  if (p.job.stage !== "failed") return null;
  const until = new Date(p.job.stageAt.getTime() + p.policy.keptSandboxMs);
  return now < until ? wait(until, "kept_sandbox") : { kind: "release", sandboxId: sandbox.sandboxId };
}

const isTerminal = (p: JobProgress) => p.job.stage === "failed" || p.job.stage === "merged";

const RUN_IS_OVER: Readonly<Record<RunStatus, boolean>> = { pending: false, running: false, unknown: false, succeeded: true, failed: true, canceled: true };

export function decideTurnHealth(p: JobProgress, reads: RunMemory, now: Date): JobStep | null {
  const live = p.live;
  if (!live) return null;
  if (!live.dispatch) return live.state === "pending" && !isTerminal(p) ? { kind: "dispatch_turn", turn: live.id } : null;
  const silentAt = new Date(live.lastFactAt.getTime() + JOB_LIMITS.silentTurnMs);
  if (now < silentAt) return wait(silentAt, "turn");
  const run = reads.runs.get(live.dispatch.runId);
  if (run === undefined) return { kind: "check_run", runId: live.dispatch.runId };
  if (!RUN_IS_OVER[run]) return wait(new Date(now.getTime() + JOB_LIMITS.silentTurnMs), "turn");
  const revive = !isTerminal(p) && live.dispatch.generation < JOB_LIMITS.turnGenerations;
  return revive ? { kind: "revive_turn", turn: live.id, runId: live.dispatch.runId } : { kind: "end_lost_turn", turn: live.id };
}

export function decidePrDispatch(p: JobProgress, reads: RunMemory, _now: Date): JobStep | null {
  const latest = p.attempt.turns.at(-1);
  if (isTerminal(p) || p.intents.stop || !latest || latest.state !== "done" || latest.pr !== "none" || reads.checkedPrDispatch.has(latest.id)) return null;
  return { kind: "dispatch_pr", turn: latest.id };
}

export function decidePrRetry(p: JobProgress, reads: RunMemory, _now: Date): JobStep | null {
  if (isTerminal(p) || p.intents.stop) return null;
  const latest = p.attempt.turns.at(-1);
  if (!latest || latest.pr === "opened") return null;
  const newest = p.intents.prRetries.findLast((r) => r.turn === latest.id);
  if (!newest || (latest.prDispatchSeq ?? 0) > newest.seq || reads.triedRetries.has(newest.requestId)) return null;
  return { kind: "revive_pr", turn: latest.id, requestId: newest.requestId };
}

export function decideRetry(p: JobProgress, reads: RunMemory, now: Date): JobStep | null {
  const request = p.retry;
  if (!request || p.job.stage !== "failed") return null;
  if (hasStartedTurn(p)) return wait(later(now, JOB_LIMITS.pendingTurnPollMs), "turn");
  if (p.commands.open) return wait(later(now, COMMAND_POLL_MS), "command");
  const pushing = waitForInFlightPr(p, request.at, reads, now);
  if (pushing) return pushing;
  const refuse = (reason: RetryRefusal, detail: string): JobStep => ({ kind: "record", fact: { kind: "retry_refused", requestId: request.requestId, reason, detail: clipText(detail, RETRY_DETAIL_MAX) } });
  const open = (closed: { number: number; by: "factory" | "human" } | null): JobStep =>
    notesHold(p, reads, now)
      ? wait(later(now, JOB_LIMITS.pendingTurnPollMs), "effect")
      : { kind: "record", fact: { kind: "attempt_opened", record: retryRecordOf(p, closed && { ...closed, url: pullUrl(p, closed.number) }) } };
  const close = closeOf(p, request.requestId);
  let next: { attempt: number; fresh: boolean } = { attempt: 1, fresh: true };
  if (close) {
    if (close.state.state === "gave_up") return refuse("close_failed", close.state.error);
    if (close.state.state === "done") {
      const result = close.state.result;
      if (result.kind === "closed") return open({ number: close.effect.number, by: "factory" });
      if (result.kind === "already_closed") return open({ number: close.effect.number, by: "human" });
      if (result.kind === "refused") return refuse("close_refused", result.reasons.join(" "));
      if (p.pr) return null;
      return refuse("close_refused", `#${close.effect.number} was merged on GitHub before the factory could close it. Press Retry again to start a new attempt anyway.`);
    }
    const due = nextEffectAttempt(close.state, reads.runId, now);
    if (due.kind === "give_up") return { kind: "give_up_effect", effect: close.effect, attempt: due.attempt, error: due.error };
    if (due.kind === "wait") return wait(due.until, "effect");
    if (due.kind === "settled") return null;
    next = due;
  } else if (holdsJob(p, reads, now)) return wait(later(now, JOB_LIMITS.pendingTurnPollMs), "effect");
  if (!p.pr && p.attempt.turns.every((t) => t.pr === "none")) return open(null);
  if (reads.prUnreadable) return wait(later(now, reads.prUnreadable.retryMs), "pr");
  let read: PullHead | null;
  if (p.pr) {
    read = currentRead(p, reads, now);
    if (!read || read.number !== p.pr.number) return null;
  } else {
    if (!reads.branchPr) return affordableGets(reads, GITHUB_READS.branchPr) ? { kind: "find_pr", branch: p.job.branch } : wait(later(now, JOB_LIMITS.busyPrPollMs), "pr");
    read = reads.branchPr.found;
    if (!read) return open(close ? { number: close.effect.number, by: "human" } : null);
  }
  if (!close) {
    if (read.state === "merged") return null;
    if (read.state === "closed") return open({ number: read.number, by: "human" });
    if (!p.attempt.ownedHeads.has(read.headSha)) return refuse("pr_not_owned", `#${read.number} has commits the factory did not push (head ${read.headSha.slice(0, 7)}). Close it on GitHub, then press Retry again.`);
  }
  if (!affordableGets(reads, EFFECT_GETS.close_pr)) return wait(later(now, JOB_LIMITS.busyPrPollMs), "effect");
  const effect: EffectOf<"close_pr"> = close?.effect.op === "close_pr" ? close.effect : { op: "close_pr", id: closeEffectId(p.job.id, read.number, request.requestId), number: read.number, headSha: read.headSha, reason: "superseded", byAttempt: AttemptNumber.parse(p.attempt.n + 1) };
  return { kind: "perform_effect", effect, attempt: next.attempt, fresh: next.fresh, gate: null };
}

const holdsJob = (p: JobProgress, reads: RunMemory, now: Date) => [...p.effects.values()].some((v) => isOpenEffect(v) && v.effect.op !== "source_note") || notesHold(p, reads, now);

const wantedNoteIds = (p: JobProgress) => new Set(wantedNotes(p).map((note) => noteEffectId(p.job.id, note)));

/** A source note another run may be writing right now: in flight under its live lease. */
const writingElsewhere = (v: EffectView, runId: string, now: Date) => v.effect.op === "source_note" && v.state.state === "in_flight" && v.state.runId !== runId && now < v.state.leaseUntil;

/**
 * Whether a source note holds the next attempt. A note waiting to retry never does. One in flight under a live lease does,
 * wanted or not: its run may be between reading the thread and writing it, and the next attempt's note would read the thread
 * before that write lands. Past its lease a wanted note still holds, because `decideSourceNotes` takes it over and finishes
 * it, until the takeovers reach the effect's retry budget: a run that throws leaves its note in flight without failing it.
 * A note no longer wanted is never performed again, so past its lease it holds nothing.
 */
function notesHold(p: JobProgress, reads: RunMemory, now: Date): boolean {
  const wanted = wantedNoteIds(p);
  return [...p.effects.values()].some(
    (v) => v.effect.op === "source_note" && v.state.state === "in_flight" && (writingElsewhere(v, reads.runId, now) || (wanted.has(v.effect.id) && v.state.attempt < EFFECT_RETRY.attempts)),
  );
}

const pullUrl = (p: JobProgress, number: number) => (p.pr?.number === number ? p.pr.url : `https://github.com/${p.job.repo}/pull/${number}`);

const closeOf = (p: JobProgress, requestId: string) =>
  [...p.effects.values()].find((v): v is EffectView & { effect: EffectOf<"close_pr"> } => v.effect.op === "close_pr" && v.effect.id === closeEffectId(p.job.id, v.effect.number, requestId));

const RETRY_DETAIL_MAX = 500;

const attemptBriefOf = (p: JobProgress): AttemptBrief => ({ n: p.attempt.n, branch: p.job.branch, retry: p.attempt.retryRecord && briefOf(p.attempt.retryRecord, p.attempt.n, p.job.key) });

const turnOrigin = (p: JobProgress): TurnOrigin => ({ task: p.job.task, branch: p.job.branch, attempt: attemptBriefOf(p) });

export function decideStart(p: JobProgress, _reads: RunMemory, now: Date): JobStep | null {
  if (p.job.stage !== "queued" || p.attempt.turns.length > 0) return null;
  if (p.capacity === "full") return wait(new Date(now.getTime() + JOB_LIMITS.slotPollMs), "slot");
  return { kind: "request_turn", kindOf: "start", cause: { kind: "start" }, prompt: composeStartPrompt(p.job, attemptBriefOf(p)), move: null };
}

export function decideQuestion(p: JobProgress, _reads: RunMemory, now: Date): JobStep | null {
  const question = p.job.stage === "waiting" ? p.question : null;
  if (!question || hasStartedTurn(p)) return null;
  const answer = p.intents.answers.get(question.id);
  if (!answer) return wait(null, "answer");
  if (p.capacity === "full") return wait(new Date(now.getTime() + JOB_LIMITS.slotPollMs), "slot");
  return {
    kind: "request_turn",
    kindOf: "answer",
    cause: { kind: "answer", question: question.id },
    prompt: composeTurnPrompt({ kind: "answer", question, answer, job: turnOrigin(p), commands: p.commands.unpushed }),
    move: { stage: "queued", eventId: factoryEventId("resume", question.id) },
  };
}

/** A steer is applied once its turn sent a steer prompt after receiving it, or once a turn of its own was requested. */
export function steerApplied(control: Pick<ControlState, "id">, turns: readonly TurnView[]): boolean {
  return turns.some((t) => {
    if (controlOf(t.cause) === control.id) return true;
    const received = t.controls.find((c) => c.id === control.id);
    return received !== undefined && t.lastSteerPromptSeq !== null && t.lastSteerPromptSeq > received.receivedSeq;
  });
}

const isLive = (t: TurnView) => t.state === "pending" || t.state === "running";

/**
 * The stop ladder (contract §3.4). Every row ends the live turn first, so the stage move is the turn's own
 * (stop:<job>#<attempt>) or, for a PR closed on GitHub, the one job_settled move with cause closed.
 * A running turn's run is cancelled before the stop file goes up, so runTurn cannot end the turn first, and
 * this run follows the driver's stopped line to the turn's end itself.
 */
export function decideStop(p: JobProgress, reads: RunMemory, now: Date): JobStep | null {
  const stop = p.intents.stop;
  if (!stop) return null;
  const outcome = stoppedTurnOutcome(stop.reason);
  const live = p.live;
  if (live) {
    const abandonAt = stop.delivered?.turn === live.id ? stop.delivered.at.getTime() + JOB_LIMITS.stoppedTurnAbandonMs : null;
    const sandboxId = p.attempt.sandbox.state === "attached" ? p.attempt.sandbox.sandboxId : null;
    if (abandonAt !== null && now.getTime() >= abandonAt) return { kind: "abandon_turn", turn: live.id, outcome, release: null };
    if (reads.followedTurns.has(live.id)) return abandonAt === null ? null : wait(new Date(abandonAt), "turn");
    if (live.dispatch && !reads.cancelledRuns.has(live.dispatch.runId)) return { kind: "cancel_run", turn: live.id, runId: live.dispatch.runId };
    if (live.state === "pending") return { kind: "end_pending_turn", turn: live.id, outcome };
    if (abandonAt === null) {
      // A stop the sandbox's file API keeps refusing has the same deadline as a delivered stop, counted from the press.
      if (!sandboxId) return { kind: "abandon_turn", turn: live.id, outcome, release: null };
      const undeliverable = now.getTime() >= stop.requestedAt.getTime() + JOB_LIMITS.stoppedTurnAbandonMs;
      return undeliverable ? { kind: "abandon_turn", turn: live.id, outcome, release: sandboxId } : { kind: "deliver_control", control: stop, turn: live.id, sandboxId };
    }
    return { kind: "follow_turn", turn: live.id, until: new Date(abandonAt) };
  }
  if (!isTerminal(p)) {
    const prWait = waitForInFlightPr(p, stop.requestedAt, reads, now);
    if (prWait) return prWait;
    return { kind: "record", fact: { kind: "job_settled", cause: STOP_CAUSE[stop.reason] } };
  }
  const queued = p.intents.controls.find((c) => !c.settled && !(c.kind === "steer" && steerApplied(c, p.attempt.turns)) && !(c.kind === "interrupt" && c.delivered));
  return queued ? { kind: "record", fact: { kind: "control_settled", control: queued.id, result: "superseded_by_stop" } } : null;
}

function waitForInFlightPr(p: JobProgress, since: Date, reads: RunMemory, now: Date): JobStep | null {
  const latest = p.attempt.turns.at(-1);
  if (latest?.state !== "done") return null;
  const poll = wait(new Date(now.getTime() + JOB_LIMITS.pendingTurnPollMs), "turn");
  // pr.pushing can land before pr.dispatched names the run; give that push the abandon window, not forever.
  if (latest.pr === "dispatched" && !latest.prRunId) return now.getTime() < since.getTime() + JOB_LIMITS.stoppedTurnAbandonMs ? poll : null;
  const pending = latest.pr === "dispatched" ? latest.prRunId : latest.pr === "none" && p.job.stage !== "waiting" ? (latest.dispatch?.runId ?? null) : null;
  if (!pending) return null;
  const run = reads.runs.get(pending);
  if (run === undefined) return { kind: "check_run", runId: pending };
  return RUN_IS_OVER[run] ? null : poll;
}

/** Where a message or an interrupt can act; a waiting job is answered through its question. */
export const STEER_STAGES: ReadonlySet<Stage> = new Set(["queued", "triage", "investigating", "implementing", "verifying", "pr"]);

/** Steers and interrupts, oldest first (contract §3.1). A steer is never dropped: one its turn did not apply becomes a turn of its own. */
export function decideControl(p: JobProgress, _reads: RunMemory, now: Date): JobStep | null {
  if (p.intents.stop) return null;
  const sandboxId = p.attempt.sandbox.state === "attached" ? p.attempt.sandbox.sandboxId : null;
  const live = p.live;
  const pollPending = () => wait(new Date(now.getTime() + JOB_LIMITS.pendingTurnPollMs), "turn");
  const controls = p.intents.controls;
  // An interrupt is for the turn live when it was recorded; a blocked steer never holds it back for a later turn.
  for (const control of controls) {
    if (control.kind !== "interrupt" || control.settled || control.delivered) continue;
    const forThisTurn = live !== null && live.requestedAt <= control.requestedAt;
    if (!forThisTurn) return { kind: "record", fact: { kind: "control_settled", control: control.id, result: "no_turn" } };
    return live.state === "running" && sandboxId ? { kind: "deliver_control", control, turn: live.id, sandboxId } : pollPending();
  }
  for (const [i, control] of controls.entries()) {
    if (control.settled || control.kind !== "steer" || steerApplied(control, p.attempt.turns)) continue;
    if (control.delivered && p.attempt.turns.some((t) => t.id === control.delivered?.turn && isLive(t))) continue;
    if (controls.slice(i + 1).some((later) => later.kind === "interrupt" && later.delivered)) {
      return { kind: "record", fact: { kind: "control_settled", control: control.id, result: "superseded_by_interrupt" } };
    }
    if (live) return live.state === "running" && sandboxId ? { kind: "deliver_control", control, turn: live.id, sandboxId } : pollPending();
    if (isTerminal(p)) return { kind: "record", fact: { kind: "control_settled", control: control.id, result: "no_turn" } };
    const latest = p.attempt.turns.at(-1);
    if (!latest || p.job.stage === "waiting" || (latest.state === "done" && (latest.pr === "none" || latest.pr === "dispatched"))) return null;
    if (p.capacity === "full") return wait(new Date(now.getTime() + JOB_LIMITS.slotPollMs), "slot");
    const prompt = composeTurnPrompt({ kind: "steer", message: control.text ?? "", job: turnOrigin(p) });
    return p.job.stage === "pr"
      ? { kind: "request_turn", kindOf: "changes", cause: { kind: "changes", from: "owner", control: control.id }, prompt, move: { stage: "implementing", eventId: factoryEventId("changes", "owner", control.id) } }
      : { kind: "request_turn", kindOf: "steer", cause: { kind: "steer", control: control.id }, prompt, move: null };
  }
  return null;
}

const later = (now: Date, ms: number) => new Date(now.getTime() + ms);

export const snapshotOf = ({ at: _, ...snapshot }: PrObservation): PrSnapshot => snapshot;

const canReread = (reads: RunMemory) => reads.unknownRereads < MERGEABILITY_POLL.rereads && reads.githubGets < GITHUB_READS.perRun;

/**
 * When the no-CI grace turns a head's checks from pending to none or, once passed checks have settled, to success: only a
 * head with no check yet and checks that all passed read pending with no names. Null for any other checks.
 */
const graceEndsAt = (p: Pick<JobProgress, "pr">, read: PrObservation): Date | null =>
  read.checks.kind === "read" && read.checks.value.kind === "pending" && read.checks.value.names.length === 0
    ? new Date((p.pr?.headSeenAt.get(read.headSha) ?? read.at).getTime() + DEFAULT_NO_CI_GRACE_MS)
    : null;

/**
 * A hint after the run's full read makes it stale, and so does the grace ending after it, since the checks were classified
 * before. A mergeability re-read refreshes only the pull, so it never counts as newer.
 */
const currentRead = (p: JobProgress, reads: RunMemory, now: Date): PrObservation | null => {
  if (!reads.pr) return null;
  const readAt = reads.prReadAt ?? reads.pr.at;
  const graceEnds = graceEndsAt(p, reads.pr);
  const stale = (p.wake.hintedAt && readAt < p.wake.hintedAt) || (graceEnds && readAt < graceEnds && graceEnds <= now);
  return stale ? null : reads.pr;
};

const mergeabilityDue = (p: JobProgress, pr: PrObservation, reads: RunMemory, now: Date) =>
  p.job.stage === "pr" && pr.state === "open" && pr.mergeable === "unknown" && canReread(reads) && now.getTime() >= pr.at.getTime() + MERGEABILITY_POLL.everyMs;

const retryStoppedWaitingForPush = (p: JobProgress, reads: RunMemory, now: Date) => p.job.stage === "failed" && p.retry !== null && waitForInFlightPr(p, p.retry.at, reads, now) === null;

export function decideSettle(p: JobProgress, reads: RunMemory, now: Date): JobStep | null {
  const pr = p.pr;
  if (!pr || p.job.stage === "merged" || p.live || (p.attempt.turns.at(-1)?.pr === "dispatched" && !retryStoppedWaitingForPush(p, reads, now))) return null;
  const watchEnd = p.job.stage === "failed" ? p.job.stageAt.getTime() + JOB_LIMITS.failedPrWatchMs : Infinity;
  // The wake at the window's end still reads once, so a merge in its last hour is seen.
  const poll = (ms: number) => (now.getTime() >= watchEnd ? null : wait(new Date(Math.min(watchEnd, now.getTime() + ms)), "pr"));
  if (reads.prUnreadable) return poll(reads.prUnreadable.retryMs);
  const read = currentRead(p, reads, now);
  if (!read || read.number !== pr.number) {
    // A head that moved under a re-read needs a full read the run's budget may no longer cover.
    return reads.githubGets + GITHUB_READS.fullObserve <= GITHUB_READS.perRun ? { kind: "observe_pr", number: pr.number, only: null } : poll(JOB_LIMITS.busyPrPollMs);
  }
  if (mergeabilityDue(p, read, reads, now)) return { kind: "observe_pr", number: pr.number, only: "mergeability" };
  const fingerprint = fingerprintOf(snapshotOf(read));
  if (fingerprint !== pr.observed?.fingerprint) return { kind: "record", fact: { kind: "pr_observed", observation: read, fingerprint, headOwned: p.attempt.ownedHeads.has(read.headSha) } };
  if (read.state === "merged") return p.merge || openMergeEffect(p) ? null : { kind: "record", fact: { kind: "human_merge", observation: read } };
  if (read.state === "closed") return p.job.stage === "failed" || p.intents.stop ? null : { kind: "request_stop", reason: "pr_closed" };
  return p.job.stage === "pr" ? null : poll(JOB_LIMITS.quietPrPollMs);
}

function prToDecide(p: JobProgress, reads: RunMemory, now: Date): { pr: PrView; read: PrObservation } | null {
  const read = currentRead(p, reads, now);
  return p.job.stage !== "pr" || !p.pr || !read || read.state !== "open" || p.live || p.intents.stop ? null : { pr: p.pr, read };
}

export function decidePr(p: JobProgress, reads: RunMemory, now: Date): JobStep | null {
  const at = prToDecide(p, reads, now);
  return at && (decideLoops(p, at.read, reads, now) ?? verdictAt(p, at, reads, now));
}

export function decideVerdict(p: JobProgress, reads: RunMemory, now: Date): JobStep | null {
  const at = prToDecide(p, reads, now);
  return at && verdictAt(p, at, reads, now);
}

function decideLoops(p: JobProgress, read: PrObservation, reads: RunMemory, now: Date): JobStep | null {
  if (!p.attempt.ownedHeads.has(read.headSha) || read.checks.kind !== "read") return null;
  return decideConflict(p, read, now) ?? decideCiFix(p, read, reads, now) ?? decideReview(p, read, reads, now);
}

function verdictAt(p: JobProgress, { pr, read }: { pr: PrView; read: PrObservation }, reads: RunMemory, now: Date): JobStep {
  const graceEnds = graceEndsAt(p, read)?.getTime() ?? Infinity;
  const mergeabilityWait = (at: number) => wait(new Date(graceEnds > now.getTime() ? Math.min(at, graceEnds) : at), "mergeability");
  if (read.mergeable === "unknown" && canReread(reads)) return mergeabilityWait(read.at.getTime() + MERGEABILITY_POLL.everyMs);
  const verdict = decideMerge(mergeInputOf(p, read, now));
  const fingerprint = hashOf({ headSha: read.headSha, ...verdict });
  if (p.decision?.fingerprint !== fingerprint) return { kind: "record", fact: { kind: "merge_decided", headSha: read.headSha, verdict, fingerprint } };
  if (read.mergeable === "unknown") return mergeabilityWait(now.getTime() + MERGEABILITY_POLL.thenMs);
  const seenAt = pr.headSeenAt.get(read.headSha) ?? read.at;
  if (verdict.outcome === "pending" || (p.attempt.ownedHeads.has(read.headSha) && read.checks.kind === "read" && read.checks.value.kind === "pending")) return wait(ciWakeAt(p, read, seenAt, now), "ci");
  const quiet = wait(later(now, now.getTime() - seenAt.getTime() < JOB_LIMITS.freshHeadMs ? ciPollMs(p, now) : JOB_LIMITS.quietPrPollMs), "owner");
  const why = verdict.outcome === "handover" ? (verdict.blockers[0] ?? verdict.reasons[0]) : undefined;
  return why ? { ...quiet, handover: why } : quiet;
}

export const webhooksQuiet = (lastDeliveryAt: Date | null, now: Date): boolean => lastDeliveryAt === null || now.getTime() - lastDeliveryAt.getTime() >= JOB_LIMITS.webhooksQuietMs;

export const ciPollMs = (p: Pick<JobProgress, "webhooks">, now: Date): number => (webhooksQuiet(p.webhooks.lastDeliveryAt, now) ? JOB_LIMITS.ciPollWebhooksQuietMs : JOB_LIMITS.ciPollMs);

/**
 * How long after a head is first seen a pending verdict changes with no new GitHub event, so no webhook would wake the
 * job: the grace ends (a head with no check yet counts as having no CI, and passed checks with none required settle into
 * success), checks still running time out, and Bugbot's wait ends.
 */
function pendingDeadlinesMs(p: Pick<JobProgress, "policy">, read: PrObservation): number[] {
  const checks = read.checks.kind === "read" ? read.checks.value : null;
  return [
    ...(checks?.kind === "pending" && checks.names.length === 0 ? [DEFAULT_NO_CI_GRACE_MS] : []),
    ...(checks?.kind === "pending" ? [CHECKS_TIMEOUT_MS] : []),
    ...(p.policy.requireBugbot && read.bugbot.state === "pending" ? [BUGBOT_WAIT_MS] : []),
  ];
}

/** The CI fallback poll, brought forward to the next deadline that changes the verdict on its own. */
export function ciWakeAt(p: Pick<JobProgress, "webhooks" | "policy">, read: PrObservation, seenAt: Date, now: Date): Date {
  const deadlines = pendingDeadlinesMs(p, read)
    .map((ms) => seenAt.getTime() + ms)
    .filter((at) => at > now.getTime());
  return new Date(Math.min(now.getTime() + ciPollMs(p, now), ...deadlines));
}

export function mergeInputOf(p: JobProgress, read: PrObservation, now: Date): MergeInput {
  const seenAt = p.pr?.headSeenAt.get(read.headSha) ?? read.at;
  return {
    pr: read,
    baseBranch: p.attempt.baseBranch,
    headOwned: p.attempt.ownedHeads.has(read.headSha),
    assessment: p.pr?.assessments.get(read.headSha) ?? null,
    limits: loopReasons(p, read),
    refused: refusedAt(p, read.headSha),
    autonomy: p.policy.autonomy,
    requireBugbot: p.policy.requireBugbot,
    waitedMs: now.getTime() - seenAt.getTime(),
    purpose: purposeOf(p.job.id),
  };
}

function refusedAt(p: JobProgress, head: string): string | null {
  let why: string | null = null;
  for (const v of p.effects.values()) {
    if (v.effect.op !== "merge_pr" || v.effect.headSha !== head || v.state.state !== "done") continue;
    const result = v.state.result;
    if (result.kind === "blocked") why = refusedReason(result.message);
    else if (result.kind === "refused") why = refusedReason(result.reasons.join(" "));
  }
  return why;
}

export const STOPPED_MERGE = "The job was stopped, so the factory did not merge.";
export const MERGED_ON_GITHUB = "The PR was merged on GitHub, so the factory did not merge it.";

const openMergeEffect = (p: JobProgress) => [...p.effects.values()].find((v) => v.effect.op === "merge_pr" && isOpenEffect(v) && !(driverOf(p) && waitsForDriver(p, v))) ?? null;

export function decideEffects(p: JobProgress, reads: RunMemory, now: Date): JobStep | null {
  return effectStep(p, reads, now, "all");
}

export function decideHumanEffects(p: JobProgress, reads: RunMemory, now: Date): JobStep | null {
  return effectStep(p, reads, now, "human");
}

type EffectScope = "all" | "human";

const ownerMerge = (e: Effect) => e.op === "merge_pr" && e.via === "owner";

const haltedMerge = (p: JobProgress, v: EffectView) => v.effect.op === "merge_pr" && (p.intents.stop !== null || isTerminal(p));

const waitsForDriver = (p: JobProgress, v: EffectView) => !haltedMerge(p, v) && !ownerMerge(v.effect);

/** Ops whose decider plans and retries them itself, so the generic effect loop leaves them alone. */
const OWN_DECIDER: ReadonlySet<Effect["op"]> = new Set(["close_pr", "source_note"]);

function effectStep(p: JobProgress, reads: RunMemory, now: Date, scope: EffectScope): JobStep | null {
  const waits: Wait[] = [];
  const read = currentRead(p, reads, now);
  const affordable = (op: Effect["op"]) => affordableGets(reads, EFFECT_GETS[op]);
  const perform = (effect: Effect, attempt: number, fresh: boolean): JobStep | null => {
    if (!affordable(effect.op)) {
      waits.push(wait(later(now, JOB_LIMITS.busyPrPollMs), "effect"));
      return null;
    }
    if (effect.op !== "merge_pr") return { kind: "perform_effect", effect, attempt, fresh, gate: null };
    if (!read || read.number !== effect.number) return null;
    return { kind: "perform_effect", effect, attempt, fresh, gate: { ...mergeInputOf(p, read, now), observed: read } };
  };
  const skipped = (v: EffectView) => scope === "human" && waitsForDriver(p, v);
  const open = [...p.effects.values()].filter((v) => isOpenEffect(v) && !OWN_DECIDER.has(v.effect.op) && !(v.effect.op === "merge_pr" && p.merge));
  for (const v of open.sort((a, b) => Number(b.effect.op === "merge_pr") - Number(a.effect.op === "merge_pr"))) {
    const next = nextEffectAttempt(v.state, reads.runId, now);
    const halted = haltedMerge(p, v);
    if (skipped(v)) continue;
    if (next.kind === "give_up") return { kind: "give_up_effect", effect: v.effect, attempt: next.attempt, error: next.error };
    if (halted && (v.state.state === "retry" || (next.kind === "perform" && next.fresh))) {
      // An attempt may have reached GitHub before the stop: only a current read says whether it landed, so without one it waits.
      if (!read || v.effect.op !== "merge_pr" || read.number !== v.effect.number) continue;
      const landed = v.effect.op === "merge_pr" && read.state === "merged" && mergedByFactory(read, v.effect);
      if (!landed) return { kind: "cancel_effect", effect: v.effect, attempt: v.state.attempt, reason: read.state === "merged" ? MERGED_ON_GITHUB : STOPPED_MERGE };
      const step = perform(v.effect, next.kind === "perform" ? next.attempt : v.state.attempt + 1, next.kind === "perform" ? next.fresh : true);
      if (step) return step;
      continue;
    }
    if (next.kind === "wait") waits.push(wait(next.until, "effect"));
    if (next.kind !== "perform") continue;
    const step = perform(v.effect, next.attempt, next.fresh);
    if (step) return step;
  }
  const merge = wantedMerge(p, read);
  const mergeOpen = open.some((v) => v.effect.op === "merge_pr" && !skipped(v));
  if (merge && !mergeOpen && (scope === "all" || ownerMerge(merge))) {
    const step = perform(merge, 1, true);
    if (step) return step;
  }
  const comment = scope === "all" ? wantedComment(p) : null;
  if (comment && !p.effects.has(comment.id)) {
    const step = perform(comment, 1, true);
    if (step) return step;
  }
  return waits.reduce<Wait | null>((min, w) => (!min || (w.until && min.until && w.until < min.until) ? w : min), null);
}

function wantedMerge(p: JobProgress, read: PrObservation | null): Effect | null {
  if (p.merge || p.job.stage !== "pr" || p.intents.stop || !p.pr || !read || read.state !== "open" || read.number !== p.pr.number) return null;
  // GitHub computes mergeability in seconds: the press waits for it instead of being spent on a refusal.
  if (read.mergeable === "unknown") return null;
  const head = read.headSha;
  const base = { op: "merge_pr", number: read.number, headSha: head, method: MERGE_METHOD } as const;
  const approval = p.approvals.find((a) => a.headSha === head && !p.effects.has(mergeEffectId(p.job.id, head, { approval: a.requestId })));
  if (approval) return { ...base, id: mergeEffectId(p.job.id, head, { approval: approval.requestId }), via: "owner", approval: approval.requestId };
  const auto = mergeEffectId(p.job.id, head, "auto");
  if (editsWaitForATurn(p)) return null;
  if (p.decision?.headSha === head && p.decision.outcome === "merge" && !p.effects.has(auto)) return { ...base, id: auto, via: "auto", approval: null };
  return null;
}

const editsWaitForATurn = (p: JobProgress) =>
  p.commands.unpushed.length > 0 || p.intents.controls.some((c) => c.kind === "steer" && c.reason === "owner" && !c.settled && !steerApplied(c, p.attempt.turns));

export function wantedComment(p: JobProgress): Extract<Effect, { op: "pr_comment" }> | null {
  if (!p.pr) return null;
  const number = p.pr.number;
  if (p.merge?.via === "factory" && p.merge.sha) {
    const ended = p.merge.ended.at(-1);
    if (ended?.state === "reverted" || ended?.state === "revert_failed") {
      const cause = `${ended.state}-${ended.retry ? "retry" : "first"}`;
      return { op: "pr_comment", id: commentEffectId(p.job.id, number, cause), number, event: ended.state, cause };
    }
    return { op: "pr_comment", id: commentEffectId(p.job.id, number, `merged-${p.merge.sha}`), number, event: "merged", cause: p.merge.sha };
  }
  const d = p.decision;
  if (p.merge || !d) return null;
  if (p.intents.stop) return { op: "pr_comment", id: commentEffectId(p.job.id, number, "stopped"), number, event: "stopped", cause: "stopped" };
  if (d.outcome !== "handover" && d.outcome !== "would_merge") return null;
  return { op: "pr_comment", id: commentEffectId(p.job.id, number, `decided-${d.seq}`), number, event: "decided", cause: d.fingerprint };
}

const effectResult = (v: EffectView | undefined) => (v?.state.state === "done" ? v.state.result : null);

const failureOf = (v: EffectView): string | null => {
  if (v.state.state === "gave_up") return v.state.error;
  const result = effectResult(v);
  if (result?.kind === "blocked") return result.message;
  if (result?.kind === "refused") return result.reasons.join(" ");
  return null;
};

const SENT_BACK: ReadonlySet<StoredCause> = new Set(["conflict", "changes", "ci_failed"]);

const noteStarted = (p: JobProgress, note: SourceNote) => p.effects.has(noteEffectId(p.job.id, note));

const sentBackBefore = (p: JobProgress) => [...p.effects.values()].some((v) => v.effect.op === "source_note" && v.effect.note.kind === "moved" && v.effect.note.to === "started");

/**
 * In the order the thread should read them: the claim on attempt 1 or the retry on a later one, the question while it
 * waits, the pull request while it is open, a move back to started when the pull request is sent back and to review when
 * it returns, then how the attempt ended. A failure says why. A stop the person made from the
 * thread writes no comment, since they already know, and only marks the thread. A merge links its pull request.
 */
function wantedNotes(p: JobProgress): SourceNote[] {
  const notes: SourceNote[] = [p.attempt.n === 1 ? { kind: "claimed" } : { kind: "retried", attempt: p.attempt.n }];
  const question = p.job.stage === "waiting" ? p.question : null;
  if (question) {
    const options = question.options.slice(0, NOTE_LIMITS.options).map((o) => clipText(o, NOTE_LIMITS.option));
    notes.push({ kind: "question", questionId: question.id, text: clipText(question.text, NOTE_LIMITS.text), options });
  }
  const prNote = p.pr ? ({ kind: "pr", number: p.pr.number, url: p.pr.url } as const) : null;
  if (prNote && (p.job.stage === "pr" || (p.job.stage === "merged" && noteStarted(p, prNote)))) notes.push(prNote);
  const stageEventId = p.job.stageEventId;
  if (stageEventId && p.job.stageCause && SENT_BACK.has(p.job.stageCause)) notes.push({ kind: "moved", stageEventId, to: "started" });
  if (stageEventId && p.job.stage === "pr" && sentBackBefore(p)) notes.push({ kind: "moved", stageEventId, to: "review" });
  const last = p.attempt.n >= MAX_ATTEMPTS;
  if (p.job.stage === "failed" && stageEventId) {
    if (p.job.stageCause !== "stop") {
      const cause = p.job.stageCause;
      const why = isFailureCause(cause) ? failureText({ cause, outcome: p.attempt.turns.at(-1)?.outcome ?? null }) : "the job failed";
      notes.push({ kind: "failed", stageEventId, text: clipText(why, NOTE_LIMITS.failure), last });
    } else {
      notes.push({ kind: "stopped", stageEventId, last, ...(p.intents.stop?.reason === "source" && { fromThread: true as const }) });
    }
  }
  if (p.job.stage === "merged" && p.merge) notes.push({ kind: "merged", number: p.merge.number, url: pullUrl(p, p.merge.number) });
  return notes;
}

const NOTE_GITHUB_GETS: { readonly [S in ExternalSource]: number } = { github: EFFECT_GETS.source_note, linear: 0 };

/**
 * Writes back to the job's source thread. Its origin is world, so notes still go out while a person drives; a note that
 * gives up never blocks the job. Notes go out one at a time in order: one in flight or waiting to retry holds every later
 * one, so the thread ends in the state the last note implies.
 */
export function decideSourceNotes(p: JobProgress, reads: RunMemory, now: Date): JobStep | null {
  const ref = sourceRefOf(p.job.id);
  if (!ref) return null;
  const wanted = wantedNoteIds(p);
  // A note no longer wanted, such as a failure note after a person merged, may still be writing: a later note waits for it.
  const unwantedLeases = [...p.effects.values()].flatMap((v) => (!wanted.has(v.effect.id) && writingElsewhere(v, reads.runId, now) && v.state.state === "in_flight" ? [v.state.leaseUntil] : []));
  for (const note of wantedNotes(p)) {
    const id = noteEffectId(p.job.id, note);
    const planned = p.effects.get(id);
    const next = planned ? nextEffectAttempt(planned.state, reads.runId, now) : ({ kind: "perform", attempt: 1, fresh: true } as const);
    if (next.kind === "settled") continue;
    if (next.kind === "give_up") return planned ? { kind: "give_up_effect", effect: planned.effect, attempt: next.attempt, error: next.error } : null;
    if (next.kind === "wait") return wait(next.until, "effect");
    if (unwantedLeases.length > 0) return wait(new Date(Math.min(...unwantedLeases.map((d) => d.getTime()))), "effect");
    const gets = NOTE_GITHUB_GETS[ref.source];
    if (gets > 0 && !affordableGets(reads, gets)) return wait(later(now, JOB_LIMITS.busyPrPollMs), "effect");
    return { kind: "perform_effect", effect: planned?.effect ?? { op: "source_note", id, note }, attempt: next.attempt, fresh: next.fresh, gate: null };
  }
  return null;
}

export function decideWatchStep(p: JobProgress, reads: RunMemory, now: Date): JobStep | null {
  const m = p.merge;
  if (!m || m.via !== "factory" || !m.sha || !m.method || p.job.stage !== "merged") return null;
  const first = m.ended.find((e) => !e.retry);
  const retry = first?.state === "revert_failed" && m.retry !== null;
  if ((first && !retry) || m.ended.some((e) => e.retry)) return null;
  const end = (state: WatchEnd, detail: string, revertNumber: number | null, compared: string | null = null): JobStep => ({
    kind: "record",
    fact: { kind: "watch_ended", mergeId: m.id, state, retry, compared, detail: clipText(detail, WATCH_DETAIL_MAX), revertNumber },
  });
  const affordable = (gets: number) => affordableGets(reads, gets);
  const overBudget = wait(later(now, JOB_LIMITS.busyPrPollMs), "watch");

  const revert = p.effects.get(revertEffectId(m.id, retry));
  const revertMerge = p.effects.get(revertMergeEffectId(m.id, retry));
  if (revertMerge) {
    if (isOpenEffect(revertMerge) || revertMerge.effect.op !== "merge_revert") return null;
    const failed = failureOf(revertMerge);
    if (failed !== null) return end("revert_failed", failed, revertMerge.effect.revertNumber, revertMerge.effect.comparedSha);
    const { revertNumber, comparedSha, failed: names } = revertMerge.effect;
    return end("reverted", `Reverted in #${revertNumber}: ${p.attempt.baseBranch} went red at ${m.sha.slice(0, 7)} (${names.join(", ")}).`, revertNumber, comparedSha);
  }
  if (revert) {
    if (isOpenEffect(revert) || revert.effect.op !== "revert_pr") return null;
    const failed = failureOf(revert);
    if (failed !== null) return end("revert_failed", failed, null, revert.effect.comparedSha);
    const opened = effectResult(revert);
    if (opened?.kind !== "revert_opened") return end("revert_failed", "The revert effect ended without a revert PR.", null, revert.effect.comparedSha);
    if (!affordable(EFFECT_GETS.merge_revert)) return overBudget;
    const { mergeId, number, redSha, comparedSha, failed: names } = revert.effect;
    const effect: EffectOf<"merge_revert"> = { op: "merge_revert", id: revertMergeEffectId(m.id, retry), mergeId, number, revertNumber: opened.number, revertHead: opened.headSha, method: m.method, redSha, comparedSha, failed: names };
    return { kind: "perform_effect", effect, attempt: 1, fresh: true, gate: null };
  }
  const openRevert = (redSha: string, failed: string[], comparedSha: string | null): JobStep => {
    if (!affordable(EFFECT_GETS.revert_pr)) return overBudget;
    const effect: EffectOf<"revert_pr"> = { op: "revert_pr", id: revertEffectId(m.id, retry), mergeId: m.id, retry, number: m.number, redSha, comparedSha, failed };
    return { kind: "perform_effect", effect, attempt: 1, fresh: true, gate: null };
  };
  if (retry) {
    const tried = p.effects.get(revertEffectId(m.id, false))?.effect;
    return tried?.op === "revert_pr" ? openRevert(m.sha, tried.failed, tried.comparedSha) : openRevert(m.sha, [], null);
  }

  const compare = comparedCommitOf({ method: m.method, mainBefore: m.mainBefore });
  if (!compare) return end("expired", `A rebase merge without ${p.attempt.baseBranch}'s earlier head cannot be judged, so nothing is reverted.`, null);
  const read = reads.main?.mergeId === m.id ? reads.main : null;
  if (!read && now >= watchUntil(m)) return end("expired", `The watch window ended before ${p.attempt.baseBranch} was judged, so nothing is reverted.`, null);
  const hinted = p.wake.hintedAt !== null && read !== null && ("main" in read ? read.main.at : read.at) < p.wake.hintedAt;
  if (!read || hinted) return affordable(OBSERVE_MAIN_GETS) ? { kind: "observe_main", mergeId: m.id, sha: m.sha, compare } : overBudget;
  if ("failed" in read) {
    if (now >= watchUntil(m)) return end("expired", `The checks on ${p.attempt.baseBranch} could not be read before the watch ended: ${read.failed}`, null);
    return wait(new Date(Math.min(watchUntil(m).getTime(), now.getTime() + WATCH.pollMs)), "watch");
  }
  const verdict = decideWatch({ at: m.at, branch: p.attempt.baseBranch }, read.main, read.compared, now);
  switch (verdict.kind) {
    case "wait":
      return wait(verdict.until, "watch");
    case "end":
      return end(verdict.state, verdict.detail, null, read.compared?.sha ?? null);
    case "revert":
      return openRevert(m.sha, verdict.failed, read.compared?.sha ?? null);
  }
}

export type LoopKind = "ci_fix" | "conflict" | "review";

const ROUNDS: Readonly<Record<LoopKind, number>> = { ci_fix: JOB_LIMITS.ciFixRounds, conflict: JOB_LIMITS.conflictRounds, review: JOB_LIMITS.reviewRounds };

const isRoundOf = (cause: TurnCause, kind: LoopKind) => (kind === "review" ? cause.kind === "changes" && cause.from === "review" : cause.kind === kind);

export function roundsOf(turns: readonly Pick<TurnView, "cause">[], kind: LoopKind): number {
  return turns.filter((t) => isRoundOf(t.cause, kind)).length;
}

export const REVIEW_GAVE_UP = `The review loop gave up after ${JOB_LIMITS.reviewRounds} rounds.`;

export const conflictGaveUp = (baseBranch: string) => `The pull request still conflicts with ${baseBranch} after ${JOB_LIMITS.conflictRounds} conflict rounds.`;

export const ciGaveUp = (failing: readonly string[]) => `CI still fails after ${JOB_LIMITS.ciFixRounds} fix rounds${failing.length > 0 ? `: ${failing.join(", ")}` : "."}`;

export const loopLimitOf = (p: Pick<JobProgress, "attempt">, kind: LoopKind): boolean =>
  p.attempt.turns.length >= JOB_LIMITS.turnsPerAttempt || roundsOf(p.attempt.turns, kind) >= ROUNDS[kind];

const hadRoundAt = (p: JobProgress, kind: "ci_fix" | "conflict", head: string) => p.attempt.turns.some((t) => t.cause.kind === kind && t.cause.head === head);

export function loopReasons(p: JobProgress, read: PrObservation): string[] {
  const head = read.headSha;
  const failing = read.checks.kind === "read" && read.checks.value.kind === "failure" ? read.checks.value.failed.map((f) => f.name) : null;
  const conflicting = read.mergeable === "conflicting";
  const reasons: string[] = [];
  if (p.attempt.turns.length >= JOB_LIMITS.turnsPerAttempt) reasons.push(`This attempt reached ${JOB_LIMITS.turnsPerAttempt} turns.`);
  if (failing && hadRoundAt(p, "ci_fix", head)) reasons.push(`CI still fails at ${head.slice(0, 7)}, which already had its fix round: ${failing.join(", ")}`);
  else if (roundsOf(p.attempt.turns, "ci_fix") >= ROUNDS.ci_fix) reasons.push(failing ? ciGaveUp(failing) : `The CI fix loop used all ${ROUNDS.ci_fix} rounds.`);
  if (conflicting && hadRoundAt(p, "conflict", head)) reasons.push(`The pull request still conflicts with ${p.attempt.baseBranch} at ${head.slice(0, 7)}, which already had its conflict round.`);
  else if (roundsOf(p.attempt.turns, "conflict") >= ROUNDS.conflict) reasons.push(conflicting ? conflictGaveUp(p.attempt.baseBranch) : `The conflict loop used all ${ROUNDS.conflict} rounds.`);
  if (roundsOf(p.attempt.turns, "review") >= ROUNDS.review) reasons.push(pendingReviewOf(read.reviews, p.attempt.turns) ? REVIEW_GAVE_UP : `The review loop used all ${ROUNDS.review} rounds.`);
  return reasons;
}

interface LoopPlan {
  kindOf: TurnKind;
  cause: TurnCause;
  move: TurnMove;
  need: EvidenceNeed;
  compose: (evidence: Evidence | null, unavailable: string | null) => string;
}

function requestWithEvidence(p: JobProgress, reads: RunMemory, now: Date, plan: LoopPlan): JobStep {
  if (p.capacity === "full") return wait(later(now, JOB_LIMITS.slotPollMs), "slot");
  const got = reads.evidence?.key === plan.need.key ? reads.evidence : null;
  if (!got) return { kind: "collect_evidence", need: plan.need };
  if ("failed" in got && got.failed === "outage") return wait(later(now, JOB_LIMITS.busyPrPollMs), "pr");
  const prompt = "read" in got ? plan.compose(got.read, null) : plan.compose(null, got.reason);
  return { kind: "request_turn", kindOf: plan.kindOf, cause: plan.cause, prompt, move: plan.move };
}

function decideCiFix(p: JobProgress, read: PrObservation, reads: RunMemory, now: Date): JobStep | null {
  if (read.checks.kind !== "read" || read.checks.value.kind !== "failure") return null;
  const failed = read.checks.value.failed;
  const head = read.headSha;
  if (hadRoundAt(p, "ci_fix", head) || loopLimitOf(p, "ci_fix")) return null;
  const round = roundsOf(p.attempt.turns, "ci_fix") + 1;
  const cause: TurnCause = { kind: "ci_fix", head, round };
  const loop = { pr: read.number, round, of: JOB_LIMITS.ciFixRounds };
  return requestWithEvidence(p, reads, now, {
    kindOf: "ci_fix",
    cause,
    move: { stage: "implementing", eventId: factoryEventId("ci_failed", head) },
    need: { kind: "ci", key: causeKey(cause), number: read.number, head, failed },
    compose: (evidence, unavailable) => {
      const ci = evidence?.kind === "ci" ? evidence.ci : { checks: [], unread: [], unavailable };
      return composeTurnPrompt({ kind: "ci_fix", head, loop, evidence: ci, job: turnOrigin(p) });
    },
  });
}

function decideConflict(p: JobProgress, read: PrObservation, now: Date): JobStep | null {
  if (read.mergeable !== "conflicting") return null;
  const head = read.headSha;
  if (hadRoundAt(p, "conflict", head) || loopLimitOf(p, "conflict")) return null;
  if (p.capacity === "full") return wait(later(now, JOB_LIMITS.slotPollMs), "slot");
  const round = roundsOf(p.attempt.turns, "conflict") + 1;
  return {
    kind: "request_turn",
    kindOf: "conflict",
    cause: { kind: "conflict", head, round },
    prompt: composeTurnPrompt({ kind: "conflict", loop: { pr: read.number, round, of: JOB_LIMITS.conflictRounds }, baseBranch: p.attempt.baseBranch, job: turnOrigin(p) }),
    move: { stage: "implementing", eventId: factoryEventId("conflict", head) },
  };
}

const isBot = (login: string) => login.endsWith("[bot]");

type Review = PrSnapshot["reviews"][number];

/** The newest human review asking for changes that no later approval cleared and no review turn answered or followed. */
export function pendingReviewOf(reviews: readonly Review[], turns: readonly Pick<TurnView, "cause" | "requestedAt">[]): Review | null {
  const reviewTurns = turns.filter((t) => t.cause.kind === "changes" && t.cause.from === "review");
  const lastChanges = reviewTurns.at(-1)?.requestedAt ?? null;
  const answered = new Set(reviewTurns.flatMap((t) => (t.cause.kind === "changes" && t.cause.from === "review" ? [t.cause.review] : [])));
  const cleared = (i: number, by: string) => reviews.slice(i + 1).some((later) => later.by === by && (later.state === "approved" || later.state === "dismissed"));
  return (
    reviews.findLast(
      (r, i) =>
        r.human &&
        !isBot(r.by) &&
        (r.state === "changes_requested" || (r.state === "commented" && r.body.trim() !== "")) &&
        (!lastChanges || new Date(r.at) > lastChanges) &&
        !answered.has(r.id) &&
        !cleared(i, r.by),
    ) ?? null
  );
}

function decideReview(p: JobProgress, read: PrObservation, reads: RunMemory, now: Date): JobStep | null {
  const review = pendingReviewOf(read.reviews, p.attempt.turns);
  if (!review || loopLimitOf(p, "review")) return null;
  const cause: TurnCause = { kind: "changes", from: "review", review: review.id };
  const loop = { pr: read.number, round: roundsOf(p.attempt.turns, "review") + 1, of: JOB_LIMITS.reviewRounds };
  return requestWithEvidence(p, reads, now, {
    kindOf: "changes",
    cause,
    move: { stage: "implementing", eventId: factoryEventId("changes", "review", review.id) },
    need: { kind: "review", key: causeKey(cause), number: read.number, review },
    compose: (evidence, unavailable) => {
      const quoted = evidence?.kind === "review" ? evidence.review : reviewEvidenceOf(review, [], unavailable);
      return composeTurnPrompt({ kind: "review", loop, evidence: quoted, job: turnOrigin(p) });
    },
  });
}

/** openPr collects and pushes the checkout, so a command waits for it as for a turn. */
const pushingPr = (p: JobProgress) => p.attempt.turns.at(-1)?.pr === "dispatched";

/** A PR waits only for a running command: a requested one waits for the PR (decideCommand row 1), and the two must not wait on each other. */
const waitsForCommand = (step: JobStep, command: OpenCommand) => step.kind === "request_turn" || (command.runId !== null && (step.kind === "dispatch_pr" || step.kind === "revive_pr"));

const liveSandbox = ({ attempt }: JobProgress): SandboxId | null => (attempt.sandbox.state === "attached" && !attempt.released ? attempt.sandbox.sandboxId : null);

export function decideCommand(p: JobProgress, reads: RunMemory, now: Date): JobStep | null {
  const command = p.commands.open;
  if (!command) return null;
  if (command.runId === null) {
    if (p.live || pushingPr(p)) return wait(later(now, COMMAND_POLL_MS), "turn");
    const sandboxId = liveSandbox(p);
    if (!sandboxId) return { kind: "record", fact: { kind: "command_ended", command: command.id, outcome: "refused" } };
    return { kind: "dispatch_command", command: command.id, sandboxId };
  }
  const run = reads.runs.get(command.runId);
  if (run === undefined) return { kind: "check_run", runId: command.runId };
  if (!RUN_IS_OVER[run]) return wait(later(now, COMMAND_POLL_MS), "command");
  const past = command.startedAt != null && now.getTime() >= command.startedAt.getTime() + COMMAND_STOP_DEADLINE_MS;
  const sandboxDone = isTerminal(p) || p.intents.stop !== null;
  return { kind: "end_lost_command", command: command.id, sandboxId: liveSandbox(p), deadline: past ? (sandboxDone ? "terminate" : "leave") : null };
}

/**
 * The pinned recipe's checks run once per head of the attempt, in a sandbox of their own (the runChecks task). A run that
 * is over without checks.finished is recorded as lost under the same key a result would take, so the head is not started
 * again: the queue hands back the same run for a repeated key.
 */
export function decideChecks(p: JobProgress, reads: RunMemory, now: Date): JobStep | null {
  const head = p.pr?.head;
  if (!p.checks.planned || !head || isTerminal(p) || p.intents.stop) return null;
  if (p.checks.finished.has(head)) return null;
  const run = p.checks.started.get(head);
  if (!run) return { kind: "start_checks", sha: head };
  const status = reads.runs.get(run.runId);
  if (status === undefined) {
    const due = later(run.startedAt, JOB_LIMITS.checksPollMs);
    return now < due ? wait(due, "checks") : { kind: "check_run", runId: run.runId };
  }
  return RUN_IS_OVER[status] ? { kind: "record", fact: { kind: "checks_lost", sha: head, status } } : wait(later(now, JOB_LIMITS.checksPollMs), "checks");
}

type Decide = (p: JobProgress, reads: RunMemory, now: Date) => JobStep | null;

export interface Decider {
  name: string;
  decide: Decide;
  held?: Decide;
}

export const DECIDERS: readonly Decider[] = [
  { name: "decideStop", decide: decideStop },
  { name: "decideRelease", decide: decideRelease },
  { name: "decideControl", decide: decideControl },
  { name: "decideTurnHealth", decide: decideTurnHealth },
  { name: "decidePrDispatch", decide: decidePrDispatch },
  { name: "decidePrRetry", decide: decidePrRetry },
  { name: "decideSettle", decide: decideSettle },
  { name: "decideChecks", decide: decideChecks },
  { name: "decideRetry", decide: decideRetry },
  { name: "decideQuestion", decide: decideQuestion },
  { name: "decideStart", decide: decideStart },
  { name: "decideCommand", decide: decideCommand },
  { name: "decidePr", decide: decidePr, held: decideVerdict },
  { name: "decideEffects", decide: decideEffects, held: decideHumanEffects },
  { name: "decideSourceNotes", decide: decideSourceNotes },
  { name: "decideWatchStep", decide: decideWatchStep },
];

export function nextJobStep(p: JobProgress, reads: RunMemory, now: Date): JobStep {
  const waits: Wait[] = [];
  const held = driverOf(p) !== null;
  for (const d of DECIDERS) {
    const step = (held && d.held ? d.held : d.decide)(p, reads, now);
    if (!step) continue;
    if (step.kind === "wait") {
      waits.push(step);
      continue;
    }
    if (held && originOf(step) === "factory") {
      waits.push(wait(null, "driver"));
      continue;
    }
    if (p.commands.open && waitsForCommand(step, p.commands.open)) {
      waits.push(wait(later(now, COMMAND_POLL_MS), "command"));
      continue;
    }
    return step;
  }
  const earliest = waits.reduce<Wait | null>((min, w) => (w.until && (!min?.until || w.until < min.until) ? w : min), null);
  const chosen = earliest ?? waits[0] ?? wait(null, hasStartedTurn(p) ? "turn" : "settled");
  return chosen.on !== "slot" && waits.some((w) => w.on === "slot") ? { ...chosen, slot: true } : chosen;
}
