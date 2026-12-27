import { JobId, Stage, TurnKind, TurnOutcome } from "@factory/core";
import { type Db, enqueueTask, loadTaskRun, type TaskRunRow } from "@factory/db";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import type { AnswerInput, ControlOpsInput, JobStateInput } from "../../src/ops/question";
import type { SmokeInput } from "../../src/ops/smoke";
import type { SmokeCommandInput } from "../../src/ops/smoke-command";
import type { SmokeRetryInput } from "../../src/ops/smoke-retry";
import type { SmokeTakeoverInput } from "../../src/ops/smoke-takeover";

export type OpsInputs = {
  smokeTurn: [z.input<typeof SmokeInput>];
  jobState: [z.input<typeof JobStateInput>];
  smokeAnswer: [z.input<typeof AnswerInput>];
  smokeControl: [z.input<typeof ControlOpsInput>];
  smokeTakeover: [z.input<typeof SmokeTakeoverInput>];
  smokeCommand: [z.input<typeof SmokeCommandInput>];
  smokeRetry: [z.input<typeof SmokeRetryInput>];
  auditTurn: [turn: string, opts?: { terminate?: boolean }];
};

const Intent = { ok: z.boolean() };

const Turn = z.looseObject({
  id: z.string(),
  attempt: z.number().int(),
  n: z.number().int(),
  kind: TurnKind,
  state: z.string(),
  outcome: TurnOutcome.nullable(),
  sessionId: z.string().nullable(),
  resumed: z.boolean().nullable(),
  runId: z.string().nullable(),
  sandboxId: z.string().nullable(),
  generation: z.number().int().nullable(),
});

const Control = z.looseObject({ id: z.string(), kind: z.string(), steerApplied: z.boolean().nullable() });

const CommandState = z.looseObject({
  state: z.enum(["requested", "running", "ended", "unknown"]),
  ended: z.looseObject({ outcome: z.string(), exit_code: z.number().int().nullable() }).nullable(),
});

export const OPS = {
  smokeTurn: z.looseObject({ job: JobId, attempt: z.number().int(), turn: z.string().nullable(), runId: z.string().nullable() }),
  jobState: z.looseObject({
    job: JobId,
    stage: Stage,
    attempt: z.number().int(),
    question: z.looseObject({ id: z.string() }).nullable(),
    pr: z.looseObject({ number: z.number().int().nullable(), state: z.string(), head: z.string().nullable() }),
    turns: z.array(Turn),
    controls: z.array(Control),
  }),
  smokeAnswer: z.looseObject({ job: JobId, ...Intent, refusal: z.string().optional(), answer: z.looseObject({ questionId: z.string(), option: z.number().int().nullable(), text: z.string() }).optional() }),
  smokeControl: z.looseObject({ job: JobId, ...Intent }),
  smokeTakeover: z.looseObject({ job: JobId, ...Intent, driver: z.unknown().nullable() }),
  smokeCommand: z.looseObject({ job: JobId, id: z.string(), ok: z.boolean().optional(), command: CommandState }),
  smokeRetry: z.looseObject({ job: JobId, ...Intent }),
  auditTurn: z.looseObject({ pass: z.boolean(), failures: z.array(z.string()) }),
} satisfies { [T in keyof OpsInputs]: z.ZodType };

export type OpsTask = keyof OpsInputs;
export type OpsOutput<T extends OpsTask> = z.output<(typeof OPS)[T]>;
export type JobView = OpsOutput<"jobState">;
export type CommandView = OpsOutput<"smokeCommand">;
export type TakeoverView = OpsOutput<"smokeTakeover">;
export type TurnView = JobView["turns"][number];

export type RunTask = (task: string, args: unknown[]) => Promise<Pick<TaskRunRow, "state" | "result" | "error">>;

export interface Ops {
  run<T extends OpsTask>(task: T, ...args: OpsInputs[T]): Promise<OpsOutput<T>>;
}

export class OpsError extends Error {
  constructor(
    readonly task: OpsTask,
    readonly status: string,
    readonly detail: string,
  ) {
    super(`${task} ${status}: ${detail}`);
    this.name = "OpsError";
  }
}

export function opsClient(runTask: RunTask): Ops {
  return {
    async run(task, ...args) {
      const run = await runTask(task, args);
      if (run.state !== "succeeded") throw new OpsError(task, run.state, run.error ?? "no error reported");
      const parsed = OPS[task].safeParse(run.result);
      if (!parsed.success) throw new OpsError(task, "malformed", z.prettifyError(parsed.error));
      return parsed.data as OpsOutput<typeof task>;
    },
  };
}

const POLL_MS = 500;

/** Queues the task and waits for the worker to end its run. */
export const queuedRunTask = (db: Db, pollMs = POLL_MS): RunTask => async (task, args) => {
  const { runId } = await enqueueTask(db, task, args, null);
  for (;;) {
    const run = await loadTaskRun(db, runId);
    if (!run) throw new Error(`run ${runId} of ${task} is gone`);
    if (run.state !== "pending" && run.state !== "running") return run;
    await sleep(pollMs);
  }
};
