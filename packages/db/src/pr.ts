import { type AttemptNumber, attemptBranch, DEFAULT_BRANCH, factoryEventId, type JobId, PR_BODY_MAX, PR_TITLE_MAX, RepoFullName, type SandboxId, type ScreenshotClaim, type Stage, type TurnId } from "@factory/core";
import { baseRefreshed, clip, type PrEvidence, type PrFailure, prFailed, prOpened, prPushing, prRequested, sandboxAttached, sandboxReserved, TITLE_MAX, turnRequested, workspacePrepared } from "@factory/events";
import { and, eq, sql } from "drizzle-orm";
import { NO_PR_FOLD, prFoldWith, type PrState } from "./pr-fold";

export type { PrState };
import type { Db, Queryable } from "./pool";
import { type LogEvent, readStream } from "./read";
import { events, jobs } from "./schema";
import { moveStage } from "./stage";
import { insertEvents, type NewEvent, VersionConflict } from "./store";
import { attemptStream, turnStream } from "./streams";
import { turnHome } from "./turns";
import { wakeJob } from "./wakes";

export type PrSettled = { kind: "opened"; number: number; url: string; headSha: string };

export interface PrHandoff {
  job: JobId;
  attempt: AttemptNumber;
  turn: TurnId;
  repo: RepoFullName;
  base: { branch: string; sha: string };
  head: { branch: string };
  sandboxId: SandboxId;
  attemptTurns: TurnId[];
  mode: "scratch" | "clone";
  text: { title: string; body: string };
  claimedScreenshots: { claims: ScreenshotClaim[]; requestedAt: Date } | null;
  bases: string[];
  baseRefreshed: boolean;
  baseOfOwnedHead: Map<string, string>;
  prNumber: number | null;
  settled: PrSettled | null;
  superseded: boolean;
}

export class Superseded extends Error {
  override readonly name = "Superseded";
  constructor(readonly turn: TurnId) {
    super(`a later turn replaced ${turn}, so its PR is not pushed`);
  }
}

const requestedTurns = (facts: readonly LogEvent[]) => facts.filter((f) => f.type === turnRequested.type).map((f) => turnRequested.payload.parse(f.payload));


export const prStateOf = (facts: readonly LogEvent[], turn: TurnId): PrState => facts.reduce((fold, fact) => prFoldWith(fold, fact, turn), NO_PR_FOLD).state;

function isSuperseded(facts: readonly LogEvent[], turn: TurnId): boolean {
  const requested = requestedTurns(facts);
  const n = requested.find((t) => t.turn_id === turn)?.n ?? 0;
  return requested.some((t) => t.n > n);
}

export async function loadPrHandoff(db: Db, input: { job: JobId; attempt: AttemptNumber; turn: TurnId; requestSeq: number | null }): Promise<PrHandoff> {
  const home = await turnHome(db, input.turn);
  if (home.job !== input.job || home.attempt !== input.attempt) throw new Error(`turn ${input.turn} belongs to ${home.job}#${home.attempt}, not ${input.job}#${input.attempt}`);
  const [job] = await db.select({ key: jobs.key, title: jobs.title, repo: jobs.repo }).from(jobs).where(eq(jobs.id, input.job));
  if (!job) throw new Error(`job ${input.job} has no row`);

  let sandboxId: SandboxId | null = null;
  let baseBranch: string = DEFAULT_BRANCH;
  let mode: "scratch" | "clone" | null = null;
  let n: number | null = null;
  let settled: PrSettled | null = null;
  let prNumber: number | null = null;
  const bases: string[] = [];
  const baseOfOwnedHead = new Map<string, string>();
  const latestBase = () => {
    const base = bases.at(-1);
    if (!base) throw new Error(`turn ${input.turn}'s attempt recorded a PR head before its workspace`);
    return base;
  };
  const facts = await readStream(db, attemptStream(input.job, input.attempt), 0, 10_000);
  for (const fact of facts) {
    switch (fact.type) {
      case sandboxReserved.type:
        baseBranch = sandboxReserved.payload.parse(fact.payload).base_branch ?? DEFAULT_BRANCH;
        break;
      case sandboxAttached.type:
        sandboxId = sandboxAttached.payload.parse(fact.payload).sandbox_id;
        break;
      case workspacePrepared.type: {
        const prepared = workspacePrepared.payload.parse(fact.payload);
        mode = prepared.mode;
        bases.push(prepared.base_sha);
        break;
      }
      case baseRefreshed.type:
        bases.push(baseRefreshed.payload.parse(fact.payload).base_sha);
        break;
      case turnRequested.type: {
        const requested = turnRequested.payload.parse(fact.payload);
        if (requested.turn_id === input.turn) n = requested.n;
        break;
      }
      case prPushing.type: {
        const { head_sha, base_sha } = prPushing.payload.parse(fact.payload);
        baseOfOwnedHead.set(head_sha, base_sha ?? latestBase());
        break;
      }
      case prOpened.type: {
        const opened = prOpened.payload.parse(fact.payload);
        if (!baseOfOwnedHead.has(opened.head_sha)) baseOfOwnedHead.set(opened.head_sha, latestBase());
        prNumber = opened.number;
        if (opened.turn_id === input.turn) settled = { kind: "opened", number: opened.number, url: opened.url, headSha: opened.head_sha };
        break;
      }
    }
  }
  if (!sandboxId || !mode || n === null) throw new Error(`turn ${input.turn} has no sandbox, workspace or request to open a PR from`);

  const request = input.requestSeq === null ? null : await requestAt(db, input.turn, input.requestSeq);
  return {
    job: input.job,
    attempt: input.attempt,
    turn: input.turn,
    repo: RepoFullName.parse(job.repo),
    base: { branch: baseBranch, sha: latestBase() },
    head: { branch: attemptBranch(job.key, input.attempt) },
    sandboxId,
    attemptTurns: requestedTurns(facts).map((t) => t.turn_id),
    mode,
    text: {
      title: clip(oneLine(request?.payload.title ?? "") || oneLine(job.title), PR_TITLE_MAX),
      body: clip(request?.payload.body.trim() || `Opened by Marshal Factory for ${job.key}, turn ${n}.`, PR_BODY_MAX),
    },
    claimedScreenshots: request?.payload.screenshots?.length ? { claims: request.payload.screenshots, requestedAt: request.at } : null,
    bases,
    baseRefreshed: bases.length > 1,
    baseOfOwnedHead,
    prNumber,
    settled,
    superseded: isSuperseded(facts, input.turn),
  };
}

const oneLine = (text: string) => text.replace(/[\s\u0000-\u001f\u007f]+/g, " ").trim();

async function requestAt(db: Db, turn: TurnId, seq: number) {
  const [row] = await db
    .select({ payload: events.payload, at: events.createdAt })
    .from(events)
    .where(and(eq(events.stream, turnStream(turn)), eq(events.streamVersion, seq), eq(events.type, prRequested.type)));
  if (!row) throw new Error(`turn ${turn} has no pr.requested at seq ${seq}`);
  return { payload: prRequested.payload.parse(row.payload), at: row.at };
}

export type PrResult = { kind: "opened"; number: number; url: string; headSha: string; evidence?: PrEvidence } | { kind: "empty" } | { kind: "failed"; reason: PrFailure; detail: string };

export async function recordPrHead(db: Db, h: PrHandoff, headSha: string): Promise<void> {
  const stream = attemptStream(h.job, h.attempt);
  const fact: NewEvent = { type: prPushing, source: "workflows", payload: { turn_id: h.turn, head_sha: headSha, base_sha: h.base.sha }, idempotencyKey: `pr-pushing:${h.turn}:${headSha}` };
  for (let tries = 1; ; tries++) {
    try {
      await db.transaction(async (tx) => {
        const facts = await readStream(tx, stream, 0, 10_000);
        if (isSuperseded(facts, h.turn)) throw new Superseded(h.turn);
        await insertEvents(tx, stream, [fact], { expectedVersion: facts.at(-1)?.streamVersion ?? 0 });
      });
      return;
    } catch (error) {
      if (!(error instanceof VersionConflict) || tries >= 3) throw error;
    }
  }
}

export async function recordPrResult(db: Db, h: PrHandoff, result: PrResult, settlingRun: string | null): Promise<void> {
  const stream = attemptStream(h.job, h.attempt);
  const turn_id = h.turn;
  const settled = result.kind === "empty" ? { kind: "failed" as const, reason: "no_changes" as const, detail: `the turn changed no files against ${h.base.sha.slice(0, 12)}` } : result;
  const fact: NewEvent =
    settled.kind === "opened"
      ? { type: prOpened, source: "workflows", payload: { turn_id, number: settled.number, url: settled.url, head_sha: settled.headSha, ...(settled.evidence ? { evidence: settled.evidence } : {}) }, idempotencyKey: `pr-opened:${turn_id}` }
      : {
          type: prFailed,
          source: "workflows",
          payload: { turn_id, reason: settled.reason, detail: clip(settled.detail, TITLE_MAX) },
          idempotencyKey: settlingRun === null ? `pr-failed:${turn_id}:${settled.reason}` : `pr-failed:${turn_id}:${settlingRun}:${settled.reason}`,
        };
  const stage: Stage = result.kind === "opened" ? "pr" : "waiting";
  for (let tries = 1; ; tries++) {
    try {
      return await db.transaction(async (tx) => {
        const facts = await readStream(tx, stream, 0, 10_000);
        if (isSuperseded(facts, h.turn)) throw new Superseded(h.turn);
        const [row] = await insertEvents(tx, stream, [fact], { expectedVersion: facts.at(-1)?.streamVersion ?? 0 });
        if (row?.inserted) await wakeJob(tx, h.job);
        const [job] = await tx.select({ stage: jobs.stage, stopped: jobs.stopRequestedAt, now: sql<Date>`now()` }).from(jobs).where(eq(jobs.id, h.job));
        if (!job) throw new Error(`job ${h.job} has no row`);
        // A PR that started before a stop keeps its result, but the stop owns the stage from then on.
        if (job.stage === stage || job.stopped !== null || (settled.kind === "failed" && settled.reason === "pr_gone")) return;
        await moveStage(tx, h.job, { stage, at: row?.createdAt ?? new Date(job.now), eventId: factoryEventId("pr_result", stage, h.turn), branch: h.head.branch });
      });
    } catch (error) {
      if (!(error instanceof VersionConflict) || tries >= 3) throw error;
    }
  }
}

/** Whether the job's one stop was recorded, so a run about to start a new effect (openPr) stands down. */
export async function stopRequested(db: Queryable, job: JobId): Promise<boolean> {
  const [row] = await db.select({ at: jobs.stopRequestedAt }).from(jobs).where(eq(jobs.id, job));
  return row?.at != null;
}
