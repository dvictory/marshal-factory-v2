import { type ChildProcess, spawn } from "node:child_process";
import { z } from "zod";
import type { TaskContext, TaskRegistry } from "./registry";

/** The argument that makes the worker's entry point run one attempt instead of supervising. */
export const RUN_ATTEMPT = "run-attempt";
const TERM_GRACE_MS = 5_000;

export interface AttemptInput extends TaskContext {
  task: string;
  args: unknown[];
}

const Input = z.object({ task: z.string(), args: z.array(z.unknown()), runId: z.string(), attempt: z.number().int().positive() });
const Report = z.discriminatedUnion("ok", [z.object({ ok: z.literal(true), result: z.unknown() }), z.object({ ok: z.literal(false), error: z.string() })]);

export type AttemptOutcome = { kind: "returned"; result: unknown } | { kind: "failed"; error: string };

export interface RunningAttempt {
  outcome: Promise<AttemptOutcome>;
  /** Ends the attempt's whole process group: SIGTERM, then SIGKILL for whatever is left. */
  kill(reason: string): void;
}

export type LaunchAttempt = (input: AttemptInput) => RunningAttempt;

/**
 * Runs each attempt in a process of its own. An attempt can then be killed at any instant, as a cancel, a timeout and the
 * crash tests do, without touching the ones beside it. The process leads its own group, so the git and driver commands it
 * started go with it.
 */
export function processAttempts(entry: string, { termGraceMs = TERM_GRACE_MS, env = process.env }: { termGraceMs?: number; env?: NodeJS.ProcessEnv } = {}): LaunchAttempt {
  return (input) => {
    const child = spawn(process.execPath, [entry, RUN_ATTEMPT], { stdio: ["ignore", "inherit", "inherit", "ipc"], detached: true, env });
    let killedFor: string | null = null;
    let grace: ReturnType<typeof setTimeout> | undefined;
    const outcome = new Promise<AttemptOutcome>((resolve) => {
      let reported: AttemptOutcome | null = null;
      child.on("message", (message) => {
        const report = Report.safeParse(message);
        if (report.success) reported = report.data.ok ? { kind: "returned", result: report.data.result } : { kind: "failed", error: report.data.error };
      });
      child.on("error", (error) => resolve({ kind: "failed", error: `could not start the attempt: ${error.message}` }));
      child.on("close", (code, signal) => {
        clearTimeout(grace);
        signalGroup(child, "SIGKILL");
        resolve(reported ?? { kind: "failed", error: killedFor ?? `the attempt's process ended without a result (${signal ?? `exit ${code}`})` });
      });
    });
    child.send(input, (error) => {
      if (error) signalGroup(child, "SIGKILL");
    });
    return {
      outcome,
      kill(reason) {
        if (killedFor !== null) return;
        killedFor = reason;
        signalGroup(child, "SIGTERM");
        grace = setTimeout(() => signalGroup(child, "SIGKILL"), termGraceMs);
      },
    };
  };
}

function signalGroup(child: ChildProcess, signal: "SIGTERM" | "SIGKILL"): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

const describe = (error: unknown): string => (error instanceof Error ? (error.stack ?? `${error.name}: ${error.message}`) : String(error));

/** The other side of `processAttempts`: takes one attempt from the supervisor, runs it, reports, and exits. */
export async function runAttempt(tasks: TaskRegistry): Promise<never> {
  // Without a supervisor nobody records what this attempt does or renews its lease, so another worker will start it again.
  process.on("disconnect", () => process.exit(1));
  const input = Input.parse(await new Promise((resolve) => process.once("message", resolve)));
  const definition = tasks.get(input.task);
  const report = async (): Promise<z.input<typeof Report>> => {
    if (!definition) return { ok: false, error: `no task is named ${input.task}` };
    try {
      return { ok: true, result: (await definition.run({ runId: input.runId, attempt: input.attempt }, input.args)) ?? null };
    } catch (error) {
      const message = describe(error);
      console.error(JSON.stringify({ level: "error", component: "worker", msg: "attempt failed", task: input.task, runId: input.runId, attempt: input.attempt, error: message }));
      return { ok: false, error: message };
    }
  };
  const answer = await report();
  await new Promise<void>((resolve) => process.send?.(answer, undefined, undefined, () => resolve()));
  process.exit(0);
}
