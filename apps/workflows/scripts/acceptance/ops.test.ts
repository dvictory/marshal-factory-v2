import { claimTaskRuns, createDatabase, type Database, failTaskAttempt, finishTaskRun } from "@factory/db";
import { migrate } from "@factory/db/migrate";
import { describeDb, freshDatabase, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { OpsError, opsClient, queuedRunTask, type RunTask } from "./ops";
import { JOB } from "./fixtures.test-support";

const scripted = (reply: Awaited<ReturnType<RunTask>>) => {
  const calls: { task: string; args: unknown[] }[] = [];
  const runTask: RunTask = async (task, args) => (calls.push({ task, args }), reply);
  return { calls, ops: opsClient(runTask) };
};

describe("opsClient", () => {
  test("runs the task with the args and parses its result", async () => {
    const { calls, ops } = scripted({ state: "succeeded", result: { job: JOB, attempt: 1, turn: "turn_abc", runId: "trn-1", extra: true }, error: null });
    const out = await ops.run("smokeTurn", { prompt: "p", repo: "ski043/marshal-factory-demo" });
    expect(out).toMatchObject({ job: JOB, attempt: 1, turn: "turn_abc" });
    expect(calls).toEqual([{ task: "smokeTurn", args: [{ prompt: "p", repo: "ski043/marshal-factory-demo" }] }]);
  });

  test("a failed run throws an OpsError naming the task, status and error", async () => {
    const { ops } = scripted({ state: "failed", result: null, error: "The owner has not signed in yet" });
    const error = await ops.run("jobState", { job: JOB }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OpsError);
    expect((error as OpsError).message).toBe("jobState failed: The owner has not signed in yet");
  });

  test("a result of the wrong shape throws an OpsError naming the task", async () => {
    const { ops } = scripted({ state: "succeeded", result: { job: JOB, stage: "dreaming" }, error: null });
    const error = await ops.run("jobState", { job: JOB }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OpsError);
    expect((error as OpsError).message).toStartWith("jobState malformed:");
  });
});

describeDb("queuedRunTask", () => {
  let database: TestDatabase;
  let pg: Database;
  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 3);
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  const claimOne = async () => {
    for (;;) {
      const [run] = await claimTaskRuns(pg.db, "w1", 1, { running: 1, long: 1, longTasks: new Set() }, 60_000);
      if (run) return run;
      await Bun.sleep(5);
    }
  };

  test("queues the task and answers with how the worker ended its run", async () => {
    const good = queuedRunTask(pg.db, 5)("jobState", [{ job: JOB }]);
    const run = await claimOne();
    expect(run).toMatchObject({ task: "jobState", args: [{ job: JOB }], attempt: 1 });
    await finishTaskRun(pg.db, run.id, "w1", { stage: "pr" });
    expect(await good).toMatchObject({ state: "succeeded", result: { stage: "pr" }, error: null });

    const bad = queuedRunTask(pg.db, 5)("jobState", [{ job: JOB }]);
    await failTaskAttempt(pg.db, await claimOne(), "w1", "no such job", { maxRetries: 0, waitDurationMs: 1, backoffScaling: 1 });
    expect(await bad).toMatchObject({ state: "failed", error: "no such job" });
  });
});
