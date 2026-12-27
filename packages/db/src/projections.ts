// Adapted from render-examples/software-factory (MIT, © 2026 Render Services, Inc.), app/db/projections.ts@21ce196
import { DEFAULT_BRANCH, foldReactorFailure, agentQuestionId, supersededHead, type AttemptNumber, attemptOfMergeId, canTurnTransition, endsHold, mergeEffectId, type LoopRounds, NO_ROUNDS, factoryQuestionId, JobId, OUTCOMES, reportPlace, sourceOf, summarize, TurnId, type TurnState } from "@factory/core";
import {
  agentUsage,
  driverFinished,
  driverTokens,
  answerRecorded,
  checksFinished,
  checksStarted,
  attemptOf,
  attemptRetryRefused,
  attemptRetryRequested,
  attemptStarted,
  attentionDismissed,
  baseRefreshed,
  commandRequested,
  controlRequested,
  driverChanged,
  effectFailed,
  effectFinished,
  effectStarted,
  jobArchived,
  jobClaimed,
  jobStageChanged,
  memberInvited,
  memberJoined,
  memberRemoved,
  mergeApproved,
  mergeDecided,
  mergeRecorded,
  prFailed,
  prFailureQuestion,
  prObserved,
  prOpened,
  reactorFailed,
  reactorRecovered,
  revertRetryRequested,
  watchEnded,
  sandboxAttached,
  sandboxReserved,
  sessionReady,
  stageReported,
  turnDispatched,
  turnEnded,
  turnRequested,
  turnStarted,
  workspacePrepared,
} from "@factory/events";
import { and, asc, eq, gt, lt, sql } from "drizzle-orm";
import type { Db, Tx } from "./pool";
import { type QuestionRow, questionRow } from "./question";
import { reactorFailureOfPayload, reactorFailureRow, reactorFailuresOf } from "./reactor-failures";
import { EVENT_COLUMNS, type LogEvent } from "./read";
import { boardFactsProjection } from "./board-facts";
import { attempts, events, jobs, members, merges, turns } from "./schema";
import { parseStream, turnStream } from "./streams";

/**
 * A table kept from the log, in the same transaction as each append. It applies facts only:
 * whether a move was allowed (decideStage) is the caller's decision before it appends.
 */
export interface Projection {
  table: string;
  apply(tx: Tx, event: LogEvent): Promise<void>;
}

export class ProjectionError extends Error {
  override readonly name = "ProjectionError";
}

export const ATTEMPT_RESET = {
  prNumber: null,
  prUrl: null,
  prHead: null,
  prState: null,
  checks: null,
  evidence: null,
  prHeadOwned: null,
  prMergeable: null,
  question: null,
  stopRequestedAt: null,
  rounds: NO_ROUNDS,
  decision: null,
  merging: null,
  retry: null,
  dismissedItem: null,
  reactorFailure: null,
  driver: null,
  driverSince: null,
  driverActiveAt: null,
} as const satisfies Partial<typeof jobs.$inferInsert>;

export const JOB_WIDE = ["id", "source", "key", "title", "repo", "stage", "stageAt", "stageEventId", "attempt", "task", "harness", "model", "harnessFrom", "claimedAt", "archivedAt", "claimTx", "turnActivityAt", "factsVersion"] as const satisfies readonly (keyof typeof jobs.$inferInsert)[];

export const ofCurrentAttempt = (job: JobId, attempt: AttemptNumber) => and(eq(jobs.id, job), eq(jobs.attempt, attempt));

const NO_DRIVER = { driver: null, driverSince: null, driverActiveAt: null } as const;

const driverActed = (tx: Tx, job: JobId, attempt: AttemptNumber, by: string, at: Date) =>
  tx.update(jobs).set({ driverActiveAt: latest(at) }).where(and(ofCurrentAttempt(job, attempt), eq(jobs.driver, by)));

const latest = (at: Date) => sql`greatest(${jobs.driverActiveAt}, ${at.toISOString()}::timestamptz)`;

const ROUND_OF: Readonly<Record<string, keyof LoopRounds>> = { ci_fix: "ciFix", conflict: "conflict", "changes:review": "review" };

const jobsProjection: Projection = {
  table: "jobs",
  async apply(tx, event) {
    const updateOrThrow = async (rows: Promise<{ id: string }[]>) => {
      if ((await rows).length === 0) throw new ProjectionError(`${event.type} on ${event.stream} names a job that was never claimed`);
    };
    switch (event.type) {
      case jobClaimed.type: {
        const { key, title, repo, task, harness, model, harness_from } = jobClaimed.payload.parse(event.payload);
        const id = JobId.parse(event.job);
        await tx.insert(jobs).values({ id, source: sourceOf(id), key, title, repo, stage: "queued", stageAt: event.createdAt, stageEventId: null, attempt: 0, task: task ?? null, harness, model, harnessFrom: harness_from, claimedAt: event.createdAt });
        return;
      }
      case jobStageChanged.type: {
        const { to, move_id, at } = jobStageChanged.payload.parse(event.payload);
        const asked = to === "waiting" ? await reportedQuestion(tx, move_id) : null;
        await updateOrThrow(
          tx
            .update(jobs)
            .set({
              stage: to,
              stageAt: new Date(at),
              stageEventId: move_id,
              archivedAt: null,
              ...(to === "waiting" ? (asked ? { question: asked } : {}) : { question: null }),
              ...(endsHold(to) ? NO_DRIVER : {}),
            })
            .where(eq(jobs.id, JobId.parse(event.job)))
            .returning({ id: jobs.id }),
        );
        return;
      }
      case jobArchived.type: {
        const { move_id } = jobArchived.payload.parse(event.payload);
        const archived = tx.update(jobs).set({ archivedAt: event.createdAt }).where(and(eq(jobs.id, JobId.parse(event.job)), eq(jobs.stageEventId, move_id))).returning({ id: jobs.id });
        await updateOrThrow(archived);
        return;
      }
      case attemptStarted.type: {
        const key = parseStream(event.stream);
        if (key.kind !== "attempt") throw new ProjectionError(`${event.type} belongs on an attempt stream, not ${event.stream}`);
        await updateOrThrow(tx.update(jobs).set({ ...ATTEMPT_RESET, attempt: key.attempt }).where(eq(jobs.id, key.job)).returning({ id: jobs.id }));
        return;
      }
      case turnRequested.type: {
        const { cause } = turnRequested.payload.parse(event.payload);
        const round = cause && ROUND_OF[cause.kind === "changes" ? `changes:${cause.from}` : cause.kind];
        if (!round) return;
        const bumped = sql`jsonb_set(${jobs.rounds}, ${`{${round}}`}::text[], to_jsonb(coalesce((${jobs.rounds}->>${round})::int, 0) + 1))`;
        const { job, attempt } = attemptKey(event);
        await tx.update(jobs).set({ rounds: bumped }).where(ofCurrentAttempt(job, attempt));
        return;
      }
      case prOpened.type: {
        const { number, url, head_sha } = prOpened.payload.parse(event.payload);
        const { job, attempt } = attemptKey(event);
        await tx.update(jobs).set({ prNumber: number, prUrl: url, prHead: head_sha }).where(ofCurrentAttempt(job, attempt));
        return;
      }
      case checksFinished.type: {
        const { job, attempt } = attemptKey(event);
        const finished = checksFinished.payload.parse(event.payload);
        const started = await tx
          .select({ sha: sql<string>`${events.payload}->>'sha'` })
          .from(events)
          .where(and(eq(events.stream, event.stream), eq(events.type, checksStarted.type), lt(events.streamVersion, event.streamVersion)))
          .orderBy(asc(events.streamVersion));
        // Reads only events before this one, so db:rebuild folds it the same way.
        if (supersededHead(started.map((row) => row.sha), finished.sha)) return;
        await tx.update(jobs).set({ evidence: summarize(finished, event.createdAt) }).where(ofCurrentAttempt(job, attempt));
        return;
      }
      case controlRequested.type: {
        const { kind, attempt, by, reason } = controlRequested.payload.parse(event.payload);
        const job = JobId.parse(event.job);
        if (kind === "stop") await tx.update(jobs).set({ stopRequestedAt: event.createdAt }).where(ofCurrentAttempt(job, attemptOf(attempt)));
        else if (reason === "owner") await driverActed(tx, job, attemptOf(attempt), by, event.createdAt);
        return;
      }
      case answerRecorded.type: {
        const { by } = answerRecorded.payload.parse(event.payload);
        await tx.update(jobs).set({ driverActiveAt: latest(event.createdAt) }).where(and(eq(jobs.id, JobId.parse(event.job)), eq(jobs.driver, by)));
        return;
      }
      case commandRequested.type: {
        const { job, attempt } = attemptKey(event);
        await driverActed(tx, job, attempt, commandRequested.payload.parse(event.payload).by, event.createdAt);
        return;
      }
      case driverChanged.type: {
        const { attempt, driver } = driverChanged.payload.parse(event.payload);
        const held = driver === null ? NO_DRIVER : { driver, driverSince: event.createdAt, driverActiveAt: event.createdAt };
        await tx.update(jobs).set(held).where(ofCurrentAttempt(JobId.parse(event.job), attempt));
        return;
      }
      case prObserved.type: {
        const { attempt, observation, head_owned } = prObserved.payload.parse(event.payload);
        const values = { prState: observation.state, checks: observation.checks, prHeadOwned: head_owned, prMergeable: observation.mergeable };
        await tx.update(jobs).set(values).where(ofCurrentAttempt(JobId.parse(event.job), attempt));
        return;
      }
      case mergeRecorded.type:
        await tx.update(jobs).set({ prState: "merged", merging: null }).where(ofCurrentAttempt(JobId.parse(event.job), mergeRecorded.payload.parse(event.payload).attempt));
        return;
      case mergeDecided.type: {
        const { attempt, head_sha, outcome, blockers, reasons } = mergeDecided.payload.parse(event.payload);
        const job = JobId.parse(event.job);
        const ofThisHead = sql`case when ${jobs.merging} like ${`merge:${job}:${head_sha}:%`} then ${jobs.merging} end`;
        await tx.update(jobs).set({ decision: { headSha: head_sha, outcome, blockers, reasons }, merging: ofThisHead }).where(and(eq(jobs.id, job), eq(jobs.attempt, attempt)));
        return;
      }
      case mergeApproved.type: {
        const { attempt, head_sha, request_id } = mergeApproved.payload.parse(event.payload);
        const job = JobId.parse(event.job);
        await tx.update(jobs).set({ merging: mergeEffectId(job, head_sha, { approval: request_id }) }).where(and(eq(jobs.id, job), eq(jobs.attempt, attempt)));
        return;
      }
      case effectStarted.type: {
        const { effect_id, args, job_attempt } = effectStarted.payload.parse(event.payload);
        if (args.op === "merge_pr") await tx.update(jobs).set({ merging: effect_id }).where(ofCurrentAttempt(JobId.parse(event.job), attemptOf(job_attempt)));
        if (args.op === "revert_pr" && !args.retry) {
          await tx.update(merges).set({ watchState: "reverting" }).where(and(eq(merges.job, JobId.parse(event.job)), eq(merges.attempt, attemptOfMergeId(args.mergeId)), sql`${merges.watchState} is null`));
        }
        return;
      }
      case effectFinished.type:
      case effectFailed.type: {
        const ended = event.type === effectFinished.type ? effectFinished.payload.parse(event.payload) : effectFailed.payload.parse(event.payload);
        if ("next_at" in ended && ended.next_at !== null) return;
        await tx.update(jobs).set({ merging: null }).where(and(eq(jobs.id, JobId.parse(event.job)), eq(jobs.merging, ended.effect_id)));
        return;
      }
      case prFailed.type: {
        const { turn_id, reason, detail } = prFailed.payload.parse(event.payload);
        const text = prFailureQuestion(reason, detail);
        if (text === null) return;
        const question = { id: factoryQuestionId(turn_id), source: "factory", text, options: [], turn: turn_id, askedAt: event.createdAt } as const;
        const { job, attempt } = attemptKey(event);
        await tx.update(jobs).set({ question: questionRow(question) }).where(ofCurrentAttempt(job, attempt));
        return;
      }
      case attemptRetryRequested.type: {
        const { from, note, by, request_id } = attemptRetryRequested.payload.parse(event.payload);
        await tx.update(jobs).set({ retry: { requestId: request_id, from, note, by } }).where(ofCurrentAttempt(JobId.parse(event.job), from));
        return;
      }
      case attentionDismissed.type: {
        const { attempt, item_key } = attentionDismissed.payload.parse(event.payload);
        await tx.update(jobs).set({ dismissedItem: item_key }).where(ofCurrentAttempt(JobId.parse(event.job), attempt));
        return;
      }
      case reactorFailed.type:
      case reactorRecovered.type: {
        const job = JobId.parse(event.job);
        const failed = event.type === reactorFailed.type ? reactorFailed.payload.parse(event.payload) : null;
        const attempt = failed?.attempt ?? reactorRecovered.payload.parse(event.payload).attempt;
        const [row] = await tx.select({ failures: jobs.reactorFailure }).from(jobs).where(ofCurrentAttempt(job, attempt)).for("update");
        if (!row) return;
        const change = failed ? ({ kind: "failed", failure: reactorFailureOfPayload(failed, event.createdAt) } as const) : ({ kind: "recovered" } as const);
        await tx.update(jobs).set({ reactorFailure: reactorFailureRow(foldReactorFailure(reactorFailuresOf(row.failures), change)) }).where(ofCurrentAttempt(job, attempt));
        return;
      }
      case attemptRetryRefused.type: {
        const { from, request_id } = attemptRetryRefused.payload.parse(event.payload);
        await tx
          .update(jobs)
          .set({ retry: null })
          .where(and(ofCurrentAttempt(JobId.parse(event.job), from), sql`${jobs.retry}->>'requestId' = ${request_id}`));
        return;
      }
    }
  },
};

/**
 * The agent's question, read when its report's move lands rather than when the report is appended: ingest appends a
 * whole batch of lines before it applies their moves, so an earlier report's move would clear a question set at append.
 */
async function reportedQuestion(tx: Tx, moveId: string): Promise<QuestionRow | null> {
  const place = reportPlace(moveId);
  if (!place) return null;
  const turn = TurnId.parse(place.turn);
  const [row] = await tx
    .select({ payload: events.payload, createdAt: events.createdAt })
    .from(events)
    .where(and(eq(events.stream, turnStream(turn)), eq(events.streamVersion, place.seq), eq(events.type, stageReported.type)));
  const report = row ? stageReported.payload.parse(row.payload) : null;
  if (!row || report?.stage !== "waiting") return null;
  return questionRow({ id: agentQuestionId(turn, place.seq), source: "agent", text: report.question.text, options: report.question.options, turn, askedAt: row.createdAt });
}

function attemptKey(event: LogEvent) {
  const key = parseStream(event.stream);
  if (key.kind !== "attempt") throw new ProjectionError(`${event.type} belongs on an attempt stream, not ${event.stream}`);
  return key;
}

function turnOf(event: LogEvent): TurnId {
  const key = parseStream(event.stream);
  if (key.kind !== "turn") throw new ProjectionError(`${event.type} belongs on a turn stream, not ${event.stream}`);
  return key.turn;
}

const attemptsProjection: Projection = {
  table: "attempts",
  async apply(tx, event) {
    const set = async (values: Partial<typeof attempts.$inferInsert>) => {
      const { job, attempt } = attemptKey(event);
      const rows = await tx.update(attempts).set(values).where(and(eq(attempts.job, job), eq(attempts.n, attempt))).returning({ n: attempts.n });
      if (rows.length === 0) throw new ProjectionError(`${event.type} on ${event.stream} names an attempt that never started`);
    };
    switch (event.type) {
      case attemptStarted.type: {
        const { job, attempt } = attemptKey(event);
        await tx.insert(attempts).values({ job, n: attempt });
        const { retry } = attemptStarted.payload.parse(event.payload);
        if (retry) await tx.update(attempts).set({ keepUntil: new Date(retry.keepSandboxUntil) }).where(and(eq(attempts.job, job), eq(attempts.n, retry.of)));
        return;
      }
      case sandboxReserved.type: {
        const { name, base_branch = DEFAULT_BRANCH } = sandboxReserved.payload.parse(event.payload);
        return set({ sandboxName: name, baseBranch: base_branch });
      }
      case sandboxAttached.type: {
        const { sandbox_id, snapshot_id } = sandboxAttached.payload.parse(event.payload);
        return set({ sandboxId: sandbox_id, snapshotId: snapshot_id });
      }
      case workspacePrepared.type: {
        const { path, base_sha } = workspacePrepared.payload.parse(event.payload);
        return set({ workspacePath: path, baseSha: base_sha });
      }
      case baseRefreshed.type:
        return set({ baseSha: baseRefreshed.payload.parse(event.payload).base_sha });
      case sessionReady.type: {
        const { session_id } = sessionReady.payload.parse(event.payload);
        await tx.execute(sql`update ${attempts} set session_id = ${session_id} from ${turns}
          where ${turns.id} = ${turnOf(event)} and ${attempts.job} = ${turns.job} and ${attempts.n} = ${turns.attempt}`);
        return;
      }
    }
  },
};

const turnsProjection: Projection = {
  table: "turns",
  async apply(tx, event) {
    const update = async (turn: TurnId, values: Partial<typeof turns.$inferInsert>, to?: TurnState) => {
      const [row] = await tx.select({ state: turns.state }).from(turns).where(eq(turns.id, turn));
      if (!row) throw new ProjectionError(`${event.type} names turn ${turn}, which was never requested`);
      if (to && !canTurnTransition(row.state, to)) throw new ProjectionError(`${event.type} moves turn ${turn} from ${row.state} to ${to}`);
      await tx.update(turns).set(to ? { ...values, state: to } : values).where(eq(turns.id, turn));
    };
    switch (event.type) {
      case turnRequested.type: {
        const { job, attempt } = attemptKey(event);
        const { turn_id, n, kind, prompt, model } = turnRequested.payload.parse(event.payload);
        await tx.insert(turns).values({ id: turn_id, job, attempt, n, kind, prompt, model, state: "pending", requestedAt: event.createdAt });
        return;
      }
      case turnDispatched.type: {
        const { turn_id, generation, run_id } = turnDispatched.payload.parse(event.payload);
        return update(turn_id, { generation, runId: run_id });
      }
      case turnStarted.type: {
        const { turn_id, run_id, sandbox_id, deadline, credential = null } = turnStarted.payload.parse(event.payload);
        return update(turn_id, { runId: run_id, sandboxId: sandbox_id, deadline: new Date(deadline), credential, startedAt: event.createdAt }, "running");
      }
      case turnEnded.type: {
        const { turn_id, outcome, last_seq, cost_usd } = turnEnded.payload.parse(event.payload);
        return update(turn_id, { outcome, lastSeq: last_seq, costUsd: cost_usd, endedAt: event.createdAt }, OUTCOMES[outcome].state);
      }
      case sessionReady.type:
        return update(turnOf(event), { sessionId: sessionReady.payload.parse(event.payload).session_id });
      case agentUsage.type:
        return update(turnOf(event), { sessionCostUsd: agentUsage.payload.parse(event.payload).session_cost_usd });
      case driverFinished.type: {
        const tokens = driverTokens(driverFinished.payload.parse(event.payload).tokens);
        return update(turnOf(event), { inputTokens: tokens?.input ?? null, outputTokens: tokens?.output ?? null, cacheReadTokens: tokens?.cacheRead ?? null, cacheWriteTokens: tokens?.cacheWrite ?? null });
      }
    }
  },
};

const mergesProjection: Projection = {
  table: "merges",
  async apply(tx, event) {
    const ofMerge = (mergeId: string) => and(eq(merges.job, JobId.parse(event.job)), eq(merges.attempt, attemptOfMergeId(mergeId)));
    switch (event.type) {
      case mergeRecorded.type: {
        const { attempt, number, sha, via, by, head_sha, method, trigger, main_before } = mergeRecorded.payload.parse(event.payload);
        await tx.insert(merges).values({ job: JobId.parse(event.job), attempt, number, sha, via, by, at: event.createdAt, headSha: head_sha ?? null, method: method ?? null, trigger: trigger ?? null, mainBefore: main_before ?? null });
        return;
      }
      case watchEnded.type: {
        const { merge_id, state, detail, compared_sha, revert_number } = watchEnded.payload.parse(event.payload);
        await tx.update(merges).set({ watchState: state, watchDetail: detail, comparedSha: compared_sha, revertNumber: revert_number }).where(ofMerge(merge_id));
        return;
      }
      case revertRetryRequested.type:
        await tx.update(merges).set({ watchState: "retrying", revertRetried: true }).where(ofMerge(revertRetryRequested.payload.parse(event.payload).merge_id));
        return;
    }
  },
};

const membersProjection: Projection = {
  table: "members",
  async apply(tx, event) {
    const update = async (login: string, values: Partial<typeof members.$inferInsert>) => {
      const updated = await tx.update(members).set({ ...values, version: event.streamVersion }).where(eq(members.login, login)).returning({ login: members.login });
      if (updated.length === 0) throw new ProjectionError(`${event.type} on ${event.stream} names a login that was never invited`);
    };
    switch (event.type) {
      case memberInvited.type: {
        const { login, token_hash, expires_at, by } = memberInvited.payload.parse(event.payload);
        const invited = {
          state: "invited" as const,
          githubId: null,
          githubLogin: null,
          tokenHash: token_hash,
          expiresAt: new Date(expires_at),
          invitedBy: by,
          invitedAt: event.createdAt,
          joinedAt: null,
          removedAt: null,
          version: event.streamVersion,
        };
        await tx.insert(members).values({ login, ...invited }).onConflictDoUpdate({ target: members.login, set: invited });
        return;
      }
      case memberJoined.type: {
        const { login, github_id, github_login } = memberJoined.payload.parse(event.payload);
        return update(login, { state: "active", githubId: github_id, githubLogin: github_login, tokenHash: null, expiresAt: null, joinedAt: event.createdAt });
      }
      case memberRemoved.type:
        return update(memberRemoved.payload.parse(event.payload).login, { state: "removed", tokenHash: null, expiresAt: null, removedAt: event.createdAt });
    }
  },
};

/** boardFactsProjection runs last: it folds the card facts onto the rows the others wrote for the same event. */
export const PROJECTIONS: readonly Projection[] = [jobsProjection, turnsProjection, attemptsProjection, mergesProjection, membersProjection, boardFactsProjection];

const tablesOf = (projections: readonly Projection[]) => [...new Set(projections.map((p) => p.table))];

export async function project(tx: Tx, event: LogEvent, projections = PROJECTIONS): Promise<void> {
  for (const projection of projections) await projection.apply(tx, event);
}

/** Empties the projections and replays the whole log into them, in seq order. Returns how many events it replayed. */
export function rebuild(db: Db, projections = PROJECTIONS): Promise<number> {
  return db.transaction(async (tx) => {
    // Share mode blocks appends, so no event lands between the truncate and the end of the replay.
    await tx.execute(sql`lock table ${events} in share mode`);
    if (projections.length) await tx.execute(sql.raw(`truncate ${tablesOf(projections).map((table) => `"${table}"`).join(", ")}`));
    return replay(tx, projections);
  });
}

async function replay(tx: Tx, projections: readonly Projection[]): Promise<number> {
  let replayed = 0;
  for (let after = 0; ; ) {
    const batch = await tx.select(EVENT_COLUMNS).from(events).where(gt(events.seq, after)).orderBy(asc(events.seq)).limit(1000);
    if (batch.length === 0) break;
    for (const event of batch) {
      await project(tx, event, projections);
      after = event.seq;
    }
    replayed += batch.length;
  }
  return replayed;
}

export interface RebuildCheck {
  replayed: number;
  /** `differing` maps each row key whose stored and replayed rows are not equal to the columns that differ. */
  tables: { table: string; rows: number; differing: Record<string, string[]> }[];
}

const KEYED = { jobs: "id", attempts: "job, n", turns: "id", members: "login" } as const;

/**
 * db:rebuild without touching a stored table: the replay writes temporary tables that shadow the projections for this one
 * transaction, and every stored jobs, attempts, turns and members row is compared with its replayed row in the same snapshot. Safe against
 * production: it reads the log and the projections and takes no lock that blocks a writer.
 */
export function checkRebuild(db: Db): Promise<RebuildCheck> {
  return db.transaction(
    async (tx) => {
      const rowsOf = async (schema: "public" | "pg_temp", table: keyof typeof KEYED) => {
        const { rows } = await tx.execute<{ key: string; row: Record<string, unknown> }>(sql.raw(`select concat_ws('#', ${KEYED[table]}) as key, to_jsonb(t) as row from ${schema}."${table}" t`));
        return new Map(rows.map((r) => [r.key, r.row]));
      };
      const tables = Object.keys(KEYED) as (keyof typeof KEYED)[];
      const stored = await Promise.all(tables.map((table) => rowsOf("public", table)));
      for (const table of tablesOf(PROJECTIONS)) await tx.execute(sql.raw(`create temp table "${table}" (like public."${table}" including all) on commit drop`));
      // The replay names tables unqualified, so a role or database search_path listing public first would replay into production.
      await tx.execute(sql`set local search_path = pg_temp, public`);
      for (const table of tablesOf(PROJECTIONS)) {
        const { rows } = await tx.execute<{ schema: string }>(sql`select n.nspname as schema from pg_class c join pg_namespace n on n.oid = c.relnamespace where c.oid = to_regclass(${`"${table}"`})`);
        if (!rows[0]?.schema.startsWith("pg_temp")) throw new Error(`checkRebuild: ${table} resolves to ${rows[0]?.schema ?? "nothing"}, not a temporary table`);
      }
      const replayed = await replay(tx, PROJECTIONS);
      const rebuilt = await Promise.all(tables.map((table) => rowsOf("pg_temp", table)));
      return {
        replayed,
        tables: tables.map((table, i) => ({ table, rows: stored[i]!.size, differing: differingColumns(stored[i]!, rebuilt[i]!) })),
      };
    },
    { isolationLevel: "repeatable read" },
  );
}

function differingColumns(stored: Map<string, Record<string, unknown>>, rebuilt: Map<string, Record<string, unknown>>): Record<string, string[]> {
  const differing: Record<string, string[]> = {};
  for (const key of new Set([...stored.keys(), ...rebuilt.keys()])) {
    const [a, b] = [stored.get(key), rebuilt.get(key)];
    const columns = !a || !b ? [a ? "(not rebuilt)" : "(not stored)"] : [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((c) => JSON.stringify(a[c]) !== JSON.stringify(b[c]));
    if (columns.length > 0) differing[key] = columns;
  }
  return differing;
}
