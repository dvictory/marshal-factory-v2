import { type JobId, QuestionId, type Stage } from "@factory/core";
import { parseDuration } from "./args";
import type { Clock } from "./clock";
import { stepDeadline } from "./deadline";
import { check, jobBranches, latestOf, needsOf, type Snapshot, terminalMiss } from "./expect";
import type { Faults } from "./faults";
import type { RepoReader } from "./github";
import type { JobAlias, Failure, Scenario, Step } from "./model";
import { type CommandView, type JobView, OpsError, type Ops, type OpsInputs, type TakeoverView } from "./ops";
import { describe } from "./plan";
import { randomUUID } from "node:crypto";
import { type Dispatched, type PendingAnswer, parkDecision, remainingBudget, type RunState, stepsHash } from "./state";

export interface Ports {
  ops: Ops;
  repo: RepoReader;
  clock: Clock;
  log: (line: string) => void;
  faults?: Faults;
}

export interface RunOptions {
  repo: string;
  runDeadline: number;
  pollMs: number;
  stopAfter: number | null;
  waitMs: number | null;
  save: ((state: RunState) => Promise<void>) | null;
}

export interface Resume {
  next: number;
  bindings: Readonly<Record<JobAlias, JobId>>;
  dispatched?: Readonly<Record<JobAlias, Dispatched>>;
  pendingAnswer?: PendingAnswer | null;
}

export type Outcome = { kind: "passed" } | { kind: "failed"; failures: Failure[] } | { kind: "parked"; resumeAt: number };

type StepOf<D extends Step["do"]> = Extract<Step, { do: D }>;

const COMMAND_WAIT_MS = 10 * 60_000;
const RETRY_WAIT_MS = 10 * 60_000;
const READ_TRIES = 3;
const READ_BACKOFF_MS = 2_000;
const NO_SANDBOX_TO_AUDIT = "has no sandbox to audit";

export const inputs = {
  start: (s: StepOf<"start">, repo: string): OpsInputs["smokeTurn"][0] => ({
    prompt: s.prompt,
    repo,
    ...(s.harness ? { harness: s.harness } : {}),
    ...(s.model ? { model: s.model } : {}),
    ...(s.crashAt ? { crashAt: s.crashAt } : {}),
  }),
  control: (s: StepOf<"control">, job: JobId): OpsInputs["smokeControl"][0] => ({ job, action: s.action, ...(s.action === "message" ? { text: s.text } : {}) }),
  takeover: (s: StepOf<"takeover">, job: JobId): OpsInputs["smokeTakeover"][0] =>
    s.action === "take_over" ? { job, action: "take_over" } : { job, action: "hand_back", ...(s.note ? { note: s.note } : {}) },
  command: (s: StepOf<"command">, job: JobId): OpsInputs["smokeCommand"][0] => ({ job, action: "run", text: s.text, ...(s.crashAt ? { crashAt: s.crashAt } : {}) }),
  retry: (_: StepOf<"retry">, job: JobId): OpsInputs["smokeRetry"][0] => ({ job }),
  answer: (s: StepOf<"answer">, job: JobId, questionId: QuestionId, requestId: string) => ({ job, questionId, requestId, ...("option" in s ? { option: s.option } : {}), ...(s.text ? { text: s.text } : {}) }) satisfies OpsInputs["smokeAnswer"][0],
};

class StepFailed extends Error {}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export async function run(name: string, scenario: Scenario, ports: Ports, opts: RunOptions, from: Resume = { next: 0, bindings: {} }): Promise<Outcome> {
  const { ops, clock, log } = ports;
  const jobs = new Map<JobAlias, JobId>(Object.entries(from.bindings));
  const stages = new Map<JobAlias, Stage>();
  const takeovers = new Map<JobAlias, TakeoverView>();
  const commands = new Map<JobAlias, CommandView>();
  let pendingAnswer = from.pendingAnswer ?? null;
  const dispatched = new Map<JobAlias, Dispatched>(Object.entries(from.dispatched ?? {}));
  const seen = new Map<JobAlias, JobView>();
  const steps = scenario.steps.slice(0, opts.stopAfter ?? scenario.steps.length);

  const jobOf = (alias: JobAlias) => {
    const job = jobs.get(alias);
    if (!job) throw new StepFailed(`no job is bound to ${alias}; start it in an earlier step`);
    return job;
  };

  const faultsOrFail = () => {
    if (!ports.faults) throw new StepFailed("this step reaches the host directly, and only a live run builds that client");
    return ports.faults;
  };

  const refusedUnless = (result: { ok?: boolean | undefined }) => {
    if (result.ok === false) throw new StepFailed(`refused: ${JSON.stringify(result)}`);
  };

  async function read<T>(what: () => Promise<T>): Promise<T> {
    for (let tried = 1; ; tried++) {
      try {
        return await what();
      } catch (error) {
        if (error instanceof StepFailed) throw error;
        if (tried === READ_TRIES) throw new Error(`read failed ${READ_TRIES} times: ${message(error)}`);
        await clock.sleep(READ_BACKOFF_MS * 2 ** (tried - 1));
      }
    }
  }

  async function snapshot(step: StepOf<"expect">): Promise<Snapshot> {
    const reads = needsOf(step.that);
    const alias = step.job ?? null;
    const job = alias !== null ? await ops.run("jobState", { job: jobOf(alias) }) : null;
    if (alias !== null && job) {
      stages.set(alias, job.stage);
      seen.set(alias, job);
    }
    const repo = reads.repo ? await ports.repo.read({ heads: reads.repo.jobHeads && job ? jobBranches(job.job, job.attempt) : [], reverts: reads.repo.reverts, files: reads.repo.files }) : null;
    const first = alias !== null ? dispatched.get(alias) : undefined;
    const kill = reads.run && first ? { ...first, attempts: await faultsOrFail().runAttempts(first.runId) } : null;
    const sandboxId = reads.sandbox && job ? latestOf(job)?.sandboxId : null;
    const sandbox = sandboxId ? { id: sandboxId, status: await faultsOrFail().sandboxStatus(sandboxId) } : null;
    return { job, takeover: alias !== null ? (takeovers.get(alias) ?? null) : null, command: alias !== null ? (commands.get(alias) ?? null) : null, repo, kill, sandbox };
  }

  async function awaitExpect(step: StepOf<"expect">): Promise<void> {
    const withinMs = step.within ? parseDuration(step.within) : null;
    const pollMs = (step.poll ? parseDuration(step.poll) : null) ?? opts.pollMs;
    const began = clock.now();
    const deadline = stepDeadline(began, withinMs, opts.runDeadline);
    for (;;) {
      let misses: string[];
      try {
        const snap = await read(() => snapshot(step));
        misses = check(step.that, snap);
        const terminal = misses.length > 0 ? terminalMiss(step.that, snap) : null;
        if (terminal) throw new StepFailed(`${terminal}: ${misses.join("; ")}`);
      } catch (error) {
        if (error instanceof StepFailed) throw error;
        misses = [message(error)];
      }
      if (misses.length === 0) return;
      if (withinMs === null || clock.now() + pollMs > deadline) throw new StepFailed(`${misses.join("; ")}${step.within ? ` (waited ${Math.round((clock.now() - began) / 1000)}s of ${step.within})` : ""}`);
      await clock.sleep(pollMs);
    }
  }

  async function runCommand(step: StepOf<"command">): Promise<void> {
    const job = jobOf(step.job);
    const started = await ops.run("smokeCommand", inputs.command(step, job));
    refusedUnless(started);
    const deadline = stepDeadline(clock.now(), COMMAND_WAIT_MS, opts.runDeadline);
    let shown = started;
    let readError: string | null = null;
    while (shown.command.state !== "ended") {
      if (clock.now() + opts.pollMs > deadline) throw new StepFailed(`command ${started.id} is still ${shown.command.state}${readError ? ` (${readError})` : ""}`);
      await clock.sleep(opts.pollMs);
      try {
        shown = await read(() => ops.run("smokeCommand", { job, action: "show", id: started.id }));
        readError = null;
      } catch (error) {
        readError = message(error);
      }
    }
    commands.set(step.job, shown);
  }

  async function fault(step: StepOf<"fault">): Promise<void> {
    const faults = faultsOrFail();
    const now = await ops.run("jobState", { job: jobOf(step.job) });
    stages.set(step.job, now.stage);
    if (step.fault.kind === "restartWeb") {
      if (step.while) {
        const trigger: StepOf<"expect"> = { do: "expect", job: step.job, that: step.while };
        const gone = check(step.while, await read(() => snapshot(trigger)));
        if (gone.length > 0) throw new StepFailed(`inconclusive: the trigger no longer holds before the restart: ${gone.join("; ")}`);
      }
      await faults.restartWeb();
      log("      restarted factory-web");
      return;
    }
    const aimed = latestOf(seen.get(step.job) ?? now);
    const field = step.fault.kind === "cancelRun" ? "runId" : "sandboxId";
    const id = aimed?.[field];
    if (!aimed || !id) throw new StepFailed(`the latest turn ${aimed ? `${aimed.n} (${aimed.state})` : "is missing and"} has no ${field} to aim at`);
    const still = now.turns.find((t) => t.id === aimed.id);
    if (still?.state !== "running") throw new StepFailed(`inconclusive: turn ${aimed.n} is ${still?.state ?? "gone"} before the fault, so the fault would hit nothing`);
    if (step.fault.kind === "terminateSandbox") {
      await faults.terminateSandbox(id);
      log(`      terminated sandbox ${id} of turn ${aimed.n}`);
      return;
    }
    await faults.cancelRun(id);
    const status = await read(() => faults.runStatus(id));
    if (status !== "canceled") throw new StepFailed(`inconclusive: run ${id} is ${status} after the cancel, so the turn finished before the cancel landed`);
    log(`      cancelled run ${id} of turn ${aimed.n}`);
  }

  async function retry(step: StepOf<"retry">): Promise<void> {
    const job = jobOf(step.job);
    const before = await read(() => ops.run("jobState", { job }));
    refusedUnless(await ops.run("smokeRetry", inputs.retry(step, job)));
    const deadline = stepDeadline(clock.now(), RETRY_WAIT_MS, opts.runDeadline);
    for (;;) {
      const now = await read(() => ops.run("jobState", { job }));
      stages.set(step.job, now.stage);
      if (now.attempt > before.attempt) return;
      if (clock.now() + opts.pollMs > deadline) throw new StepFailed(`the retry opened no new attempt: still attempt ${now.attempt} at stage ${now.stage}`);
      await clock.sleep(opts.pollMs);
    }
  }

  async function audit(step: StepOf<"audit">): Promise<void> {
    const job = jobOf(step.job);
    const state = await ops.run("jobState", { job });
    stages.set(step.job, state.stage);
    const ended = state.turns.filter((t) => t.attempt === state.attempt && t.outcome !== null);
    if (ended.length === 0) throw new StepFailed(`attempt ${state.attempt} has no ended turn to audit`);
    const failures: string[] = [];
    for (const turn of ended) {
      try {
        const result = await ops.run("auditTurn", turn.id);
        failures.push(...result.failures.map((f) => `turn ${turn.n}: ${f}`));
        log(`      turn ${turn.n} (generation ${turn.generation ?? 1}): ${result.pass ? "audit passed" : "audit FAILED"}`);
      } catch (error) {
        if (!(error instanceof OpsError && error.detail.includes(NO_SANDBOX_TO_AUDIT))) throw error;
        const now = await ops.run("jobState", { job });
        if (now.stage !== "merged") throw error;
        log(`      AUDIT SKIPPED for turn ${turn.n}: the job merged and released its sandbox before the audit ran`);
      }
    }
    if (failures.length > 0) throw new StepFailed(`audit failed: ${failures.join("; ")}`);
  }

  async function execute(step: Step, at: number): Promise<void> {
    switch (step.do) {
      case "start": {
        const started = await ops.run("smokeTurn", inputs.start(step, opts.repo));
        jobs.set(step.as, started.job);
        log(`      ${step.as} is ${started.job}`);
        if (started.turn && started.runId) dispatched.set(step.as, { turn: started.turn, runId: started.runId });
        else if (step.crashAt) throw new StepFailed(`smokeTurn queued the job because no slot was free, so crashAt ${step.crashAt} never reaches a runTurn run. Free a slot as docs/acceptance.md "Before a crash run" describes, then run the cell again`);
        return;
      }
      case "expect":
        return awaitExpect(step);
      case "control":
        return refusedUnless(await ops.run("smokeControl", inputs.control(step, jobOf(step.job))));
      case "takeover": {
        const result = await ops.run("smokeTakeover", inputs.takeover(step, jobOf(step.job)));
        refusedUnless(result);
        takeovers.set(step.job, result);
        return;
      }
      case "command":
        return runCommand(step);
      case "fault":
        return fault(step);
      case "audit":
        return audit(step);
      case "retry":
        return retry(step);
      case "answer":
        return answer(step, at);
    }
  }

  async function answer(step: StepOf<"answer">, at: number): Promise<void> {
    const job = jobOf(step.job);
    if (pendingAnswer?.step !== at) {
      const state = await ops.run("jobState", { job });
      stages.set(step.job, state.stage);
      if (!state.question) throw new StepFailed(`no question is open to answer (stage ${state.stage})`);
      pendingAnswer = { step: at, questionId: state.question.id, requestId: randomUUID() };
      await save(at, null);
    }
    const sent = inputs.answer(step, job, QuestionId.parse(pendingAnswer.questionId), pendingAnswer.requestId);
    const result = await ops.run("smokeAnswer", sent);
    const ours = result.refusal === "already_answered" && result.answer?.questionId === sent.questionId && result.answer.option === (sent.option ?? null) && result.answer.text === (sent.text ?? "");
    if (!ours) refusedUnless(result);
    pendingAnswer = null;
  }

  const hash = stepsHash(scenario.steps);
  const save = (next: number, resumeAt: number | null) => opts.save?.({ v: 1, scenario: name, stepsHash: hash, next, bindings: Object.fromEntries(jobs), resumeAt, dispatched: Object.fromEntries(dispatched), pendingAnswer });

  async function park(step: StepOf<"park">, next: number): Promise<number | null> {
    const resumeAt = clock.now() + (opts.waitMs ?? parseDuration(step.for) ?? 0);
    const decision = parkDecision(clock.now(), resumeAt, opts.runDeadline, remainingBudget(steps, next));
    if (decision.kind === "park" && !opts.save) throw new StepFailed(`the park ends at ${new Date(resumeAt).toISOString()}, too late for the remaining steps before the run deadline; pass --state to park across runs`);
    await save(next, resumeAt);
    if (decision.kind === "park") return resumeAt;
    log(`      sleeping until ${new Date(resumeAt).toISOString()}`);
    await clock.sleep(decision.ms);
    return null;
  }

  for (let i = from.next; i < steps.length; i++) {
    const step = steps[i] as Step;
    const began = clock.now();
    log(`[${name} ${i + 1}/${scenario.steps.length}] ${describe(step)}`);
    try {
      if (step.do === "park") {
        const resumeAt = await park(step, i + 1);
        if (resumeAt !== null) {
          log(`      parked until ${new Date(resumeAt).toISOString()}`);
          return { kind: "parked", resumeAt };
        }
      } else await execute(step, i);
      if (step.do !== "expect") await save(i + 1, null);
      log(`      ok (${Math.round((clock.now() - began) / 1000)}s)`);
    } catch (error) {
      const alias = step.do === "start" ? step.as : step.do === "park" ? null : (step.job ?? null);
      const failure: Failure = { step: i + 1, job: alias, stage: alias !== null ? (stages.get(alias) ?? null) : null, message: message(error) };
      log(`      FAIL step ${failure.step}${alias ? ` job ${alias}${jobs.get(alias) ? ` (${jobs.get(alias)})` : ""}` : ""}${failure.stage ? ` at stage ${failure.stage}` : ""}: ${failure.message}`);
      return { kind: "failed", failures: [failure] };
    }
  }
  return { kind: "passed" };
}
