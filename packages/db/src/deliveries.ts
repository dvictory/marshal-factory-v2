import { type ConnectedSource, type JobId, Source, SOURCES, WATCH } from "@factory/core";
import { DELIVERY_JOBS_MAX, deliveryRecorded } from "@factory/events";
import type { Delivery, HintTargets } from "@factory/github";
import type { z } from "zod";
import { sql } from "drizzle-orm";
import { markFirstDelivery } from "./github-app";
import type { Db, Queryable } from "./pool";
import { disableRepos } from "./repos";
import { append } from "./store";
import { DeliveryId, deliveryStream } from "./streams";
import { hintJob } from "./wakes";

export const ATTEMPT_BRANCH = sql`(case when attempt > 1 then 'factory/' || key || '-a' || attempt else 'factory/' || key end)`;

async function jobsFor(db: Queryable, repo: string, t: HintTargets): Promise<{ id: JobId; watched: boolean }[]> {
  const list = (values: readonly (string | number)[]) => sql`(select jsonb_array_elements_text(${JSON.stringify(values)}::jsonb))`;
  const onPushedBranch = sql`exists (select 1 from attempts a where a.job = jobs.id and a.n = jobs.attempt and a.base_branch = ${t.pushedBranch}::text)`;
  const { rows } = await db.execute<{ id: JobId; watched: boolean }>(sql`
    select id, stage = 'merged' as watched from jobs
    where repo = ${repo} and ((stage <> 'merged' and (
      pr_head in ${list(t.shas)} or pr_number::text in ${list(t.prNumbers)}
      or ${ATTEMPT_BRANCH} in ${list(t.branches)}
      or (stage = 'pr' and ${onPushedBranch})))
    or (stage = 'merged' and exists (
      select 1 from merges m where m.job = jobs.id and m.attempt = jobs.attempt and m.via = 'factory'
        and (m.watch_state is null and m.at > now() - make_interval(mins => ${WATCH.windowMs / 60_000 + 1}) or m.watch_state = 'retrying')
        and (m.sha in ${list(t.shas)} or ${onPushedBranch}))))
    order by id limit ${DELIVERY_JOBS_MAX}`);
  return rows.map((r) => ({ id: r.id, watched: r.watched }));
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

function verdictOf(d: Delivery, jobs: JobId[], sourceVerdict: string | null): string {
  if (d.lostRepos.length > 0) return `lost access to ${plural(d.lostRepos.length, "repo", "repos")}`;
  if (!d.targets) return sourceVerdict ?? "ignored";
  return jobs.length === 0 ? "no job" : `hinted ${plural(jobs.length, "job", "jobs")}`;
}

/**
 * `watched` names the hinted jobs that are merged and watched, which the caller kicks on a coarser bucket.
 * `sourceVerdict` is what the caller made of a delivery that hints no job, such as a labeled issue.
 */
export async function recordDelivery(
  db: Db,
  d: Delivery,
  receivedAt: Date,
  clock: () => Date = () => new Date(),
  sourceVerdict: string | null = null,
): Promise<{ duplicate: boolean; jobs: JobId[]; watched: JobId[] }> {
  const id = DeliveryId.parse(d.id);
  return db.transaction(async (tx) => {
    const found = d.repo && d.targets ? await jobsFor(tx, d.repo, d.targets) : [];
    const jobs = found.map((j) => j.id);
    const watched = found.filter((j) => j.watched).map((j) => j.id);
    const verdict = verdictOf(d, jobs, sourceVerdict);
    const payload = { event: d.name, verdict, jobs, ms: Math.max(0, clock().getTime() - receivedAt.getTime()), ...(d.reviewState ? { review_state: d.reviewState } : {}) };
    if ((await recordSourceDelivery(tx, "github", id, payload)).duplicate) return { duplicate: true, jobs: [], watched: [] };
    await markFirstDelivery(tx);
    for (const job of jobs) await hintJob(tx, job);
    // Only a first delivery disables: a late redelivery must not undo an owner who re-added access and enabled the repo since.
    await disableRepos(tx, d.lostRepos);
    return { duplicate: false, jobs, watched };
  });
}

export type DeliveryRecord = z.input<typeof deliveryRecorded.payload>;

export type DeliverySource = "github" | ConnectedSource;

/**
 * Dedupes a delivery by its id: the first record of an id reports `duplicate: false`, every later one `true`. That is all it
 * guarantees. A crash after this returns and before the caller acts drops that delivery id for good, so every caller needs a
 * recovery path that does not depend on a redelivery, such as the source's poll or the person acting again.
 */
export async function recordSourceDelivery(db: Queryable, source: DeliverySource, id: string, record: DeliveryRecord): Promise<{ duplicate: boolean }> {
  const delivery = DeliveryId.parse(id);
  const key = `delivery:${source}:${delivery}`;
  const [recorded] = await db.transaction((tx) => append(tx, deliveryStream(source, delivery), [{ type: deliveryRecorded, source, payload: record, idempotencyKey: key }]));
  return { duplicate: !recorded?.inserted };
}

export interface RecentDelivery {
  id: string;
  event: string;
  verdict: string;
  jobs: number;
  ms: number | null;
  at: Date;
}

export async function recentDeliveries(db: Queryable, source: DeliverySource, limit = 10): Promise<RecentDelivery[]> {
  const prefix = `delivery:${source}:`;
  const { rows } = await db.execute<{ stream: string; payload: unknown; created_at: string | Date }>(sql`
    select stream, payload, created_at from events where type = ${deliveryRecorded.type} and stream like ${`${prefix}%`} order by seq desc limit ${limit}`);
  return rows.map((row) => deliveryOf(row, source));
}

function deliveryOf(row: { stream: string; payload: unknown; created_at: string | Date }, source: Source): RecentDelivery {
  const id = row.stream.slice(`delivery:${source}:`.length);
  const at = new Date(row.created_at);
  const parsed = deliveryRecorded.payload.safeParse(row.payload);
  if (!parsed.success) return { id, event: "unreadable", verdict: "the stored delivery does not parse", jobs: 0, ms: null, at };
  const p = parsed.data;
  return { id, event: p.review_state ? `${p.event} (${p.review_state})` : p.event, verdict: p.verdict, jobs: p.jobs?.length ?? 0, ms: p.ms ?? null, at };
}

/** When the source last delivered anything, read through the `events_deliveries_by_source` index. */
export async function lastDeliveryAt(db: Queryable, source: DeliverySource): Promise<Date | null> {
  const { rows } = await db.execute<{ created_at: string | Date }>(sql`
    select created_at from events where type = ${deliveryRecorded.type} and split_part(stream, ':', 2) = ${source} order by seq desc limit 1`);
  return rows[0] ? new Date(rows[0].created_at) : null;
}

export interface SourceDeliveries {
  source: Source;
  last: RecentDelivery;
  lastDay: number;
}

export async function deliveriesBySource(db: Queryable, now: Date): Promise<SourceDeliveries[]> {
  const since = sql`${new Date(now.getTime() - 86_400_000).toISOString()}::timestamptz`;
  const type = deliveryRecorded.type;
  const sources = sql.join(
    SOURCES.map((source) => sql`${source}`),
    sql`, `,
  );
  const { rows } = await db.execute<{ source: string; last_day: string | number; stream: string; payload: unknown; created_at: string | Date }>(sql`
    with last_day_after_seq as (
      select coalesce((select seq from events where type = ${type} and created_at <= ${since} order by seq desc limit 1), 0) as seq)
    select s.source, newest.stream, newest.payload, newest.created_at,
      (select count(*) from events d where d.type = ${type} and split_part(d.stream, ':', 2) = s.source and d.seq > (select seq from last_day_after_seq) and d.created_at > ${since}) as last_day
    from unnest(array[${sources}]::text[]) as s(source)
    cross join lateral (select stream, payload, created_at from events where type = ${type} and split_part(stream, ':', 2) = s.source order by seq desc limit 1) newest
    order by s.source`);
  return rows.flatMap((row) => {
    const source = Source.safeParse(row.source);
    return source.success ? [{ source: source.data, last: deliveryOf(row, source.data), lastDay: Number(row.last_day) }] : [];
  });
}
