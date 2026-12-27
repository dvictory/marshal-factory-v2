import type { CommandId } from "./commands";
import type { AttemptNumber, JobId, RepoFullName, TurnId } from "./ids";
import type { ExternalSource } from "./source-ref";
import { isTerminalTurn, type TurnState } from "./turns";

export type TaskName = "runTurn" | "openPr" | "advanceJob" | "reconcile" | "configureWebhook" | "runCommand" | "connectLogin" | "syncRepo" | "buildBaseSnapshot" | "runChecks" | "buildWarmSnapshot" | "ingestSource" | "pollSources" | "retention" | "connectLinear" | "connectSlack" | "slackSync";
export type RunStatus = "pending" | "running" | "succeeded" | "failed" | "canceled" | "unknown";

export interface TaskStarter {
  /** A repeated key within 24 h returns the first run. */
  start(task: TaskName, args: unknown[], idempotencyKey: string): Promise<{ runId: string }>;
  status(runId: string): Promise<RunStatus>;
  /** A cancelled run is not retried, and its process is killed. "over": the run had already ended, so nothing was cancelled. */
  cancel(runId: string): Promise<"canceled" | "over" | "not_found">;
}

export type Revive = { kind: "done" } | { kind: "alive" } | { kind: "dispatch"; generation: number };

export type LastDispatch = { generation: number; runId: string } | null;

function revive(done: boolean, last: LastDispatch, run: RunStatus | null, taken = 0): Revive {
  if (done) return { kind: "done" };
  if (last && (run === "pending" || run === "running" || run === "unknown")) return { kind: "alive" };
  return { kind: "dispatch", generation: Math.max(last?.generation ?? 0, taken) + 1 };
}

export const decideRevive = (turn: { state: TurnState; lastDispatch: LastDispatch }, run: RunStatus | null): Revive => revive(isTerminalTurn(turn.state), turn.lastDispatch, run);

/** Generation 1 is runTurn's key, which may hold a run it started but never recorded, so a revival starts at 2. */
export const decidePrRevive = (pr: { opened: boolean; lastDispatch: LastDispatch }, run: RunStatus | null): Revive => revive(pr.opened, pr.lastDispatch, run, 1);

export interface RetryPolicy {
  maxRetries: number;
  waitDurationMs: number;
  backoffScaling: number;
}

export const TASK_TIMEOUT_SECONDS = { runTurn: 4 * 3_600, openPr: 1_800, advanceJob: 900, reconcile: 300, configureWebhook: 120, runCommand: 300, connectLogin: 35 * 60, syncRepo: 120, buildBaseSnapshot: 3_600, runChecks: 7_200, buildWarmSnapshot: 3_600, ingestSource: 120, pollSources: 240, retention: 300, connectLinear: 120, connectSlack: 60, slackSync: 120 } as const satisfies Record<TaskName, number>;

export const RETRY = {
  runTurn: { maxRetries: 6, waitDurationMs: 5_000, backoffScaling: 2 },
  openPr: { maxRetries: 4, waitDurationMs: 10_000, backoffScaling: 2 },
  advanceJob: { maxRetries: 3, waitDurationMs: 5_000, backoffScaling: 2 },
  reconcile: { maxRetries: 0, waitDurationMs: 1_000, backoffScaling: 1 },
  configureWebhook: { maxRetries: 0, waitDurationMs: 1_000, backoffScaling: 1 },
  runCommand: { maxRetries: 0, waitDurationMs: 1_000, backoffScaling: 1 },
  connectLogin: { maxRetries: 0, waitDurationMs: 1_000, backoffScaling: 1 },
  syncRepo: { maxRetries: 3, waitDurationMs: 10_000, backoffScaling: 2 },
  buildBaseSnapshot: { maxRetries: 0, waitDurationMs: 1_000, backoffScaling: 1 },
  runChecks: { maxRetries: 2, waitDurationMs: 10_000, backoffScaling: 2 },
  buildWarmSnapshot: { maxRetries: 0, waitDurationMs: 1_000, backoffScaling: 1 },
  ingestSource: { maxRetries: 3, waitDurationMs: 5_000, backoffScaling: 2 },
  pollSources: { maxRetries: 0, waitDurationMs: 1_000, backoffScaling: 1 },
  retention: { maxRetries: 0, waitDurationMs: 1_000, backoffScaling: 1 },
  connectLinear: { maxRetries: 2, waitDurationMs: 5_000, backoffScaling: 2 },
  connectSlack: { maxRetries: 2, waitDurationMs: 5_000, backoffScaling: 2 },
  slackSync: { maxRetries: 0, waitDurationMs: 1_000, backoffScaling: 1 },
} as const satisfies Record<TaskName, RetryPolicy>;

/** Tasks a schedule runs again; a run that misses the schema leaves the next scheduled run to catch up. */
const SCHEDULED: ReadonlySet<TaskName> = new Set(["reconcile", "pollSources", "retention", "slackSync"]);

/** The wait of a task with a later attempt, and of the ops tasks a person reruns by hand. */
export const BRIEF_SCHEMA_WAIT_MS = 30_000;
/** A task with no later attempt waits longer, since the web unit's build and migrate can take minutes. */
const LONE_RUN_SCHEMA_WAIT_MS = 2 * 60_000;
/** The most of a task's timeout the wait may take, so at least three quarters remain for the work the timeout was sized for. */
export const SCHEMA_WAIT_SHARE = 0.25;

/**
 * How long a task waits for the schema its build expects: 30 s for a task with retries or one a schedule runs again, and
 * 2 min for a task with neither, never more than a quarter of the task's timeout.
 */
export const schemaWaitMs = (task: TaskName): number =>
  Math.min(RETRY[task].maxRetries > 0 || SCHEDULED.has(task) ? BRIEF_SCHEMA_WAIT_MS : LONE_RUN_SCHEMA_WAIT_MS, TASK_TIMEOUT_SECONDS[task] * 1_000 * SCHEMA_WAIT_SHARE);

export interface TaskAttempt {
  runId: string;
  last: boolean;
}

/** The longest a task's run can last from its first start: every attempt at its full timeout, and the waits between them. */
export const runLifetimeMs = (task: TaskName) => {
  const { maxRetries, waitDurationMs, backoffScaling } = RETRY[task];
  const waits = Array.from({ length: maxRetries }, (_, i) => waitDurationMs * backoffScaling ** i);
  return (1 + maxRetries) * TASK_TIMEOUT_SECONDS[task] * 1_000 + waits.reduce((sum, w) => sum + w, 0);
};

/** Within it a repeated idempotency key returns the first run. */
export const TASK_KEY_MS = 24 * 3_600_000;

/** How long an ended run stays readable, for a person looking into it. Longer than its key counts. */
export const TASK_RUN_RETENTION_MS = 7 * 24 * 3_600_000;

/**
 * Tasks that hold a worker for minutes to hours. They may not take every slot: the reactor and the schedules are what
 * moves the other jobs along, and a queue full of agent turns would starve them.
 */
export const LONG_TASKS: ReadonlySet<string> = new Set<TaskName>(["runTurn", "runChecks", "buildBaseSnapshot", "buildWarmSnapshot", "connectLogin"]);

/** `n` counts from 1; a task runs 1 + maxRetries times. */
export const taskAttempt = (task: TaskName, runId: string, n: number): TaskAttempt => ({ runId, last: n > RETRY[task].maxRetries });

export type KickReason = { cause: "intent" | "turn" | "pr" | "claim" | "slot" | "wake" | "hint" | "command"; id: string };

/** One advanceJob run per reason: the queue returns the first run for a repeated key. */
export const kickKey = (job: JobId, r: KickReason): string => `advanceJob:${job}:${r.cause}:${r.id}`;

export const connectSlackKey = (savedAt: Date): string => `connectSlack:${savedAt.getTime()}`;

export const slackSyncKey = (cause: { minute: Date } | { delivery: string }): string => ("minute" in cause ? `slackSync:${Math.floor(cause.minute.getTime() / 60_000)}` : `slackSync:${cause.delivery}`);

export const openPrKey = (turn: TurnId, generation = 1): string => (generation === 1 ? `openPr:${turn}` : `openPr:${turn}:${generation}`);

export const ingestKey = (source: ExternalSource, deliveryId: string): string => `ingest:${source}:${deliveryId}`;

export const connectLinearKey = (savedAt: Date, recheckedAt: Date | null = null): string => `connectLinear:${savedAt.toISOString()}${recheckedAt ? `:${recheckedAt.toISOString()}` : ""}`;

/** A missed source webhook is caught within this many minutes. */
export const POLL_EVERY_MINUTES = 5;

export const pollTick = (at: Date): number => Math.floor(at.getTime() / (POLL_EVERY_MINUTES * 60_000));

/** One poll per tick, however often reconcile runs within it. */
export const pollSourcesKey = (at: Date): string => `pollSources:${pollTick(at)}`;

export const retentionKey = (at: Date): string => `retention:${Math.floor(at.getTime() / 3_600_000)}`;

/** No generation: a command's run is never started again. */
export const commandRunKey = (command: CommandId): string => `runCommand:${command}:1`;

/** One runChecks run per PR head of an attempt: a reactor that asks again gets the first run back. */
export const checksKey = (job: JobId, attempt: AttemptNumber, sha: string): string => `checks:${job}:${attempt}:${sha}`;

/** What starts a read of a repo's recipe: a push to its default branch, a person on /repos, or reconcile finding a repo never read. */
export type SyncRepoTrigger = { cause: "push"; branch: string; sha: string } | { cause: "request"; id: string } | { cause: "reconcile"; at: Date };

/** Reconcile retries an unread repo at most once a bucket, so a read still running is not started again each minute. */
export const SYNC_RECONCILE_BUCKET_MS = 10 * 60_000;

export function syncRepoKey(repo: RepoFullName, trigger: SyncRepoTrigger): string {
  const id = trigger.cause === "push" ? `${trigger.branch}:${trigger.sha}` : trigger.cause === "request" ? trigger.id : String(Math.floor(trigger.at.getTime() / SYNC_RECONCILE_BUCKET_MS));
  return `syncRepo:${repo}:${trigger.cause}:${id}`;
}

export const HINT_BUCKET_MS = 5_000;

export const hintKick = (now: Date): KickReason => ({ cause: "hint", id: String(Math.floor(now.getTime() / HINT_BUCKET_MS)) });

export const WATCH_HINT_BUCKET_MS = 30_000;

export const watchHintKick = (now: Date): KickReason => ({ cause: "hint", id: `watch:${Math.floor(now.getTime() / WATCH_HINT_BUCKET_MS)}` });

export const WAKE_REKICK_MS = 15 * 60_000;

export function wakeKick(wakeAt: Date, now: Date): KickReason {
  const rekick = Math.floor((now.getTime() - wakeAt.getTime()) / WAKE_REKICK_MS);
  return { cause: "wake", id: rekick > 0 ? `${wakeAt.getTime()}+${rekick}` : String(wakeAt.getTime()) };
}

/** A disposable factory on a developer's machine: sandboxes are plain directories, and the verify harness's fake GitHub is trusted. Never in production. */
export const localFactoryRequested = (env: Record<string, string | undefined>): boolean => env.FACTORY_ENV !== "production" && env.FACTORY_LOCAL_DEV === "true";

const MAX_RUNNING_SETTING = "FACTORY_MAX_RUNNING_JOBS";
export const DEFAULT_MAX_RUNNING = 3;
export const MAX_RUNNING_LIMIT = 50;

const KEPT_SANDBOX_SETTING = "FACTORY_KEPT_SANDBOX_MS";

export function keptSandboxMs(env: Record<string, string | undefined>, fallback: number): number {
  const value = Number(env[KEPT_SANDBOX_SETTING]);
  return env[KEPT_SANDBOX_SETTING] && Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

export function maxRunningJobs(env: Record<string, string | undefined>): number {
  const value = Number(env[MAX_RUNNING_SETTING]);
  return Number.isSafeInteger(value) && value > 0 ? Math.min(value, MAX_RUNNING_LIMIT) : DEFAULT_MAX_RUNNING;
}
