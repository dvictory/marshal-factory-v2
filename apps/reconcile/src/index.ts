import { createDatabase, type Database, pgTasks } from "@factory/db";
import { everyMinute } from "./every-minute";
import { tick } from "./tick";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("reconcile needs DATABASE_URL in its environment");

const log = (level: "info" | "error", msg: string, fields: Record<string, unknown> = {}) => console.info(JSON.stringify({ level, component: "reconcile-timer", msg, ...fields }));

async function tickOnce(database: Database): Promise<void> {
  const result = await tick(pgTasks(database.db), database.db, new Date());
  log("info", result.started ? "reconcile started" : "nothing due", { ...result });
}

const database = createDatabase(databaseUrl, 1);
try {
  if (process.argv.includes("--every-minute")) {
    const stopping = new AbortController();
    for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => stopping.abort());
    await everyMinute(() => tickOnce(database), { signal: stopping.signal, onError: (error) => log("error", "the tick failed", { error: error instanceof Error ? error.message : String(error) }) });
  } else await tickOnce(database);
} finally {
  await database.end();
}
