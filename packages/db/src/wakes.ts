import { type JobId, type JobProgress, type KickReason, kickKey, type TaskStarter } from "@factory/core";
import { sql } from "drizzle-orm";
import type { Queryable, Tx } from "./pool";
import { jobStream } from "./streams";

export async function wakeJob(tx: Tx, job: JobId): Promise<void> {
  await tx.execute(sql`
    insert into job_wakes (job, wake_at, version) values (${job}, now(), 1)
    on conflict (job) do update set wake_at = now(), version = job_wakes.version + 1`);
}

export async function dropWake(db: Queryable, job: JobId): Promise<void> {
  await db.execute(sql`delete from job_wakes where job = ${job}`);
}

/** requestTurn's answer: a refused turn queues the job for a slot, and a requested one leaves the queue. */
export async function wantSlot(tx: Tx, job: JobId, wanted: boolean): Promise<void> {
  await tx.execute(sql`
    insert into job_wakes (job, wake_at, version, slot_wanted_at) values (${job}, now(), 1, case when ${wanted} then now() end)
    on conflict (job) do update set slot_wanted_at = case when ${wanted} then coalesce(job_wakes.slot_wanted_at, now()) end`);
}

export async function hintJob(tx: Tx, job: JobId): Promise<void> {
  await tx.execute(sql`
    insert into job_wakes (job, wake_at, hinted_at, version) values (${job}, now(), now(), 1)
    on conflict (job) do update set wake_at = now(), hinted_at = now(), version = job_wakes.version + 1`);
}

/**
 * `slot`: true when the run ends waiting for a slot, so the job joins the slot queue (`slotQueue`) from now or keeps its
 * place; false when it ends waiting on something else, so it leaves the queue. Left out, the job's place is kept: a wake
 * that decided nothing about slots (the step budget) never drops a queued follow-up.
 */
export async function scheduleWake(db: Queryable, p: Pick<JobProgress, "job" | "wake">, next: Date | null, { slot }: { slot?: boolean } = {}): Promise<"settled" | "moved"> {
  const want = slot ?? null;
  const { rows } = await db.execute(sql`
    insert into job_wakes as w (job, wake_at, version, slot_wanted_at)
    select ${p.job.id}::text, ${next?.toISOString() ?? null}::timestamptz, ${p.wake.version + 1}::bigint, case when ${want}::boolean then now() end
    where (select coalesce(max(stream_version), 0) from events where stream = ${jobStream(p.job.id)}) = ${p.job.version}
    on conflict (job) do update set wake_at = excluded.wake_at, version = excluded.version, slot_wanted_at = case when ${want}::boolean is null then w.slot_wanted_at when ${want}::boolean then coalesce(w.slot_wanted_at, now()) end
      where w.version = ${p.wake.version}
    returning job`);
  return rows.length > 0 ? "settled" : "moved";
}

/**
 * The due wakes reconcile kicks this tick, marked kicked. A wake sorts by the later of its due time and its last kick, so a
 * job that stays due run after run (its runs fail, or the queue keeps returning one run for its key) goes behind every wake
 * not kicked since, and never hides a healthy job from the tick's budget.
 */
export async function dueWakes(db: Queryable, now: Date, limit: number): Promise<{ job: JobId; wakeAt: Date }[]> {
  const at = now.toISOString();
  const { rows } = await db.execute<{ job: JobId; wake_at: string | Date; turn: string | Date }>(sql`
    with due as (
      select job, greatest(wake_at, coalesce(kicked_at, wake_at)) as turn from job_wakes
      where wake_at <= ${at}::timestamptz order by turn, job limit ${limit} for update skip locked
    )
    update job_wakes w set kicked_at = ${at}::timestamptz from due where w.job = due.job
    returning w.job, w.wake_at, due.turn`);
  return rows
    .map((r) => ({ job: r.job, wakeAt: new Date(r.wake_at), turn: new Date(r.turn).getTime() }))
    .sort((a, b) => a.turn - b.turn || (a.job < b.job ? -1 : 1))
    .map(({ job, wakeAt }) => ({ job, wakeAt }));
}

export async function kickJob(tasks: TaskStarter, job: JobId, reason: KickReason): Promise<{ runId: string } | null> {
  try {
    return await tasks.start("advanceJob", [{ job }], kickKey(job, reason));
  } catch (error) {
    console.error(JSON.stringify({ level: "warn", component: "reactor", msg: "kick failed; the wake row stays due", job, reason, error: String(error) }));
    return null;
  }
}

export const kickJobs = (tasks: TaskStarter, jobs: readonly JobId[], reason: KickReason) => Promise.all(jobs.map((job) => kickJob(tasks, job, reason)));
