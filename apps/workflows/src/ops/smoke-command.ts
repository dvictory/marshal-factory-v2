import { AttemptNumber, COMMAND_LIMITS, CommandId, commandRunKey, JobId, type TaskStarter } from "@factory/core";
import { attemptStream, commandIdOf, commandStream, type Db, loadBoardRow, readStream, submitIntent } from "@factory/db";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { parseCommandKill } from "../command/crash";
import type { RunCommandInput } from "../command/run-command";
import { opsPrincipal } from "./question";

const crashAt = z.string().refine((spec) => {
  parseCommandKill(spec);
  return true;
}, "a runCommand crash point: before-exec, after-exit or after-output-commit@seq<N>");

export const SmokeCommandInput = z.discriminatedUnion("action", [
  z.strictObject({ job: JobId, action: z.literal("run"), text: z.string().min(1).max(COMMAND_LIMITS.textMax), crashAt: crashAt.optional(), requestId: z.uuid().default(() => randomUUID()) }),
  z.strictObject({ job: JobId, action: z.literal("show"), id: CommandId, attempt: AttemptNumber.optional() }),
]);

/** Submits run_command as the bound owner, through the page's path, or shows a command's state and stored output. */
export async function smokeCommand(db: Db, tasks: TaskStarter, input: z.output<typeof SmokeCommandInput>) {
  if (input.action === "show") return { job: input.job, id: input.id, command: await commandState(db, input.job, input.attempt ?? (await currentAttempt(db, input.job)), input.id) };
  const me = await opsPrincipal(db);
  const attempt = await currentAttempt(db, input.job);
  const id = commandIdOf(input.job, attempt, input.requestId);
  const starter = input.crashAt ? startsFirst(tasks, { job: input.job, attempt, id }, input.crashAt) : tasks;
  const result = await submitIntent(db, async () => starter, me, input.job, { kind: "run_command", text: input.text, requestId: input.requestId });
  return { job: input.job, id, requestId: input.requestId, ...result, command: await commandState(db, input.job, attempt, id) };
}

/**
 * The reactor starts runCommand with no ops, so the crash point rides on a run started under the same key just before the
 * intent's kick: the queue returns that run to the reactor's dispatch.
 */
function startsFirst(tasks: TaskStarter, command: RunCommandInput, spec: string): TaskStarter {
  let first: Promise<unknown> | undefined;
  return {
    ...tasks,
    async start(task, args, key) {
      first ??= tasks.start("runCommand", [command, { crashAt: spec }], commandRunKey(command.id));
      await first;
      return tasks.start(task, args, key);
    },
  };
}

async function currentAttempt(db: Db, job: JobId): Promise<AttemptNumber> {
  const row = await loadBoardRow(db, job);
  if (!row) throw new Error(`no job ${job}`);
  return AttemptNumber.parse(row.attempt);
}

async function commandState(db: Db, job: JobId, attempt: AttemptNumber, id: CommandId) {
  const facts = (await readStream(db, attemptStream(job, attempt), 0, 10_000)).filter((e) => e.type.startsWith("command.") && (e.payload as { id?: string }).id === id);
  const payload = (type: string) => facts.find((e) => e.type === type)?.payload as Record<string, unknown> | undefined;
  const [requested, started, ended] = [payload("command.requested"), payload("command.started"), payload("command.ended")];
  const output = (await readStream(db, commandStream(job, attempt, id), 0, 10_000)).map((e) => {
    const { stream, text } = e.payload as { stream: "out" | "err"; text: string };
    return { stream, text };
  });
  return { state: ended ? "ended" : started ? "running" : requested ? "requested" : "unknown", text: requested?.text ?? null, runId: started?.run_id ?? null, ended: ended ?? null, output };
}
