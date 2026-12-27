import { AS_FACTORY, COMMAND_STOP_DEADLINE_MS, UNSTOPPED_COMMAND_STEP, causeKey, checksKey, commandRunKey, type ControlState, JOB_LIMITS, type JobProgress, type JobStep, type MainObservation, mainObservationOf, type RunMemory, STOP_CAUSE, stoppedTurnOutcome } from "@factory/core";
import type { PrReader } from "@factory/github";
import { dispatchFirstPr, failEffect, finishEffect, recordGaveUp, dispatchTurn, endLostTurn, endPendingTurn, type JobFact, kickWaitingJobs, loadJobProgress, PayloadTooLarge, recordChecksFact, recordCommandFact, recordIntent, recordJobFact, requestTurn, revivePr, reviveTurn } from "@factory/db";
import { ZodError } from "zod";
import type { ControlMessage } from "@factory/driver/host";
import { classify } from "../failure";
import type { JobDeps } from "./deps";
import { performEffect } from "./effects";
import { collectEvidence, observePr, rereadPull } from "./observe";
import { readFailureOf } from "./read-failure";

/** A PR-closed stop ends the turn the way an interrupt does, so it goes up as a cancel (its id is an interrupt id). */
export function controlFile(control: ControlState): ControlMessage {
  switch (control.kind) {
    case "steer":
      return { type: "steer", control_id: control.id, message: control.text ?? "" };
    case "interrupt":
      return { type: "cancel", control_id: control.id };
    case "stop":
      return STOP_CAUSE[control.reason] === "stop" ? { type: "stop", control_id: control.id, reason: "job_stopped" } : { type: "cancel", control_id: control.id };
  }
}

type ActiveStep = Exclude<JobStep, { kind: "wait" }>;

export async function performJobStep(deps: JobDeps, p: JobProgress, step: ActiveStep, reads: RunMemory): Promise<RunMemory> {
  switch (step.kind) {
    case "request_turn": {
      const request = { kind: step.kindOf, cause: step.cause, prompt: step.prompt, model: null, resume: "previous", move: step.move } as const;
      const result = await deps.db.transaction((tx) => requestTurn(tx, p, request, deps.maxRunning));
      deps.log("reactor requested a turn", { job: p.job.id, cause: causeKey(step.cause), result: result.kind, ...(result.kind === "requested" ? { turn: result.turn, resume: result.resume !== null } : {}) });
      return reads;
    }
    case "dispatch_turn": {
      const { runId } = await dispatchTurn(deps.db, deps.tasks, step.turn);
      deps.log("reactor dispatched a turn", { job: p.job.id, turn: step.turn, runId });
      await deps.crash("after-dispatch");
      return reads;
    }
    case "check_run": {
      const status = await deps.tasks.status(step.runId);
      deps.log("reactor read a silent turn's run", { job: p.job.id, runId: step.runId, status });
      return { ...reads, runs: new Map([...reads.runs, [step.runId, status]]) };
    }
    case "revive_turn": {
      const revived = await reviveTurn(deps.db, deps.tasks, step.turn);
      deps.log("reactor revived a turn", { job: p.job.id, turn: step.turn, revived });
      return revived === "alive" ? { ...reads, runs: new Map([...reads.runs, [step.runId, "unknown"]]) } : reads;
    }
    case "end_lost_turn":
      await endLostTurn(deps.db, step.turn, { settleMs: deps.llmSettleMs });
      deps.log("reactor failed a turn whose last generation was lost", { job: p.job.id, turn: step.turn });
      await kickWaitingJobs(deps.db, deps.tasks, deps.maxRunning, step.turn);
      return reads;
    case "dispatch_pr": {
      const dispatched = await dispatchFirstPr(deps.db, deps.tasks, step.turn);
      deps.log("reactor checked a done turn's PR dispatch", { job: p.job.id, turn: step.turn, dispatched });
      return { ...reads, checkedPrDispatch: new Set([...reads.checkedPrDispatch, step.turn]) };
    }
    case "revive_pr": {
      const revived = await revivePr(deps.db, deps.tasks, step.turn);
      deps.log("reactor retried the PR", { job: p.job.id, turn: step.turn, request: step.requestId, revived });
      if (typeof revived === "object" && "dispatched" in revived) await deps.crash("after-revive-pr");
      return { ...reads, triedRetries: new Set([...reads.triedRetries, step.requestId]) };
    }
    case "release": {
      await deps.sandboxes.terminate(step.sandboxId);
      const recorded = await recordSandboxFact(deps, p, { kind: "sandbox_released", sandboxId: step.sandboxId });
      deps.log("reactor released the sandbox", { job: p.job.id, sandboxId: step.sandboxId, recorded });
      if (recorded === "recorded") await deps.crash("after-release");
      return reads;
    }
    case "cancel_run": {
      // The stop file must not wait on the queue: a run that survives a failed cancel ends on its own once the driver stops.
      const cancelled = await deps.tasks.cancel(step.runId).catch((error: unknown) => `failed: ${classify(error).detail}`);
      deps.log("reactor cancelled a stopped turn's run", { job: p.job.id, turn: step.turn, runId: step.runId, cancelled });
      await deps.crash("after-cancel-run");
      return { ...reads, cancelledRuns: new Set([...reads.cancelledRuns, step.runId]) };
    }
    case "deliver_control": {
      try {
        await deps.deliverControl(step.sandboxId, step.turn, controlFile(step.control));
      } catch (error) {
        // runTurn's run is cancelled under a stop, so nothing else would see the sandbox is gone and end the turn.
        if (step.control.kind !== "stop" || classify(error).kind !== "gone") throw error;
        await endLostTurn(deps.db, step.turn, { settleMs: deps.llmSettleMs, otherwise: stoppedTurnOutcome(step.control.reason) });
        deps.log("reactor ended a stopped turn whose sandbox is gone", { job: p.job.id, turn: step.turn, sandboxId: step.sandboxId });
        await kickWaitingJobs(deps.db, deps.tasks, deps.maxRunning, step.turn);
        return reads;
      }
      await deps.crash("after-control-upload");
      const recorded = await recordJobFact(deps.db, p, { kind: "control_delivered", control: step.control.id, turn: step.turn });
      deps.log("reactor delivered a control", { job: p.job.id, control: step.control.id, turn: step.turn, recorded });
      return reads;
    }
    case "follow_turn": {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const abandoned = new Promise<false>((resolve) => (timer = setTimeout(() => resolve(false), Math.max(0, step.until.getTime() - deps.clock().getTime()))));
      const ended = await Promise.race([deps.followTurn(step.turn).then(() => true), abandoned]).finally(() => clearTimeout(timer));
      deps.log(ended ? "reactor followed a stopped turn to its end" : "a stopped turn's driver did not finish before the abandon time", { job: p.job.id, turn: step.turn });
      return { ...reads, followedTurns: new Set([...reads.followedTurns, step.turn]) };
    }
    case "end_pending_turn": {
      const ended = await endPendingTurn(deps.db, step.turn, step.outcome);
      deps.log("reactor ended a pending turn", { job: p.job.id, turn: step.turn, outcome: step.outcome, ended });
      if (ended === "ended") await kickWaitingJobs(deps.db, deps.tasks, deps.maxRunning, step.turn);
      return reads;
    }
    case "abandon_turn": {
      // An undelivered stop's driver may still run, so the sandbox must go, kept window or not. The request is recorded before
      // the turn ends, and decideRelease terminates on every run until sandbox.released lands: one failed terminate is retried.
      if (step.release) await recordSandboxFact(deps, p, { kind: "sandbox_release_requested", sandboxId: step.release, reason: "stop_undelivered" });
      // The turn ends before the sandbox goes, so a runTurn follow still winding down sees an ended turn, not sandbox_gone.
      await endLostTurn(deps.db, step.turn, { settleMs: deps.llmSettleMs, otherwise: step.outcome });
      deps.log("reactor gave up on a stopped turn's driver and ended the turn", { job: p.job.id, turn: step.turn, outcome: step.outcome, release: step.release });
      await kickWaitingJobs(deps.db, deps.tasks, deps.maxRunning, step.turn);
      return reads;
    }
    case "dispatch_command": {
      const command = { job: p.job.id, attempt: p.attempt.n, id: step.command };
      const { runId } = await deps.tasks.start("runCommand", [command], commandRunKey(step.command));
      const recorded = await recordCommandFact(deps.db, command, { kind: "started", runId }, p.attempt.version);
      deps.log("reactor dispatched a command", { job: p.job.id, command: step.command, runId, recorded });
      return reads;
    }
    case "end_lost_command": {
      if (step.sandboxId && step.deadline === "terminate") await recordSandboxFact(deps, p, { kind: "sandbox_release_requested", sandboxId: step.sandboxId, reason: "command_unstopped" });
      else if (step.deadline === "leave") {
        const error = `stop-command kept failing for ${COMMAND_STOP_DEADLINE_MS / 60_000} minutes after the command started, so whatever it started may still run.`;
        const surfaced = await recordGaveUp(deps.db, p, { id: step.command, step: UNSTOPPED_COMMAND_STEP }, 1, error, deps.clock());
        deps.log("reactor gave up stopping a lost command and left the sandbox running", { job: p.job.id, command: step.command, surfaced });
      } else
        try {
          if (step.sandboxId) await deps.stopCommand(step.sandboxId, step.command);
        } catch (error) {
          if (classify(error).kind !== "gone") throw error;
        }
      const recorded = await recordCommandFact(deps.db, { job: p.job.id, attempt: p.attempt.n, id: step.command }, { kind: "ended", outcome: "lost", exitCode: null, bytes: 0, truncated: false }, p.attempt.version);
      deps.log("reactor ended a command whose run is over without its end", { job: p.job.id, command: step.command, recorded });
      return reads;
    }
    case "start_checks": {
      const ref = { job: p.job.id, attempt: p.attempt.n, sha: step.sha };
      const { runId } = await deps.tasks.start("runChecks", [ref], checksKey(ref.job, ref.attempt, ref.sha));
      const recorded = await recordChecksFact(deps.db, ref, { kind: "started", runId });
      deps.log("reactor started the recipe's checks", { job: p.job.id, sha: step.sha, runId, recorded });
      return reads;
    }
    case "observe_pr":
      return observe(deps, p, step, reads);
    case "find_pr":
      return findPr(deps, p, step, reads);
    case "observe_main":
      return observeMain(deps, p, step, reads);
    case "collect_evidence":
      return evidence(deps, p, step, reads);
    case "perform_effect":
      return performEffect(deps, p, step, reads);
    case "cancel_effect": {
      const finished = await finishEffect(deps.db, p, step.effect, step.attempt, { kind: "refused", reasons: [step.reason] });
      deps.log("reactor cancelled an effect", { job: p.job.id, effect: step.effect.id, attempt: step.attempt, finished });
      return reads;
    }
    case "give_up_effect": {
      const failed = await failEffect(deps.db, p, step.effect, step.attempt, step.error, null);
      const surfaced = await recordGaveUp(deps.db, p, { id: step.effect.id, step: step.effect.op }, step.attempt, step.error, deps.clock());
      deps.log("reactor gave up on an effect whose run was lost", { job: p.job.id, effect: step.effect.id, attempt: step.attempt, failed, surfaced });
      return reads;
    }
    case "request_stop": {
      const result = await recordIntent(deps.db, AS_FACTORY, p.job.id, { kind: "stop", requestId: null, reason: step.reason });
      deps.log("reactor stopped a job whose PR was closed on GitHub", { job: p.job.id, result });
      return reads;
    }
    case "record": {
      if (step.fact.kind === "checks_lost") {
        const { sha, status } = step.fact;
        const error = `The check run ended (${status}) without recording a result.`;
        const recorded = await recordChecksFact(deps.db, { job: p.job.id, attempt: p.attempt.n, sha }, { kind: "finished", evidence: { clean: true, checks: [], error } });
        deps.log("reactor recorded a lost check run", { job: p.job.id, sha, status, recorded });
        return reads;
      }
      if (step.fact.kind === "command_ended") {
        const fact = step.fact;
        const recorded = await recordCommandFact(deps.db, { job: p.job.id, attempt: p.attempt.n, id: fact.command }, { kind: "ended", outcome: fact.outcome, exitCode: null, bytes: 0, truncated: false }, p.attempt.version);
        deps.log("reactor recorded a fact", { job: p.job.id, fact, recorded });
        return reads;
      }
      if (step.fact.kind === "pr_observed") {
        // GitHub's text is the one input no type fully bounds: an observation the store refuses is an unreadable PR.
        const fact = step.fact;
        const stored = await recordJobFact(deps.db, p, fact).catch((error: unknown) => {
          if (!(error instanceof ZodError || error instanceof PayloadTooLarge)) throw error;
          deps.log("reactor could not store the PR observation", { job: p.job.id, fact: factLog(fact), error: error.message });
          return null;
        });
        if (stored === null) return { ...reads, prUnreadable: { reason: "the observation could not be stored", retryMs: JOB_LIMITS.quietPrPollMs } };
        deps.log("reactor recorded a fact", { job: p.job.id, fact: factLog(fact), recorded: stored });
        return reads;
      }
      const recorded = await recordJobFact(deps.db, p, step.fact);
      deps.log("reactor recorded a fact", { job: p.job.id, fact: factLog(step.fact), recorded });
      const settles = step.fact.kind === "job_settled" || step.fact.kind === "human_merge";
      if (recorded === "recorded" && settles) await kickWaitingJobs(deps.db, deps.tasks, deps.maxRunning, p.job.id);
      return reads;
    }
  }
}

/** Terminates a sandbox the reactor gives up on and records it released, so no later step uses or releases it again. */
const SANDBOX_FACT_TRIES = 5;

type SandboxFact = Extract<JobFact, { kind: "sandbox_released" | "sandbox_release_requested" }>;

/**
 * A sandbox fact is never lost to a fence: one that another job-stream write fenced out is written again on a fresh load,
 * until it lands or the load shows it on record already. A release request must hold before the turn ends, and a
 * termination must never go unrecorded.
 */
async function recordSandboxFact(deps: JobDeps, p: JobProgress, fact: SandboxFact): Promise<"recorded" | "already"> {
  const onRecord = (at: JobProgress) => (fact.kind === "sandbox_released" ? at.attempt.released : at.attempt.releaseRequested);
  let at = p;
  for (let tries = 1; ; tries++) {
    const recorded = await recordJobFact(deps.db, at, fact);
    if (recorded !== "conflict") return recorded;
    at = await loadJobProgress(deps.db, p.job.id, deps.maxRunning, { keptSandboxMs: deps.keptSandboxMs });
    if (onRecord(at)) return "already";
    if (tries >= SANDBOX_FACT_TRIES) throw new Error(`${fact.kind} for ${fact.sandboxId} lost the job stream ${tries} times in a row`);
  }
}

function factLog(fact: Extract<JobStep, { kind: "record" }>["fact"]) {
  if (fact.kind !== "pr_observed" && fact.kind !== "human_merge") return fact;
  const { number, state, headSha, mergeable, checks } = fact.observation;
  return { kind: fact.kind, number, state, headSha, mergeable, checks, ...(fact.kind === "pr_observed" ? { fingerprint: fact.fingerprint, headOwned: fact.headOwned } : {}) };
}

async function observe(deps: JobDeps, p: JobProgress, step: Extract<JobStep, { kind: "observe_pr" }>, reads: RunMemory): Promise<RunMemory> {
  const reader = await deps.prReader();
  if (!reader) return { ...reads, prUnreadable: { reason: "no GitHub App is set up", retryMs: JOB_LIMITS.quietPrPollMs } };
  try {
    const reread = step.only !== null && reads.pr !== null;
    const pr = reread && reads.pr ? await rereadPull(reader, p.job.repo, reads.pr, deps.clock) : await observePr(reader, p.job.repo, step.number, { seenAt: p.pr?.headSeenAt, required: p.pr?.required, now: deps.clock });
    const githubGets = reader.reads().gets;
    deps.log("reactor observed the PR", { job: p.job.id, number: step.number, only: step.only, githubGets, ...(pr ? { state: pr.state, headSha: pr.headSha, mergeable: pr.mergeable, checks: pr.checks } : { headMoved: true }) });
    return { ...reads, pr, githubGets, unknownRereads: reads.unknownRereads + (step.only ? 1 : 0), prReadAt: reread ? reads.prReadAt : (pr?.at ?? null) };
  } catch (error) {
    return unreadableOrRethrow(deps, p, reader, reads, error, { number: step.number });
  }
}

async function findPr(deps: JobDeps, p: JobProgress, step: Extract<JobStep, { kind: "find_pr" }>, reads: RunMemory): Promise<RunMemory> {
  const reader = await deps.prReader();
  if (!reader) return { ...reads, prUnreadable: { reason: "no GitHub App is set up", retryMs: JOB_LIMITS.quietPrPollMs } };
  try {
    const found = await reader.openPullOf(p.job.repo, step.branch);
    deps.log("reactor asked the branch for an open PR", { job: p.job.id, branch: step.branch, found: found && { number: found.number, headSha: found.headSha } });
    return { ...reads, branchPr: { found }, githubGets: reader.reads().gets };
  } catch (error) {
    return unreadableOrRethrow(deps, p, reader, reads, error, { branch: step.branch });
  }
}

function unreadableOrRethrow(deps: JobDeps, p: JobProgress, reader: PrReader, reads: RunMemory, error: unknown, fields: Record<string, unknown>): RunMemory {
  const failure = readFailureOf(error);
  if (!failure) throw error;
  const prUnreadable = { reason: error instanceof Error ? error.message : String(error), retryMs: failure === "outage" ? JOB_LIMITS.busyPrPollMs : JOB_LIMITS.quietPrPollMs };
  deps.log("reactor cannot read the PR", { job: p.job.id, ...fields, failure, ...prUnreadable });
  return { ...reads, prUnreadable, githubGets: reader.reads().gets };
}

const checksAt = async (reader: PrReader, p: JobProgress, sha: string, now: Date): Promise<MainObservation> => mainObservationOf(sha, await reader.checks(p.job.repo, sha), p.merge?.at ?? now, now);

async function observeMain(deps: JobDeps, p: JobProgress, step: Extract<JobStep, { kind: "observe_main" }>, reads: RunMemory): Promise<RunMemory> {
  const reader = await deps.prReader();
  if (!reader) return { ...reads, main: { mergeId: step.mergeId, failed: "no GitHub App is set up", at: deps.clock() } };
  try {
    const main = await checksAt(reader, p, step.sha, deps.clock());
    let compared: MainObservation | null = null;
    if (main.checks.kind === "read" && main.checks.value.kind === "failure") {
      const sha = step.compare.kind === "sha" ? step.compare.sha : ((await reader.commit(p.job.repo, step.sha)).parents[0] ?? null);
      compared = sha ? await checksAt(reader, p, sha, deps.clock()) : null;
    }
    const githubGets = reader.reads().gets;
    deps.log("reactor observed main", { job: p.job.id, merge: step.mergeId, sha: step.sha, checks: main.checks, compared: compared && { sha: compared.sha, checks: compared.checks }, githubGets });
    return { ...reads, githubGets, main: { mergeId: step.mergeId, main, compared } };
  } catch (error) {
    const failure = readFailureOf(error);
    if (!failure) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    deps.log("reactor cannot read main", { job: p.job.id, merge: step.mergeId, failure, reason });
    return { ...reads, githubGets: reader.reads().gets, main: { mergeId: step.mergeId, failed: reason, at: deps.clock() } };
  }
}

async function evidence(deps: JobDeps, p: JobProgress, step: Extract<JobStep, { kind: "collect_evidence" }>, reads: RunMemory): Promise<RunMemory> {
  const { need } = step;
  const reader = await deps.prReader();
  if (!reader) return { ...reads, evidence: { key: need.key, failed: "refused", reason: "no GitHub App is set up." } };
  const before = reader.reads().gets;
  const started = deps.clock().getTime();
  try {
    const read = await collectEvidence(reader, p.job.repo, need);
    const githubGets = reader.reads().gets;
    const checks = read.kind === "ci" ? read.ci.checks.map((c) => ({ name: c.name, job: c.actionsJob, chars: c.excerpt.length, note: c.note })) : undefined;
    deps.log("reactor collected loop evidence", { job: p.job.id, key: need.key, gets: githubGets - before, githubGets, ms: deps.clock().getTime() - started, checks });
    return { ...reads, githubGets, evidence: { key: need.key, read } };
  } catch (error) {
    const failure = readFailureOf(error);
    if (!failure) throw error;
    const reason = `${error instanceof Error ? error.message : String(error)}.`;
    deps.log("reactor cannot read loop evidence", { job: p.job.id, key: need.key, failure, reason });
    return { ...reads, githubGets: reader.reads().gets, evidence: { key: need.key, failed: failure, reason } };
  }
}
