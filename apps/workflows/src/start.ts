import { createDatabase, enqueueTask, loadTaskRun } from "@factory/db";

const USAGE = "usage: bun apps/workflows/src/start.ts <task> ['[argument, …]']";

const [task, input = "[]"] = process.argv.slice(2);
if (!task) throw new Error(USAGE);
if (!process.env.DATABASE_URL) throw new Error("starting a task needs DATABASE_URL in the environment");
const args: unknown = JSON.parse(input);
if (!Array.isArray(args)) throw new Error(`the arguments must be a JSON array\n${USAGE}`);

const database = createDatabase(process.env.DATABASE_URL, 1);
try {
  const { runId } = await enqueueTask(database.db, task, args, null);
  console.error(`queued ${task} as ${runId}`);
  for (;;) {
    const run = await loadTaskRun(database.db, runId);
    if (!run) throw new Error(`run ${runId} is gone`);
    if (run.state === "succeeded") {
      console.log(JSON.stringify(run.result, null, 2));
      break;
    }
    if (run.state === "failed" || run.state === "canceled") throw new Error(`${runId} ${run.state}: ${run.error ?? "no error reported"}`);
    await Bun.sleep(500);
  }
} finally {
  await database.end();
}
