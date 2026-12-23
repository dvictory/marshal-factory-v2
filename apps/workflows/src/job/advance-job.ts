import { freshRunMemory, JobId, type RunMemory, nextJobStep, type WaitReason } from "@factory/core";
import { dropWake, isPruned, loadJobProgress, recordReactorFailure, recordReactorRecovered, scheduleWake } from "@factory/db";
import type { PrReader } from "@factory/github";
import { z } from "zod";
import type { JobDeps } from "./deps";
import { crashingHook, isCrash } from "./crash";
import { performJobStep } from "./perform";

export const AdvanceInput = z.strictObject({ job: JobId, ops: z.strictObject({ crashAt: z.string() }).partial().optional() });
export type AdvanceInput = z.infer<typeof AdvanceInput>;

/** `budget`: the run used its steps, and its wake is due now, so the next run goes on where it stopped. */
export type AdvanceResult = { job: JobId; waiting: WaitReason | "budget"; steps: number } | { job: JobId; pruned: true };

export const MAX_STEPS_PER_RUN = 20;

/** A wait this short (a pending turn about to run) sleeps in the run instead of leaving it to the cron's next minute. */
export const SHORT_WAIT = { minMs: 250, stepMs: 5_000, perRunMs: 60_000 } as const;

export async function advanceJob(given: JobDeps, input: AdvanceInput): Promise<AdvanceResult> {
  let reader: PrReader | null = null;
  let made: Promise<PrReader | null> | undefined;
  const deps: JobDeps = { ...given, crash: crashingHook(given.crash), prReader: () => (made ??= given.prReader().then((r) => (reader = r))) };
  const at = { step: "load" };
  try {
    return await advance(deps, input, at);
  } catch (error) {
    if (!isCrash(error)) await recordFailure(deps, input.job, at.step, error);
    throw error;
  } finally {
    if (reader) deps.log("github.reads", { job: input.job, ...(reader as PrReader).reads() });
  }
}

/**
 * A run that throws moves the job's wake to a capped backoff and records reactor.failed, so a broken job neither retries on
 * every reconcile tick nor fails out of sight. The error still fails the task, so the queue keeps its own retries and the worker its log.
 */
async function recordFailure(deps: JobDeps, job: JobId, step: string, error: unknown): Promise<void> {
  const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  try {
    const failed = await recordReactorFailure(deps.db, job, { step, error: message }, deps.clock());
    deps.log("reactor run failed", { job, step, error: message, recorded: failed?.recorded ?? null, retryAt: failed?.retryAt ?? null });
  } catch (cause) {
    deps.log("reactor could not record its failure", { job, step, error: message, cause: String(cause) });
  }
}

async function advance(deps: JobDeps, input: AdvanceInput, at: { step: string }): Promise<AdvanceResult> {
  if (await isPruned(deps.db, input.job)) {
    await dropWake(deps.db, input.job);
    return { job: input.job, pruned: true };
  }
  let reads: RunMemory = freshRunMemory(deps.runId);
  let slept = 0;
  let recovered = false;
  for (let n = 0; n < MAX_STEPS_PER_RUN; ) {
    at.step = "load";
    const progress = await loadJobProgress(deps.db, input.job, deps.maxRunning, { keptSandboxMs: deps.keptSandboxMs });
    at.step = "decide";
    const step = nextJobStep(progress, reads, deps.clock());
    at.step = step.kind;
    const waited = step.kind === "wait" ? { on: step.on, ...(step.handover ? { handover: step.handover } : {}) } : {};
    deps.log("job step", { job: input.job, step: step.kind, ...waited, jobVersion: progress.job.version, wakeVersion: progress.wake.version });
    if (step.kind !== "wait") {
      reads = await performJobStep(deps, progress, step, reads);
      n++;
      continue;
    }
    const failure = progress.reactorFailure;
    if (failure?.retryAt && !recovered) {
      recovered = true;
      deps.log("reactor recovered", { job: input.job, after: failure.n, recorded: await recordReactorRecovered(deps.db, progress, failure.n) });
      continue;
    }
    const ms = step.until ? Math.max(SHORT_WAIT.minMs, step.until.getTime() - deps.clock().getTime()) : Infinity;
    if (ms <= SHORT_WAIT.stepMs && slept + ms <= SHORT_WAIT.perRunMs) {
      await deps.sleep(ms);
      slept += ms;
      continue;
    }
    if ((await scheduleWake(deps.db, progress, step.until, { slot: step.on === "slot" || step.slot === true })) === "settled") return { job: input.job, waiting: step.on, steps: n };
  }
  at.step = "budget";
  const progress = await loadJobProgress(deps.db, input.job, deps.maxRunning, { keptSandboxMs: deps.keptSandboxMs });
  await scheduleWake(deps.db, progress, deps.clock());
  deps.log("reactor used its steps; the job's wake is due now", { job: input.job, steps: MAX_STEPS_PER_RUN });
  return { job: input.job, waiting: "budget", steps: MAX_STEPS_PER_RUN };
}
