import {
  ActorId,
  legacySandboxCredential,
  type Answer,
  AttemptNumber,
  type EffectId,
  type EffectView,
  mergeIdOf,
  type MergeApproval,
  type MergeAssessment,
  type RecordedDecision,
  attemptBranch,
  clipText,
  DEFAULT_BRANCH,
  type ControlId,
  type ChecksRun,
  type CommandFact,
  commandsOf,
  planChecks,
  type RecipeHash,
  type ControlState,
  type Driver,
  JOB_LIMITS,
  type JobId,
  type JobProgress,
  OUTCOMES,
  type PrRetry,
  type PrView,
  type QuestionId,
  type ReactorFact,
  type RetryRecord,
  type RetryRequest,
  RepoFullName,
  type SandboxId,
  type SandboxSlot,
  settleMoveId,
  factoryEventId,
  type StoredCause,
  type TurnId,
  turnOfQuestion,
  type TurnView,
} from "@factory/core";
import {
  answerRecorded,
  attemptRetryRefused,
  attemptRetryRequested,
  attemptStarted,
  attemptOf,
  checksFinished,
  checksStarted,
  clip,
  commandEnded,
  commandRequested,
  commandStarted,
  controlDelivered,
  controlReceived,
  controlRequested,
  controlSettled,
  driverChanged,
  effectFailed,
  effectFinished,
  effectStarted,
  jobStageChanged,
  mergeApproved,
  mergeDecided,
  mergeRecorded,
  promptSent,
  prDispatched,
  prObserved,
  prFailed,
  prOpened,
  prPushing,
  prRequested,
  prRetryRequested,
  revertRetryRequested,
  watchEnded,
  sandboxAttached,
  sandboxReleased,
  sandboxReleaseRequested,
  sandboxReserved,
  TITLE_MAX,
  turnDispatched,
  turnEnded,
  turnRequested,
  turnStarted,
} from "@factory/events";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { openAttempt } from "./attempts";
import { lastDeliveryAt } from "./deliveries";
import { sandboxNameOf } from "./jobs";
import { type PrState, prStateOf } from "./pr";
import type { Db, Queryable } from "./pool";
import { questionOf } from "./question";
import { reactorFailuresOf } from "./reactor-failures";
import { readStream, streamHead } from "./read";
import { loadPinnedRecipe } from "./recipes";
import { slotOf } from "./requests";
import { events, jobs, jobWakes, repos, turns as turnRows } from "./schema";
import { moveStage } from "./stage";
import { insertEvents, isDeadlock, type NewEvent, VersionConflict } from "./store";
import { attemptStream, jobStream, turnStream } from "./streams";
import { turnSpendUsd } from "./spend";
import { wakeJob } from "./wakes";

const PR_VIEW = { none: "none", in_flight: "dispatched", failed: "failed", opened: "opened" } as const satisfies Record<PrState, TurnView["pr"]>;

export type JobFact = { kind: "sandbox_released"; sandboxId: SandboxId } | { kind: "sandbox_release_requested"; sandboxId: SandboxId; reason: "stop_undelivered" | "command_unstopped" } | { kind: "control_delivered"; control: ControlId; turn: TurnId } | Exclude<ReactorFact, { kind: "command_ended" | "checks_lost" }>;

export interface ProgressPolicy {
  keptSandboxMs?: number;
}

export function loadJobProgress(db: Db, job: JobId, maxRunning: number, { keptSandboxMs = JOB_LIMITS.keptSandboxMs }: ProgressPolicy = {}): Promise<JobProgress> {
  return db.transaction(
    async (tx) => {
      const [row] = await tx
        .select({ key: jobs.key, title: jobs.title, repo: jobs.repo, harness: jobs.harness, autonomy: repos.autonomy, requireBugbot: repos.requireBugbot, task: jobs.task, stage: jobs.stage, stageAt: jobs.stageAt, stageEventId: jobs.stageEventId, attempt: jobs.attempt, question: jobs.question, reactorFailure: jobs.reactorFailure })
        .from(jobs)
        .innerJoin(repos, eq(repos.fullName, jobs.repo))
        .where(eq(jobs.id, job));
      if (!row) throw new Error(`job ${job} was never claimed`);
      const attempt = AttemptNumber.parse(row.attempt);
      const [wake] = await tx.select({ version: jobWakes.version, hintedAt: jobWakes.hintedAt }).from(jobWakes).where(eq(jobWakes.job, job));

      let jobVersion = 0;
      let stageCause: StoredCause | null = null;
      let released = false;
      let releaseRequested = false;
      let retry: RetryRequest | null = null;
      const prRetries: PrRetry[] = [];
      const answers = new Map<QuestionId, Answer>();
      const controls = new Map<ControlId, ControlState>();
      let observed: PrView["observed"] = null;
      let required: PrView["required"] = null;
      let merge: JobProgress["merge"] = null;
      let decision: RecordedDecision | null = null;
      const approvals: MergeApproval[] = [];
      const effects = new Map<EffectId, EffectView>();
      const settleEffect = (id: EffectId, state: EffectView["state"]) => {
        const view = effects.get(id);
        if (view) effects.set(id, { ...view, state });
      };
      const observedHeads: { sha: string; at: Date }[] = [];
      let latestHead: { sha: string; at: Date } | null = null;
      const headAt = (sha: string, at: Date) => {
        if (!latestHead || at >= latestHead.at) latestHead = { sha, at };
      };
      let driver: Driver | null = null;
      const driverActed = (by: string, at: Date) => {
        if (driver?.by === by && at > driver.lastActiveAt) driver = { ...driver, lastActiveAt: at };
      };
      const changeControl = (id: ControlId, change: Partial<ControlState>) => {
        const control = controls.get(id);
        if (control) controls.set(id, { ...control, ...change });
      };
      for (const fact of await readStream(tx, jobStream(job), 0, 10_000)) {
        jobVersion = fact.streamVersion;
        if (fact.type === jobStageChanged.type) stageCause = jobStageChanged.payload.parse(fact.payload).cause;
        else if (fact.type === sandboxReleased.type) released ||= sandboxReleased.payload.parse(fact.payload).attempt === attempt;
        else if (fact.type === sandboxReleaseRequested.type) releaseRequested ||= sandboxReleaseRequested.payload.parse(fact.payload).attempt === attempt;
        else if (fact.type === prRetryRequested.type) {
          const { turn_id, request_id } = prRetryRequested.payload.parse(fact.payload);
          prRetries.push({ requestId: request_id, turn: turn_id, seq: fact.seq });
        } else if (fact.type === attemptRetryRequested.type) {
          const { from, note, by, request_id } = attemptRetryRequested.payload.parse(fact.payload);
          if (from === attempt) retry = { requestId: request_id, from, note, by, at: fact.createdAt };
        } else if (fact.type === attemptRetryRefused.type) {
          if (attemptRetryRefused.payload.parse(fact.payload).request_id === retry?.requestId) retry = null;
        } else if (fact.type === answerRecorded.type) {
          const { question_id, option, text, by } = answerRecorded.payload.parse(fact.payload);
          answers.set(question_id, { questionId: question_id, option, text, by });
          driverActed(by, fact.createdAt);
        } else if (fact.type === controlRequested.type) {
          const { control_id, kind, text, reason, by, attempt: of } = controlRequested.payload.parse(fact.payload);
          if (attemptOf(of) !== attempt) continue;
          controls.set(control_id, { id: control_id, kind, text, reason, requestedAt: fact.createdAt, delivered: null, settled: null });
          if (kind !== "stop" && reason === "owner") driverActed(by, fact.createdAt);
        } else if (fact.type === driverChanged.type) {
          const { attempt: of, driver: by } = driverChanged.payload.parse(fact.payload);
          if (of === attempt) driver = by === null ? null : { by: ActorId.parse(by), since: fact.createdAt, lastActiveAt: fact.createdAt };
        } else if (fact.type === controlDelivered.type) {
          const { control_id, turn_id } = controlDelivered.payload.parse(fact.payload);
          changeControl(control_id, { delivered: { turn: turn_id, at: fact.createdAt } });
        } else if (fact.type === controlSettled.type) {
          const { control_id, result } = controlSettled.payload.parse(fact.payload);
          changeControl(control_id, { settled: result });
        } else if (fact.type === prObserved.type) {
          const { attempt: of, fingerprint, observation } = prObserved.payload.parse(fact.payload);
          if (of !== attempt) continue;
          observed = { fingerprint, state: observation.state, author: observation.author };
          if (observation.required) required = { headSha: observation.headSha, baseRef: observation.baseRef, checks: observation.required };
          observedHeads.push({ sha: observation.headSha, at: fact.createdAt });
          headAt(observation.headSha, fact.createdAt);
        } else if (fact.type === mergeRecorded.type) {
          const { attempt: of, via, sha, number, method, main_before } = mergeRecorded.payload.parse(fact.payload);
          if (of === attempt) merge = { id: mergeIdOf(job, attempt), via, sha, number, method: method ?? null, mainBefore: main_before ?? null, at: fact.createdAt, ended: [], retry: null };
        } else if (fact.type === watchEnded.type) {
          const { merge_id, state, retry, compared_sha, detail, revert_number } = watchEnded.payload.parse(fact.payload);
          const watched = merge as JobProgress["merge"];
          if (watched?.id === merge_id) merge = { ...watched, ended: [...watched.ended, { state, retry, compared: compared_sha, detail, revertNumber: revert_number }] };
        } else if (fact.type === revertRetryRequested.type) {
          const { merge_id, by, request_id } = revertRetryRequested.payload.parse(fact.payload);
          const watched = merge as JobProgress["merge"];
          if (watched?.id === merge_id) merge = { ...watched, retry: { requestId: request_id, by } };
        } else if (fact.type === mergeDecided.type) {
          const { attempt: of, head_sha, outcome, blockers, reasons, waiting_on, fingerprint } = mergeDecided.payload.parse(fact.payload);
          if (of === attempt) decision = { headSha: head_sha, outcome, blockers, reasons, waitingOn: waiting_on, fingerprint, seq: fact.streamVersion };
        } else if (fact.type === mergeApproved.type) {
          const { attempt: of, head_sha, by, request_id } = mergeApproved.payload.parse(fact.payload);
          if (of === attempt) approvals.push({ requestId: request_id, headSha: head_sha, by });
        } else if (fact.type === effectStarted.type) {
          const { effect_id, args, attempt: n, run_id, lease_until, job_attempt } = effectStarted.payload.parse(fact.payload);
          if (attemptOf(job_attempt) !== attempt) continue;
          effects.set(effect_id, { effect: args, startedAt: effects.get(effect_id)?.startedAt ?? fact.createdAt, state: { state: "in_flight", attempt: n, runId: run_id, leaseUntil: new Date(lease_until) } });
        } else if (fact.type === effectFinished.type) {
          const { effect_id, attempt: n, result } = effectFinished.payload.parse(fact.payload);
          settleEffect(effect_id, { state: "done", attempt: n, result });
        } else if (fact.type === effectFailed.type) {
          const { effect_id, attempt: n, error, next_at } = effectFailed.payload.parse(fact.payload);
          settleEffect(effect_id, next_at ? { state: "retry", attempt: n, nextAt: new Date(next_at), error } : { state: "gave_up", attempt: n, error });
        }
      }

      let attemptVersion = 0;
      let sandbox: SandboxSlot = { state: "none", name: sandboxNameOf(job, attempt) };
      const turns = new Map<TurnId, TurnView>();
      let prNumber: number | null = null;
      let prUrl = "";
      let opened: RetryRecord | null = null;
      const ownedHeads = new Set<string>();
      const turnOfHead = new Map<string, TurnId>();
      const headSeenAt = new Map<string, Date>();
      const seeHead = (sha: string, at: Date) => {
        const first = headSeenAt.get(sha);
        if (!first || at < first) headSeenAt.set(sha, at);
      };
      const commandFacts: CommandFact[] = [];
      let pinned: RecipeHash | null = null;
      let baseBranch: string = DEFAULT_BRANCH;
      const checkRuns = new Map<string, ChecksRun>();
      const checked = new Set<string>();
      const update = (id: TurnId, change: Partial<TurnView>) => {
        const turn = turns.get(id);
        if (turn) turns.set(id, { ...turn, ...change });
      };
      const facts = await readStream(tx, attemptStream(job, attempt), 0, 10_000);
      for (const fact of facts) {
        attemptVersion = fact.streamVersion;
        switch (fact.type) {
          case attemptStarted.type:
            opened = attemptStarted.payload.parse(fact.payload).retry ?? null;
            break;
          case sandboxReserved.type: {
            const { name, recipe_hash, base_branch = DEFAULT_BRANCH } = sandboxReserved.payload.parse(fact.payload);
            sandbox = { state: "reserved", name };
            pinned = recipe_hash ?? null;
            baseBranch = base_branch;
            break;
          }
          case sandboxAttached.type: {
            const { name, sandbox_id, credential = legacySandboxCredential(row.harness) } = sandboxAttached.payload.parse(fact.payload);
            sandbox = { state: "attached", name, sandboxId: sandbox_id, credential };
            break;
          }
          case turnRequested.type: {
            const { turn_id, n, cause = { kind: "start" } } = turnRequested.payload.parse(fact.payload);
            commandFacts.push({ kind: "turn_requested", turn: turn_id });
            turns.set(turn_id, { id: turn_id, n, state: "pending", dispatch: null, requestedAt: fact.createdAt, lastFactAt: fact.createdAt, pr: "none", prDispatchSeq: null, prRunId: null, cause, controls: [], lastSteerPromptSeq: null, outcome: null });
            break;
          }
          case turnDispatched.type: {
            const { turn_id, generation, run_id } = turnDispatched.payload.parse(fact.payload);
            if (generation > (turns.get(turn_id)?.dispatch?.generation ?? 0)) update(turn_id, { dispatch: { generation, runId: run_id }, lastFactAt: fact.createdAt });
            break;
          }
          case turnStarted.type:
            update(turnStarted.payload.parse(fact.payload).turn_id, { state: "running", lastFactAt: fact.createdAt });
            break;
          case turnEnded.type: {
            const { turn_id, outcome } = turnEnded.payload.parse(fact.payload);
            update(turn_id, { state: OUTCOMES[outcome].state, outcome });
            break;
          }
          case prDispatched.type: {
            const { turn_id, run_id } = prDispatched.payload.parse(fact.payload);
            update(turn_id, { prDispatchSeq: fact.seq, prRunId: run_id });
            break;
          }
          case prPushing.type: {
            const { head_sha, turn_id } = prPushing.payload.parse(fact.payload);
            ownedHeads.add(head_sha);
            turnOfHead.set(head_sha, turn_id);
            seeHead(head_sha, fact.createdAt);
            break;
          }
          case prOpened.type: {
            const { number, url, head_sha, turn_id } = prOpened.payload.parse(fact.payload);
            commandFacts.push({ kind: "pr_settled", turn: turn_id, failure: null });
            prNumber = number;
            prUrl = url;
            headAt(head_sha, fact.createdAt);
            ownedHeads.add(head_sha);
            turnOfHead.set(head_sha, turn_id);
            seeHead(head_sha, fact.createdAt);
            break;
          }
          case prFailed.type: {
            const { turn_id, reason } = prFailed.payload.parse(fact.payload);
            commandFacts.push({ kind: "pr_settled", turn: turn_id, failure: reason });
            break;
          }
          case commandRequested.type: {
            const { id, text, by } = commandRequested.payload.parse(fact.payload);
            commandFacts.push({ kind: "command_requested", id, text, by });
            driverActed(by, fact.createdAt);
            break;
          }
          case commandStarted.type: {
            const { id, run_id } = commandStarted.payload.parse(fact.payload);
            commandFacts.push({ kind: "command_started", id, runId: run_id, at: fact.createdAt });
            break;
          }
          case checksStarted.type: {
            const { sha, run_id } = checksStarted.payload.parse(fact.payload);
            checkRuns.set(sha, { runId: run_id, startedAt: fact.createdAt });
            break;
          }
          case checksFinished.type: {
            checked.add(checksFinished.payload.parse(fact.payload).sha);
            break;
          }
          case commandEnded.type: {
            const { id, outcome, exit_code } = commandEnded.payload.parse(fact.payload);
            commandFacts.push({ kind: "command_ended", id, outcome, exitCode: exit_code });
            break;
          }
        }
      }
      for (const { sha, at } of observedHeads) seeHead(sha, at);

      const liveId = [...turns.values()].find((t) => t.state === "pending" || t.state === "running")?.id;
      const [head] = liveId ? await tx.select({ at: events.createdAt }).from(events).where(eq(events.stream, turnStream(liveId))).orderBy(desc(events.streamVersion)).limit(1) : [];
      const steering = await steeringOf(tx, [...turns.keys()]);
      const assessed = await assessmentsOf(tx, [...new Set(turnOfHead.values())]);
      const assessments = new Map([...turnOfHead].map(([head, turn]) => [head, assessed.get(turn) ?? null]));
      const views = [...turns.values()].map((t) => ({
        ...t,
        lastFactAt: t.id === liveId && head && head.at > t.lastFactAt ? head.at : t.lastFactAt,
        pr: PR_VIEW[prStateOf(facts, t.id)],
        ...steering.get(t.id),
      }));
      const all = [...controls.values()];
      const spend = turnSpendUsd("turns");
      const [spent] = await tx
        .select({ usd: sql<string | null>`sum(${spend}) filter (where ${turnRows.attempt} = ${attempt})`, jobUsd: sql<string | null>`sum(${spend})` })
        .from(turnRows)
        .where(eq(turnRows.job, job));
      const live = views.find((t) => t.id === liveId) ?? null;
      const recipe = pinned ? await loadPinnedRecipe(tx, pinned) : null;
      // The closure assigns latestHead, which TypeScript cannot see, so it would narrow the variable to its initial null.
      const prHead = latestHead as { sha: string } | null;
      return {
        job: { id: job, key: row.key, repo: RepoFullName.parse(row.repo), task: row.task ?? row.title, branch: attemptBranch(row.key, attempt), stage: row.stage, stageAt: row.stageAt, stageCause, stageEventId: row.stageEventId, version: jobVersion },
        wake: { version: wake?.version ?? 0, hintedAt: wake?.hintedAt ?? null },
        attempt: { n: attempt, version: attemptVersion, baseBranch, sandbox, released, releaseRequested, retryRecord: opened, turns: views, ownedHeads },
        retry,
        live,
        question: row.stage === "waiting" ? questionOf(row.question) : null,
        intents: {
          prRetries: prRetries.filter((r) => turns.has(r.turn)),
          answers: new Map([...answers].filter(([question]) => turns.has(turnOfQuestion(question)))),
          controls: all.filter((c) => c.kind !== "stop"),
          stop: all.find((c) => c.kind === "stop") ?? null,
        },
        capacity: await slotOf(tx, job, maxRunning),
        spend: { usd: Number(spent?.usd ?? 0), jobUsd: Number(spent?.jobUsd ?? 0) },
        pr: prNumber === null || !prHead ? null : { number: prNumber, url: prUrl, head: prHead.sha, headSeenAt, observed, required, assessments },
        merge,
        policy: { autonomy: row.autonomy, keptSandboxMs, requireBugbot: row.requireBugbot },
        decision,
        approvals,
        effects,
        driver,
        commands: commandsOf(commandFacts),
        checks: { planned: recipe !== null && planChecks({ recipe, packageJson: null, files: [] }).checks.length > 0, started: checkRuns, finished: checked },
        webhooks: { lastDeliveryAt: await lastDeliveryAt(tx, "github") },
        reactorFailure: reactorFailuresOf(row.reactorFailure).running,
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

async function assessmentsOf(tx: Queryable, ids: readonly TurnId[]): Promise<Map<TurnId, MergeAssessment>> {
  const assessed = new Map<TurnId, MergeAssessment>();
  if (ids.length === 0) return assessed;
  const rows = await tx
    .select({ stream: events.stream, payload: events.payload })
    .from(events)
    .where(and(inArray(events.stream, ids.map(turnStream)), eq(events.type, prRequested.type)))
    .orderBy(asc(events.seq));
  for (const row of rows) {
    const { assessment } = prRequested.payload.parse(row.payload);
    const turn = row.stream.slice("turn:".length) as TurnId;
    if (assessment) {
      const { notes, confidence, ...rest } = assessment;
      assessed.set(turn, { ...rest, confidence: confidence.reason ? { confident: confidence.confident, reason: confidence.reason } : { confident: confidence.confident }, ...(notes ? { notes } : {}) });
    }
    else assessed.delete(turn);
  }
  return assessed;
}

type Steering = Pick<TurnView, "controls" | "lastSteerPromptSeq">;

async function steeringOf(tx: Queryable, ids: readonly TurnId[]): Promise<Map<TurnId, Steering>> {
  const steering = new Map<TurnId, Steering>();
  if (ids.length === 0) return steering;
  const rows = await tx
    .select({ stream: events.stream, type: events.type, seq: events.streamVersion, controlId: sql<string | null>`${events.payload}->>'control_id'`, source: sql<string | null>`${events.payload}->>'source'` })
    .from(events)
    .where(and(inArray(events.stream, ids.map(turnStream)), inArray(events.type, [controlReceived.type, promptSent.type])))
    .orderBy(asc(events.seq));
  for (const row of rows) {
    const turn = row.stream.slice("turn:".length) as TurnId;
    const view = steering.get(turn) ?? { controls: [], lastSteerPromptSeq: null };
    if (row.type === controlReceived.type && row.controlId) steering.set(turn, { ...view, controls: [...view.controls, { id: row.controlId, receivedSeq: row.seq }] });
    else if (row.source === "steer") steering.set(turn, { ...view, lastSteerPromptSeq: row.seq });
  }
  return steering;
}

/** One merge per attempt, whoever made it: the factory's merge effect and the human-merge observer share this key. */
export const mergeRecordedKey = (p: Pick<JobProgress, "job" | "attempt">) => `merge-recorded:${p.job.id}#${p.attempt.n}`;

/** merge.recorded keeps `by` to the event catalog's name length. */
const MERGED_BY_MAX = 100;

function jobFactEvent(p: JobProgress, fact: Exclude<JobFact, { kind: "job_settled" | "attempt_opened" }>): NewEvent {
  if (fact.kind === "human_merge") {
    const { number, mergedSha, mergedBy } = fact.observation;
    return { type: mergeRecorded, source: "workflows", payload: { attempt: p.attempt.n, number, sha: mergedSha, via: "human", by: mergedBy && (clipText(mergedBy, MERGED_BY_MAX) || null) }, idempotencyKey: mergeRecordedKey(p) };
  }
  return jobFact(p, fact);
}

function jobFact(p: JobProgress, fact: Exclude<JobFact, { kind: "job_settled" | "human_merge" | "attempt_opened" }>): NewEvent {
  const job = p.job.id;
  switch (fact.kind) {
    case "retry_refused":
      return {
        type: attemptRetryRefused,
        source: "workflows",
        payload: { from: p.attempt.n, request_id: fact.requestId, reason: fact.reason, detail: clip(fact.detail, TITLE_MAX) },
        idempotencyKey: `retry-refused:${job}#${p.attempt.n}:${fact.requestId}`,
      };
    case "sandbox_release_requested":
      return { type: sandboxReleaseRequested, source: "workflows", payload: { attempt: p.attempt.n, sandbox_id: fact.sandboxId, reason: fact.reason }, idempotencyKey: `sandbox-release-requested:${job}#${p.attempt.n}` };
    case "sandbox_released":
      return { type: sandboxReleased, source: "workflows", payload: { attempt: p.attempt.n, sandbox_id: fact.sandboxId }, idempotencyKey: `sandbox-released:${job}#${p.attempt.n}` };
    case "control_delivered":
      return { type: controlDelivered, source: "workflows", payload: { control_id: fact.control, turn_id: fact.turn }, idempotencyKey: `control-delivered:${job}:${fact.control}:${fact.turn}` };
    case "control_settled":
      return { type: controlSettled, source: "workflows", payload: { control_id: fact.control, result: fact.result }, idempotencyKey: `control-settled:${job}:${fact.control}` };
    case "merge_decided": {
      const { verdict } = fact;
      return {
        type: mergeDecided,
        source: "workflows",
        payload: { attempt: p.attempt.n, head_sha: fact.headSha, outcome: verdict.outcome, blockers: verdict.blockers.slice(0, 20).map((b) => clip(b, TITLE_MAX)), reasons: verdict.reasons.slice(0, 20).map((r) => clip(r, TITLE_MAX)), waiting_on: verdict.waitingOn, autonomy: p.policy.autonomy, fingerprint: fact.fingerprint },
        idempotencyKey: `merge-decided:${job}#${p.attempt.n}:${p.job.version}:${fact.fingerprint}`,
      };
    }
    case "watch_ended":
      return {
        type: watchEnded,
        source: "workflows",
        payload: { merge_id: fact.mergeId, state: fact.state, retry: fact.retry, compared_sha: fact.compared, detail: clip(fact.detail, TITLE_MAX), revert_number: fact.revertNumber },
        idempotencyKey: `watch-ended:${fact.mergeId}${fact.retry ? ":retry" : ""}`,
      };
    case "pr_observed": {
      const { at: _, ...observation } = fact.observation;
      return {
        type: prObserved,
        source: "workflows",
        payload: { attempt: p.attempt.n, fingerprint: fact.fingerprint, head_owned: fact.headOwned, observation },
        idempotencyKey: `pr-observed:${job}#${p.attempt.n}:${p.job.version}:${fact.fingerprint}`,
      };
    }
  }
}

/** The only writer of reactor facts. Fenced on the job stream head the reactor decided from: "conflict" means reload. */
export async function recordJobFact(db: Db, p: JobProgress, fact: JobFact): Promise<"recorded" | "already" | "conflict"> {
  const stream = jobStream(p.job.id);
  try {
    return await db.transaction(async (tx) => {
      if (fact.kind === "job_settled") {
        const { rows } = await tx.execute<{ now: Date | string }>(sql`select now() as now from jobs where id = ${p.job.id} for update`);
        if ((await streamHead(tx, stream)) !== p.job.version) return "conflict";
        const move = { stage: "failed", at: new Date(rows[0]!.now), eventId: settleMoveId(fact.cause, p.job.id, p.attempt.n), branch: p.job.branch } as const;
        if ((await moveStage(tx, p.job.id, move)).outcome === "skip") return "already";
      } else if (fact.kind === "attempt_opened") {
        const [row] = await tx.select({ stage: jobs.stage, attempt: jobs.attempt, retry: jobs.retry }).from(jobs).where(eq(jobs.id, p.job.id)).for("update");
        if ((await streamHead(tx, stream)) !== p.job.version) return "conflict";
        const { record } = fact;
        if (row?.stage !== "failed" || row.attempt !== record.of || row.retry?.requestId !== record.request_id) throw new Error(`${p.job.id} has no open retry ${record.request_id} of failed attempt ${record.of}`);
        return (await openAttempt(tx, p.job.id, AttemptNumber.parse(record.of + 1), record, "workflows")) === "already" ? "already" : "recorded";
      } else {
        const [row] = await insertEvents(tx, stream, [jobFactEvent(p, fact)], { expectedVersion: p.job.version });
        if (!row?.inserted) return "already";
        if (fact.kind === "human_merge") {
          const { mergedSha, number } = fact.observation;
          const move = { stage: "merged", at: row.createdAt, eventId: factoryEventId("merged", mergedSha ?? `${p.job.id}#${p.attempt.n}:pr${number}`), branch: p.job.branch } as const;
          await moveStage(tx, p.job.id, move);
        }
      }
      await wakeJob(tx, p.job.id);
      return "recorded";
    });
  } catch (error) {
    if ((error instanceof VersionConflict && error.stream === stream) || isDeadlock(error)) return "conflict";
    throw error;
  }
}
