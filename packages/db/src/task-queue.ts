import { type RetryPolicy, type RunStatus, TASK_KEY_MS, TASK_RUN_RETENTION_MS, type TaskName, type TaskStarter } from "@factory/core";
import { type SQL, sql } from "drizzle-orm";
import { randomBytes } from "node:crypto";
import type { Db, Queryable } from "./pool";

const ERROR_MAX = 4_000;
const seconds = (ms: number) => sql`make_interval(secs => ${ms / 1_000})`;
/** Claims count the running rows and then add to them, so they take turns. Everything else about a run needs only its row. */
const CLAIM_LOCK = sql`select pg_advisory_xact_lock(hashtext('factory:task-claims'))`;

export interface TaskRunRow {
  id: string;
  task: string;
  state: Exclude<RunStatus, "unknown">;
  attempts: number;
  result: unknown;
  error: string | null;
}

/** Starts, reads and cancels runs. Anything with a database can hold one: a run is a row, and a worker picks it up. */
export const pgTasks = (db: Db): TaskStarter => ({
  start: (task, args, idempotencyKey) => enqueueTask(db, task, args, idempotencyKey),
  // A row that is gone was pruned long after it ended. "unknown" would read as alive and keep a turn from ever being revived.
  status: async (runId) => (await loadTaskRun(db, runId))?.state ?? "failed",
  cancel: (runId) => cancelTaskRun(db, runId),
});

export async function enqueueTask(db: Db, task: TaskName | (string & {}), args: unknown[], idempotencyKey: string | null): Promise<{ runId: string }> {
  const id = `trn-${randomBytes(12).toString("hex")}`;
  return db.transaction(async (tx) => {
    if (idempotencyKey !== null) {
      // A run still queued or running keeps its key however old it is, or the same work would run twice at once.
      await tx.execute(sql`
        update task_runs set idempotency_key = null
        where idempotency_key = ${idempotencyKey} and finished_at is not null and created_at < now() - ${seconds(TASK_KEY_MS)}`);
    }
    const { rows } = await tx.execute<{ id: string }>(sql`
      insert into task_runs (id, task, args, idempotency_key) values (${id}, ${task}, ${JSON.stringify(args)}::jsonb, ${idempotencyKey})
      on conflict (idempotency_key) do update set idempotency_key = excluded.idempotency_key
      returning id`);
    const row = rows[0];
    if (!row) throw new Error(`no run for ${task}`);
    return { runId: row.id };
  });
}

export async function loadTaskRun(db: Queryable, runId: string): Promise<TaskRunRow | null> {
  const { rows } = await db.execute<TaskRunRow & Record<string, unknown>>(sql`select id, task, state, attempts, result, error from task_runs where id = ${runId}`);
  return rows[0] ?? null;
}

export async function cancelTaskRun(db: Queryable, runId: string): Promise<"canceled" | "over" | "not_found"> {
  const { rowCount } = await db.execute(sql`
    update task_runs set state = 'canceled', finished_at = now(), lease_owner = null, lease_until = null
    where id = ${runId} and state in ('pending', 'running')`);
  if (rowCount) return "canceled";
  return (await loadTaskRun(db, runId)) ? "over" : "not_found";
}

export interface ClaimLimits {
  /** Runs that may be running at once, over every worker process. */
  running: number;
  /** How many of those may be long tasks. */
  long: number;
  longTasks: ReadonlySet<string>;
}

export interface ClaimedRun {
  id: string;
  task: string;
  args: unknown[];
  /** Counts from 1. */
  attempt: number;
}

/**
 * Takes up to `want` due runs, oldest first, and leases them to `owner`. `skip locked` passes over a row that a cancel or
 * another claim holds, so no claim ever waits on one row.
 */
export function claimTaskRuns(db: Db, owner: string, want: number, limits: ClaimLimits, leaseMs: number): Promise<ClaimedRun[]> {
  const longTasks = sql`array[${sql.join([...limits.longTasks].map((task) => sql`${task}`), sql`, `)}]::text[]`;
  return db.transaction(async (tx) => {
    await tx.execute(CLAIM_LOCK);
    const { rows: counts } = await tx.execute<{ running: number; long: number }>(sql`
      select count(*)::int as running, (count(*) filter (where task = any(${longTasks})))::int as long from task_runs where state = 'running'`);
    const { running = 0, long = 0 } = counts[0] ?? {};
    const free = Math.min(want, limits.running - running);
    if (free <= 0) return [];
    const freeLong = Math.max(0, Math.min(free, limits.long - long));
    const due = (long: boolean, limit: number) => sql`
      (select id, run_after, created_at from task_runs
       where state = 'pending' and run_after <= now() and (task = any(${longTasks})) = ${long}
       order by run_after, created_at limit ${limit} for update skip locked)`;
    const { rows } = await tx.execute<{ id: string; task: string; args: unknown[]; attempt: number }>(sql`
      with long_due as ${due(true, freeLong)}, short_due as ${due(false, free)},
      due as (select * from long_due union all select * from short_due order by run_after, created_at limit ${free})
      update task_runs set state = 'running', attempts = attempts + 1, started_at = now(), lease_owner = ${owner}, lease_until = now() + ${seconds(leaseMs)}
      where id in (select id from due)
      returning id, task, args, attempts as attempt`);
    return rows;
  });
}

/** Renews every lease `owner` still holds and returns those runs. One that is missing was cancelled, or lost to an expired lease. */
export async function renewTaskLeases(db: Queryable, owner: string, leaseMs: number): Promise<Set<string>> {
  const { rows } = await db.execute<{ id: string }>(sql`
    update task_runs set lease_until = now() + ${seconds(leaseMs)} where state = 'running' and lease_owner = ${owner} returning id`);
  return new Set(rows.map((row) => row.id));
}

export async function heldTaskRuns(db: Queryable, owner: string): Promise<Set<string>> {
  const { rows } = await db.execute<{ id: string }>(sql`select id from task_runs where state = 'running' and lease_owner = ${owner}`);
  return new Set(rows.map((row) => row.id));
}

/** Each settlement names the owner, so a worker that lost a run cannot end the attempt that took over from it. */
const held = (runId: string, owner: string) => sql`id = ${runId} and state = 'running' and lease_owner = ${owner}`;

export async function finishTaskRun(db: Queryable, runId: string, owner: string, result: unknown): Promise<boolean> {
  const { rowCount } = await db.execute(sql`
    update task_runs set state = 'succeeded', finished_at = now(), lease_owner = null, lease_until = null, error = null, result = ${JSON.stringify(result ?? null)}::jsonb
    where ${held(runId, owner)}`);
  return Boolean(rowCount);
}

export type Settled = { state: "pending"; retryInMs: number } | { state: "failed" } | { state: "lost" };

/** Ends an attempt that failed: back in the queue after the policy's wait, or failed for good once its retries are spent. */
export const failTaskAttempt = (db: Queryable, run: { id: string; attempt: number }, owner: string, error: string, policy: RetryPolicy): Promise<Settled> => settleFailure(db, run, held(run.id, owner), error, policy);

async function settleFailure(db: Queryable, run: { attempt: number }, which: SQL, error: string, policy: RetryPolicy): Promise<Settled> {
  const retry = run.attempt <= policy.maxRetries;
  const retryInMs = policy.waitDurationMs * policy.backoffScaling ** (run.attempt - 1);
  const { rowCount } = await db.execute(sql`
    update task_runs set lease_owner = null, lease_until = null, error = ${error.slice(0, ERROR_MAX)},
      ${retry ? sql`state = 'pending', run_after = now() + ${seconds(retryInMs)}` : sql`state = 'failed', finished_at = now()`}
    where ${which}`);
  if (!rowCount) return { state: "lost" };
  return retry ? { state: "pending", retryInMs } : { state: "failed" };
}

/** Puts a run a stopping worker cut short back in the queue, as if this attempt had not begun. */
export async function releaseTaskRun(db: Queryable, runId: string, owner: string): Promise<void> {
  await db.execute(sql`
    update task_runs set state = 'pending', attempts = attempts - 1, run_after = now(), lease_owner = null, lease_until = null
    where ${held(runId, owner)}`);
}

/** Ends the attempts of workers that died: their leases ran out, and nobody else will settle them. */
export async function settleExpiredLeases(db: Db, policyOf: (task: string) => RetryPolicy): Promise<{ id: string; settled: Settled }[]> {
  const { rows } = await db.execute<{ id: string; task: string; attempt: number; owner: string }>(sql`
    select id, task, attempts as attempt, lease_owner as owner from task_runs where state = 'running' and lease_until < now()`);
  const settled: { id: string; settled: Settled }[] = [];
  for (const run of rows) {
    // The lease is read again with the write: a worker that was only slow may have renewed it since.
    const which = sql`${held(run.id, run.owner)} and lease_until < now()`;
    settled.push({ id: run.id, settled: await settleFailure(db, run, which, "the worker running this attempt stopped answering", policyOf(run.task)) });
  }
  return settled;
}

export async function pruneTaskRuns(db: Queryable): Promise<number> {
  const { rowCount } = await db.execute(sql`delete from task_runs where finished_at < now() - ${seconds(TASK_RUN_RETENTION_MS)}`);
  return rowCount ?? 0;
}
