import { schemaWaitMs } from "@factory/core";
import { awaitSchema, createDatabase, type Database } from "@factory/db";
import { fileURLToPath } from "node:url";
import { processAttempts, RUN_ATTEMPT, runAttempt } from "./attempt";
import { claimLimits } from "./limits";
import type { TaskRegistry } from "./registry";
import { startWorker } from "./worker";

type Env = Record<string, string | undefined>;

export interface ServeOptions {
  /** The entry point's own `import.meta.url`: each attempt runs the same file again, so it finds the same tasks. */
  entry: string;
  tasks: TaskRegistry;
  /** Work the worker does beside the queue, once a minute. */
  everyMinute?: (database: Database, env: Env) => () => Promise<void>;
  env?: Env;
}

const log = (msg: string, fields: Record<string, unknown> = {}) => console.info(JSON.stringify({ level: "info", component: "worker", msg, ...fields }));
const MINUTE_MS = 60_000;

/** Supervises the queue, or runs the one attempt this process was started for. */
export async function serve({ entry, tasks, everyMinute, env = process.env }: ServeOptions): Promise<void> {
  if (process.argv[2] === RUN_ATTEMPT) return runAttempt(tasks);
  if (!env.DATABASE_URL) throw new Error("the worker needs DATABASE_URL in its environment");
  const limits = claimLimits(env);
  const database = createDatabase(env.DATABASE_URL, 4);
  await awaitSchema(database.pool, { waitMs: schemaWaitMs("runTurn") });
  const worker = startWorker({ db: database.db, tasks, launch: processAttempts(fileURLToPath(entry)), limits, log });
  log("worker started", { owner: worker.owner, maxWorkers: limits.running, maxLong: limits.long });

  const chore = everyMinute?.(database, env);
  let chores = Promise.resolve();
  const timer = chore
    ? setInterval(() => {
        chores = chores.then(chore).catch((error: unknown) => log("the minute's chores failed", { error: error instanceof Error ? error.message : String(error) }));
      }, MINUTE_MS)
    : undefined;

  const signalled = new Promise<string>((resolve) => {
    for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => resolve(signal));
  });
  log("worker stopping", { signal: await signalled });
  clearInterval(timer);
  await worker.stop();
  await chores;
  await database.end();
  process.exit(0);
}
