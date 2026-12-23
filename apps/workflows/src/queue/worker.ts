import { type ClaimedRun, type ClaimLimits, claimTaskRuns, type Db, failTaskAttempt, finishTaskRun, heldTaskRuns, releaseTaskRun, renewTaskLeases, settleExpiredLeases } from "@factory/db";
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import type { AttemptOutcome, LaunchAttempt, RunningAttempt } from "./attempt";
import { NO_RETRY, type TaskRegistry } from "./registry";

export interface WorkerTimings {
  /** How often the queue is looked at, and so how soon a run starts and a cancelled one is killed. */
  pollMs: number;
  leaseMs: number;
  renewMs: number;
  /** How long a stopping worker lets its attempts finish before it cuts them short. */
  drainMs: number;
}

export const WORKER_TIMINGS: WorkerTimings = { pollMs: 500, leaseMs: 60_000, renewMs: 10_000, drainMs: 10_000 };

export interface WorkerDeps {
  db: Db;
  tasks: TaskRegistry;
  launch: LaunchAttempt;
  limits: ClaimLimits;
  timings?: Partial<WorkerTimings>;
  log: (msg: string, fields?: Record<string, unknown>) => void;
}

export interface Worker {
  owner: string;
  running(): number;
  /** Takes no more runs, gives the running ones `drainMs` to end, and puts the rest back in the queue. */
  stop(): Promise<void>;
}

interface Held {
  run: ClaimedRun;
  attempt: RunningAttempt;
  timeout: ReturnType<typeof setTimeout>;
  settled: Promise<void>;
  /** Set once the row is no longer this worker's to settle. */
  lost: boolean;
  releasing: boolean;
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function startWorker({ db, tasks, launch, limits, timings, log }: WorkerDeps): Worker {
  const { pollMs, leaseMs, renewMs, drainMs } = { ...WORKER_TIMINGS, ...timings };
  const owner = `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
  const held = new Map<string, Held>();
  let stopping = false;
  let renewedAt = 0;

  const definitionOf = (task: string) => tasks.get(task);
  const policyOf = (task: string) => definitionOf(task)?.retry ?? NO_RETRY;

  function begin(run: ClaimedRun): void {
    const definition = definitionOf(run.task);
    log("attempt started", { task: run.task, runId: run.id, attempt: run.attempt });
    const attempt: RunningAttempt = definition
      ? launch({ task: run.task, args: run.args, runId: run.id, attempt: run.attempt })
      : { outcome: Promise.resolve({ kind: "failed", error: `no task is named ${run.task}` }), kill: () => {} };
    const timeout = setTimeout(() => attempt.kill(`the attempt ran past its ${definition?.timeoutSeconds} s`), (definition?.timeoutSeconds ?? 0) * 1_000);
    const entry: Held = { run, attempt, timeout, settled: Promise.resolve(), lost: false, releasing: false };
    held.set(run.id, entry);
    entry.settled = attempt.outcome.then((outcome) => settle(entry, outcome)).finally(() => {
      clearTimeout(timeout);
      held.delete(run.id);
    });
  }

  /** Written until it lands or the lease is lost: an outcome that got away would run the whole attempt again. */
  async function settle(entry: Held, outcome: AttemptOutcome): Promise<void> {
    clearTimeout(entry.timeout);
    const { run } = entry;
    const giveUpAt = Date.now() + leaseMs;
    for (;;) {
      if (entry.lost) return log("attempt ended after its run was taken away", { task: run.task, runId: run.id, attempt: run.attempt });
      try {
        if (outcome.kind === "returned") {
          await finishTaskRun(db, run.id, owner, outcome.result);
          return log("attempt succeeded", { task: run.task, runId: run.id, attempt: run.attempt });
        }
        // Cut short by this worker's own stop: a task with retries starts over for free, one without must not run twice.
        if (entry.releasing && policyOf(run.task).maxRetries > 0) {
          await releaseTaskRun(db, run.id, owner);
          return log("attempt released", { task: run.task, runId: run.id, attempt: run.attempt });
        }
        const settled = await failTaskAttempt(db, run, owner, outcome.error, policyOf(run.task));
        return log("attempt failed", { task: run.task, runId: run.id, attempt: run.attempt, then: settled, error: outcome.error.slice(0, 500) });
      } catch (error) {
        log("could not settle an attempt", { runId: run.id, error: message(error) });
        if (Date.now() > giveUpAt) return;
        await sleep(pollMs);
      }
    }
  }

  /** Kills the attempts whose rows this worker no longer holds: cancelled, or taken over after an expired lease. */
  async function dropLost(): Promise<void> {
    if (held.size === 0) return;
    const before = [...held.values()];
    const due = Date.now() - renewedAt >= renewMs;
    const mine = due ? await renewTaskLeases(db, owner, leaseMs) : await heldTaskRuns(db, owner);
    if (due) renewedAt = Date.now();
    for (const entry of before) {
      if (mine.has(entry.run.id) || held.get(entry.run.id) !== entry) continue;
      entry.lost = true;
      entry.attempt.kill("the run was cancelled");
    }
  }

  async function poll(): Promise<void> {
    for (let settledAt = 0; ; ) {
      try {
        await dropLost();
        if (Date.now() - settledAt >= renewMs) {
          settledAt = Date.now();
          for (const { id, settled } of await settleExpiredLeases(db, policyOf)) log("settled a dead worker's attempt", { runId: id, then: settled });
        }
        const free = limits.running - held.size;
        if (!stopping && free > 0) for (const run of await claimTaskRuns(db, owner, free, limits, leaseMs)) begin(run);
      } catch (error) {
        log("the queue did not answer", { error: message(error) });
      }
      if (stopping && held.size === 0) return;
      await sleep(pollMs);
    }
  }

  const polling = poll();
  return {
    owner,
    running: () => held.size,
    async stop() {
      if (stopping) return polling;
      stopping = true;
      log("worker stopping", { running: held.size });
      await Promise.race([Promise.all([...held.values()].map((entry) => entry.settled)), sleep(drainMs, undefined, { ref: false })]);
      for (const entry of held.values()) {
        entry.releasing = true;
        entry.attempt.kill("the worker was stopped");
      }
      await polling;
    },
  };
}
