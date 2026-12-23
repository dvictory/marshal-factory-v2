import type { JobId, TurnId } from "@factory/core";
import { commandRequested, jobClaimed, prDispatched, sandboxReleased, turnEnded, turnRequested, turnStarted, workspaceSetUp } from "@factory/events";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import type { Db, Tx } from "./pool";
import { NO_PR_FOLD, prFoldWith, prTurnOf } from "./pr-fold";
import type { Projection } from "./projections";
import { EVENT_COLUMNS, type LogEvent } from "./read";
import { attempts, events, jobs, turns } from "./schema";
import { parseStream, type StreamKey } from "./streams";

/**
 * The card facts the board reads, folded from the job and attempt streams onto jobs, attempts and turns. Each fold also
 * advances its stream's facts_version, but only from the version just before it, so a version that a build without these
 * facts appended leaves a gap that repairBoardFacts finds and refolds.
 */
export const boardFactsProjection: Projection = { table: "jobs", apply: foldBoardFact };

async function foldBoardFact(tx: Tx, event: LogEvent): Promise<void> {
  const key = parseStream(event.stream);
  if (key.kind === "job") return foldJobFact(tx, key.job, event);
  if (key.kind === "attempt") return foldAttemptFact(tx, key.job, key.attempt, event);
}

async function foldJobFact(tx: Tx, job: JobId, event: LogEvent): Promise<void> {
  await tx.update(jobs).set({ factsVersion: event.streamVersion }).where(and(eq(jobs.id, job), eq(jobs.factsVersion, event.streamVersion - 1)));
  switch (event.type) {
    case jobClaimed.type:
      await tx.update(jobs).set({ claimTx: event.tx }).where(eq(jobs.id, job));
      return;
    case sandboxReleased.type: {
      const { attempt } = sandboxReleased.payload.parse(event.payload);
      await tx.update(attempts).set({ sandboxReleased: true }).where(and(eq(attempts.job, job), eq(attempts.n, attempt)));
      return;
    }
  }
}

/** Rows in the lock order every fact fold and refoldStream keep: the job, then the attempt, then its turns. */
async function foldAttemptFact(tx: Tx, job: JobId, attempt: number, event: LogEvent): Promise<void> {
  const ofAttempt = and(eq(attempts.job, job), eq(attempts.n, attempt));
  if (event.type === turnRequested.type || event.type === turnStarted.type || event.type === turnEnded.type) await touchTurnActivity(tx, job);
  await tx.update(attempts).set({ factsVersion: event.streamVersion }).where(and(ofAttempt, eq(attempts.factsVersion, event.streamVersion - 1)));
  switch (event.type) {
    case prDispatched.type:
      await tx.update(attempts).set({ prDispatched: true }).where(ofAttempt);
      break;
    case commandRequested.type:
      await tx.update(attempts).set({ hasCommands: true }).where(ofAttempt);
      break;
    case workspaceSetUp.type: {
      const setUp = workspaceSetUp.payload.parse(event.payload);
      if (!setUp.ok) await tx.update(attempts).set({ setupStep: setUp.step, setupExitCode: setUp.exit_code }).where(and(ofAttempt, isNull(attempts.setupStep)));
      break;
    }
  }
  const turn = prTurnOf(event);
  if (turn) await foldPrFact(tx, turn, event);
}

/** prStateOf, one fact at a time: the turn row is read under its lock, so a concurrent fold or refold cannot be lost. */
async function foldPrFact(tx: Tx, turn: TurnId, event: LogEvent): Promise<void> {
  const [row] = await tx.select({ fold: turns.prFold }).from(turns).where(eq(turns.id, turn)).for("update");
  if (!row) return;
  const next = prFoldWith(row.fold, event, turn);
  if (next !== row.fold) await tx.update(turns).set({ prFold: next }).where(eq(turns.id, turn));
}

/** jobs.turn_activity_at, refolded from the job's turns after one of them was requested, started or ended. */
async function touchTurnActivity(tx: Tx, job: JobId): Promise<void> {
  await tx.execute(sql`update ${jobs} set turn_activity_at = (select max(coalesce(${turns.endedAt}, ${turns.startedAt}, ${turns.requestedAt})) from ${turns} where ${turns.job} = ${job}) where ${jobs.id} = ${job}`);
}

/**
 * Clears the facts one stream folds and folds its whole log again with foldBoardFact, so facts_version ends at the head.
 * It locks every row it will write first, in the folds' order (job, attempt, turns), and with NOWAIT: a refold never
 * waits while it holds a lock, so it cannot deadlock with a writer. A busy stream is left for the next run.
 */
async function refoldStream(tx: Tx, key: Extract<StreamKey, { kind: "job" | "attempt" }>, stream: string): Promise<void> {
  const ofAttempts = key.kind === "job" ? eq(attempts.job, key.job) : and(eq(attempts.job, key.job), eq(attempts.n, key.attempt));
  await tx.select({ id: jobs.id }).from(jobs).where(eq(jobs.id, key.job)).for("update", { noWait: true });
  await tx.select({ n: attempts.n }).from(attempts).where(ofAttempts).orderBy(asc(attempts.n)).for("update", { noWait: true });
  if (key.kind === "attempt") {
    const ofTurns = and(eq(turns.job, key.job), eq(turns.attempt, key.attempt));
    await tx.select({ id: turns.id }).from(turns).where(ofTurns).orderBy(asc(turns.id)).for("update", { noWait: true });
    await tx.update(attempts).set({ prDispatched: false, hasCommands: false, setupStep: null, setupExitCode: null, factsVersion: 0 }).where(ofAttempts);
    await tx.update(turns).set({ prFold: NO_PR_FOLD }).where(ofTurns);
  } else {
    await tx.update(jobs).set({ claimTx: null, factsVersion: 0 }).where(eq(jobs.id, key.job));
    await tx.update(attempts).set({ sandboxReleased: false }).where(ofAttempts);
  }
  let head = 0;
  for (;;) {
    const batch = await tx.select(EVENT_COLUMNS).from(events).where(and(eq(events.stream, stream), sql`${events.streamVersion} > ${head}`)).orderBy(asc(events.streamVersion)).limit(500);
    if (batch.length === 0) break;
    for (const event of batch) await foldBoardFact(tx, event);
    head = batch.at(-1)!.streamVersion;
  }
  if (key.kind === "job") await tx.update(jobs).set({ factsVersion: head }).where(eq(jobs.id, key.job));
  else await tx.update(attempts).set({ factsVersion: head }).where(ofAttempts);
}

const isLockBusy = (error: unknown): boolean => {
  for (let e: unknown = error; e && typeof e === "object"; e = (e as { cause?: unknown }).cause) if ((e as { code?: string }).code === "55P03") return true;
  return false;
};

/**
 * Stored facts heal from the log. A job or attempt whose facts_version is behind its stream's head had events folded by a
 * build that did not keep these facts (an older workflows build during a deploy), so this refolds that stream. Idempotent:
 * a stream already at its head is not listed, and a refold that races a new event leaves a gap the next run closes.
 */
export async function repairBoardFacts(db: Db, limit = 100): Promise<{ repaired: number; busy: number }> {
  const { repaired, busy } = await refoldStreams(db, await staleStreams(db, limit));
  return { repaired, busy };
}

/** Streams whose facts_version trails their head, in random order so a stream that keeps failing cannot starve the rest. */
async function staleStreams(db: Db, limit: number | null): Promise<string[]> {
  const { rows } = await db.execute<{ stream: string }>(sql`
    select stream from (
      (select 'job:' || j.id as stream from ${jobs} j
        where j.facts_version < coalesce((select max(e.stream_version) from ${events} e where e.stream = 'job:' || j.id), 0))
      union all
      (select 'attempt:' || a.job || '#' || a.n as stream from ${attempts} a
        where a.facts_version < coalesce((select max(e.stream_version) from ${events} e where e.stream = 'attempt:' || a.job || '#' || a.n), 0))
    ) stale order by random() limit ${limit}`);
  return rows.map((row) => row.stream);
}

async function refoldStreams(db: Db, streams: readonly string[], stopAt = Number.POSITIVE_INFINITY, clock: () => number = Date.now): Promise<{ repaired: number; busy: number; left: number }> {
  let repaired = 0;
  let busy = 0;
  let done = 0;
  const failed: string[] = [];
  for (const stream of streams) {
    if (clock() >= stopAt) break;
    done++;
    const key = parseStream(stream);
    if (key.kind !== "job" && key.kind !== "attempt") continue;
    try {
      await db.transaction((tx) => refoldStream(tx, key, stream));
      repaired++;
    } catch (error) {
      if (isLockBusy(error)) busy++;
      else failed.push(`${stream}: ${String(error).slice(0, 200)}`);
    }
  }
  if (failed.length > 0) throw new Error(`repairBoardFacts refolded ${repaired} streams and failed ${failed.length}: ${failed.slice(0, 3).join("; ")}`);
  return { repaired, busy, left: streams.length - done };
}

export const DRAIN_BUDGET_MS = 60_000;

/**
 * One bounded pass for db:migrate: it refolds the streams that were stale when it started, and stops at the budget.
 * An older build that keeps appending during the deploy makes new streams stale, and reconcile heals those, so a
 * migration step always finishes.
 */
export async function drainBoardFacts(db: Db, budgetMs = DRAIN_BUDGET_MS, clock: () => number = Date.now): Promise<{ repaired: number; busy: number; left: number }> {
  const stopAt = clock() + budgetMs;
  return refoldStreams(db, await staleStreams(db, null), stopAt, clock);
}
