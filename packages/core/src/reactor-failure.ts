import type { EffectOp } from "./effects";

/** A job whose reactor run keeps throwing is tried again after 1, 2, 4… minutes, never more than an hour apart. */
export const REACTOR_BACKOFF = { firstMs: 60_000, factor: 2, maxMs: 60 * 60_000 } as const;

/** How many failures in a row make a job stuck to a person: one failure is often a blip the next run clears. */
export const REACTOR_STUCK_AFTER = 3;

export const REACTOR_LIMITS = { step: 100, error: 500 } as const;

/**
 * The newest failure of a job's reactor in the current attempt. `retryAt` is when the job runs again; null when an effect
 * gave up for good, which stays until the next attempt or a dismiss, because no later run clears it.
 */
export interface ReactorFailure {
  step: string;
  error: string;
  n: number;
  since: Date;
  at: Date;
  retryAt: Date | null;
}

/**
 * What a job's reactor has on record for the current attempt, as two separate facts: `running`, the failures in a row that
 * the next run may clear, and `gaveUp`, the newest thing the reactor gave up on for good, which stays until the next
 * attempt or a dismiss. A new failure never replaces a give-up, and a recovery clears only `running`.
 */
export interface ReactorFailures {
  running: ReactorFailure | null;
  gaveUp: ReactorFailure | null;
}

export const NO_REACTOR_FAILURES: ReactorFailures = { running: null, gaveUp: null };

/** Folds one reactor.failed or reactor.recovered into the record, the one rule the projection and the job page share. */
export function foldReactorFailure(f: ReactorFailures, event: { kind: "failed"; failure: ReactorFailure } | { kind: "recovered" }): ReactorFailures {
  if (event.kind === "recovered") return { ...f, running: null };
  return event.failure.retryAt === null ? { ...f, gaveUp: event.failure } : { ...f, running: event.failure };
}

/** The failure a person sees: a give-up stays shown; a run of failures shows once it is stuck. */
export function shownFailure(f: ReactorFailures): ReactorFailure | null {
  if (f.gaveUp) return f.gaveUp;
  return f.running && isReactorStuck(f.running) ? f.running : null;
}

export type ReactorFailureNext = { kind: "record"; failure: ReactorFailure } | { kind: "rate_limited"; retryAt: Date };

export const reactorBackoffMs = (n: number) => Math.min(REACTOR_BACKOFF.maxMs, REACTOR_BACKOFF.firstMs * REACTOR_BACKOFF.factor ** (n - 1));

/**
 * A failure counts once per backoff window: a run kicked again before `retryAt` (a hint, a queue retry) only puts the wake
 * back, so a hint storm on a broken job writes no fact per run.
 */
export function nextReactorFailure(running: ReactorFailure | null, failed: { step: string; error: string }, now: Date): ReactorFailureNext {
  if (running?.retryAt && now < running.retryAt) return { kind: "rate_limited", retryAt: running.retryAt };
  const n = (running?.n ?? 0) + 1;
  const failure = { step: failed.step.slice(0, REACTOR_LIMITS.step), error: failed.error.slice(0, REACTOR_LIMITS.error), n, since: running?.since ?? now, at: now };
  return { kind: "record", failure: { ...failure, retryAt: new Date(now.getTime() + reactorBackoffMs(n)) } };
}

export const isReactorStuck = (f: Pick<ReactorFailure, "n" | "retryAt"> | null): boolean => f !== null && (f.retryAt === null || f.n >= REACTOR_STUCK_AFTER);

const EFFECT_WORDS: Readonly<Record<EffectOp, string>> = {
  merge_pr: "merging the pull request",
  revert_pr: "opening the revert",
  merge_revert: "merging the revert",
  pr_comment: "commenting on the pull request",
  close_pr: "closing the pull request",
  source_note: "writing to the source thread",
};

const isEffectOp = (step: string): step is EffectOp => step in EFFECT_WORDS;

/** The sentence the job page and the inbox show. */
/** The step of a give-up for a lost command whose stop kept failing on a job that still needs its sandbox. */
export const UNSTOPPED_COMMAND_STEP = "stop_command";

export function reactorFailureText(f: Pick<ReactorFailure, "step" | "error" | "n" | "retryAt">): string {
  if (f.retryAt === null && f.step === UNSTOPPED_COMMAND_STEP) return `A command could not be stopped; the sandbox is left running: ${f.error}`;
  if (f.retryAt === null) return `The factory gave up on ${isEffectOp(f.step) ? EFFECT_WORDS[f.step] : f.step} after ${f.n} attempts: ${f.error}`;
  return `The factory keeps failing to advance this job: ${f.error}`;
}
