import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { taskRegistry } from "../registry";
import { serve } from "../serve";

const { task, tasks } = taskRegistry();
const quick = { maxRetries: 2, waitDurationMs: 20, backoffScaling: 2 };
const note = (file: string, line: string) => appendFileSync(file, `${line}\n`);

task({ name: "echo" }, (ctx, ...args: unknown[]) => ({ ctx, args, pid: process.pid }));
task({ name: "fails", retry: quick }, (ctx, file: string) => {
  note(file, `attempt ${ctx.attempt}`);
  if (ctx.attempt < 3) throw new Error(`no luck on ${ctx.attempt}`);
  return "third time";
});
task({ name: "alwaysFails" }, () => {
  throw new Error("never works");
});
task({ name: "killsItself", retry: quick }, (ctx) => {
  if (ctx.attempt === 1) process.kill(process.pid, "SIGKILL");
  return ctx.attempt;
});
/** Holds a grandchild that would outlive its parent, and ignores the polite signal when asked to. */
task({ name: "hangs", timeoutSeconds: 1 }, async (_ctx, file: string, stubborn: boolean) => {
  if (stubborn) process.on("SIGTERM", () => note(file, "ignored SIGTERM"));
  const child = spawn("sleep", ["300"], { stdio: "ignore" });
  note(file, `pids ${process.pid} ${child.pid}`);
  await sleep(300_000);
});
task({ name: "waits", timeoutSeconds: 60, retry: quick }, async (ctx, file: string, ms: number) => {
  note(file, `start ${ctx.attempt} ${process.pid}`);
  await sleep(ms);
  note(file, `end ${ctx.attempt}`);
});
task({ name: "waitsOnce", timeoutSeconds: 60 }, async (_ctx, file: string, ms: number) => {
  note(file, `start ${process.pid}`);
  await sleep(ms);
});

if (import.meta.main) await serve({ entry: import.meta.url, tasks });
export { tasks };
