import type { RetryPolicy } from "@factory/core";

export interface TaskContext {
  /** Every attempt of a run carries the same id. */
  runId: string;
  /** Counts from 1. */
  attempt: number;
}

export interface TaskOptions {
  name: string;
  /** Per attempt. The attempt's process is killed when it is over. */
  timeoutSeconds?: number;
  retry?: RetryPolicy;
}

export interface TaskDefinition {
  timeoutSeconds: number;
  retry: RetryPolicy;
  run(ctx: TaskContext, args: unknown[]): unknown;
}

export const NO_RETRY: RetryPolicy = { maxRetries: 0, waitDurationMs: 1_000, backoffScaling: 1 };
/** For the ops tasks a person starts by hand, which name no timeout. */
const DEFAULT_TIMEOUT_SECONDS = 3_600;

export type TaskRegistry = ReadonlyMap<string, TaskDefinition>;

export function taskRegistry() {
  const tasks = new Map<string, TaskDefinition>();
  /** A handler checks its own arguments, since they come from a row. */
  function task<Args extends unknown[]>({ name, timeoutSeconds = DEFAULT_TIMEOUT_SECONDS, retry = NO_RETRY }: TaskOptions, handler: (ctx: TaskContext, ...args: Args) => unknown): void {
    if (tasks.has(name)) throw new Error(`two tasks are named ${name}`);
    tasks.set(name, { timeoutSeconds, retry, run: (ctx, args) => handler(ctx, ...(args as Args)) });
  }
  return { task, tasks: tasks as TaskRegistry };
}
