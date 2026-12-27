import { LONG_TASKS, RETRY, TASK_KEY_MS, TASK_RUN_RETENTION_MS } from "@factory/core";
import { describeDb, freshDatabase, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { exclusively } from "./exclusive";
import { migrate } from "./migrate";
import { createDatabase, type Database } from "./pool";
import { claimTaskRuns, enqueueTask, failTaskAttempt, finishTaskRun, loadTaskRun, pgTasks, pruneTaskRuns, releaseTaskRun, renewTaskLeases, settleExpiredLeases } from "./task-queue";

const LEASE_MS = 60_000;
const NO_RETRY = { maxRetries: 0, waitDurationMs: 1_000, backoffScaling: 1 };

describeDb("the task queue on Postgres", () => {
  let database: TestDatabase;
  let pg: Database;
  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 12);
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });
  beforeEach(async () => void (await pg.db.execute(sql`delete from task_runs`)));

  const limits = (running: number, long = running) => ({ running, long, longTasks: LONG_TASKS });
  const claim = (owner: string, want: number, cap = limits(100)) => claimTaskRuns(pg.db, owner, want, cap, LEASE_MS);
  const enqueue = async (task: string, key: string | null = null, args: unknown[] = []) => (await enqueueTask(pg.db, task, args, key)).runId;
  const due = (runId: string) => pg.db.execute(sql`update task_runs set run_after = now() where id = ${runId}`);
  const rowOf = async (runId: string) => (await pg.db.execute<{ wait_ms: number; attempts: number; state: string }>(sql`
    select state, attempts, round(extract(epoch from run_after - now()) * 1000)::int as wait_ms from task_runs where id = ${runId}`)).rows[0]!;

  test("a run goes from pending to running to succeeded, and carries its arguments and its result", async () => {
    const tasks = pgTasks(pg.db);
    const { runId } = await tasks.start("runTurn", ["turn-1", { crashAt: null, text: "ü \"quoted\"" }], "runTurn:1");
    expect(runId).toMatch(/^trn-[0-9a-f]{24}$/);
    expect(await tasks.status(runId)).toBe("pending");
    expect(await claim("w1", 5)).toEqual([{ id: runId, task: "runTurn", args: ["turn-1", { crashAt: null, text: "ü \"quoted\"" }], attempt: 1 }]);
    expect(await tasks.status(runId)).toBe("running");
    expect(await finishTaskRun(pg.db, runId, "w1", { ok: true })).toBe(true);
    expect(await loadTaskRun(pg.db, runId)).toEqual({ id: runId, task: "runTurn", state: "succeeded", attempts: 1, result: { ok: true }, error: null });
  });

  test("a repeated key returns the first run, whatever became of it, and concurrent starts agree on one", async () => {
    const runs = await Promise.all(Array.from({ length: 10 }, () => enqueue("advanceJob", "kick:1")));
    expect(new Set(runs).size).toBe(1);
    await claim("w1", 1);
    await finishTaskRun(pg.db, runs[0]!, "w1", null);
    expect(await enqueue("advanceJob", "kick:1")).toBe(runs[0]!);
    expect(await claim("w1", 5), "a repeat starts nothing").toEqual([]);
    expect(await enqueue("advanceJob", "kick:2")).not.toBe(runs[0]!);
    expect(await enqueue("ping")).not.toBe(await enqueue("ping"));
  });

  test("a key is free again a day after its run was made, unless that run has not ended", async () => {
    const [ended, waiting] = [await enqueue("reconcile", "a"), await enqueue("reconcile", "b")];
    const old = sql`created_at = now() - make_interval(secs => ${TASK_KEY_MS / 1_000 + 60})`;
    await pg.db.execute(sql`update task_runs set ${old}, state = 'failed', finished_at = now() where id = ${ended}`);
    await pg.db.execute(sql`update task_runs set ${old} where id = ${waiting}`);
    expect(await enqueue("reconcile", "a")).not.toBe(ended);
    expect((await loadTaskRun(pg.db, ended))?.state, "the old run stays readable").toBe("failed");
    expect(await enqueue("reconcile", "b")).toBe(waiting);
  });

  test("workers claiming at once never share a run, and never pass the cap together", async () => {
    await Promise.all(Array.from({ length: 30 }, (_, i) => enqueue("advanceJob", `k${i}`)));
    const claims = await Promise.all(Array.from({ length: 10 }, (_, i) => claim(`w${i}`, 3, limits(8))));
    const ids = claims.flat().map((run) => run.id);
    expect(ids).toHaveLength(8);
    expect(new Set(ids).size).toBe(8);
    expect(await claim("late", 3, limits(8)), "the rest wait in the queue").toEqual([]);

    const [first] = claims.flat();
    const owner = `w${claims.findIndex((runs) => runs.includes(first!))}`;
    await finishTaskRun(pg.db, first!.id, owner, null);
    expect(await claim("late", 3, limits(8)), "one slot opened").toHaveLength(1);
  });

  test("a row another transaction holds is skipped, not waited for", async () => {
    const [locked, free] = [await enqueue("advanceJob", "locked"), await enqueue("advanceJob", "free")];
    await pg.db.transaction(async (tx) => {
      await tx.execute(sql`select 1 from task_runs where id = ${locked} for update`);
      expect((await claim("w1", 5)).map((run) => run.id)).toEqual([free]);
    });
    expect((await claim("w1", 5)).map((run) => run.id)).toEqual([locked]);
  });

  test("runs start oldest first, and long tasks leave room for the short ones behind them", async () => {
    const turns = [];
    for (let i = 0; i < 5; i++) turns.push(await enqueue("runTurn", `t${i}`));
    const kick = await enqueue("advanceJob", "kick");
    const claimed = await claim("w1", 4, limits(4, 3));
    expect(claimed.map((run) => run.id)).toEqual([...turns.slice(0, 3), kick]);
    await finishTaskRun(pg.db, kick, "w1", null);
    expect(await claim("w1", 4, limits(4, 3)), "the free slot is not one for a fourth turn").toEqual([]);
  });

  test("a failed attempt waits longer each time, then the run fails for good", async () => {
    const id = await enqueue("runTurn", "t");
    const waits = [];
    for (let attempt = 1; attempt <= RETRY.runTurn.maxRetries; attempt++) {
      const [run] = await claim("w1", 1);
      expect(run).toMatchObject({ id, attempt });
      const settled = await failTaskAttempt(pg.db, run!, "w1", `boom ${attempt}`, RETRY.runTurn);
      if (settled.state === "pending") waits.push(settled.retryInMs);
      const row = await rowOf(id);
      expect(row.state).toBe("pending");
      expect(Math.abs(row.wait_ms - waits.at(-1)!)).toBeLessThan(2_000);
      expect(await claim("w1", 1), "not before its wait is over").toEqual([]);
      await due(id);
    }
    expect(waits).toEqual([5_000, 10_000, 20_000, 40_000, 80_000, 160_000]);
    const [last] = await claim("w1", 1);
    expect(await failTaskAttempt(pg.db, last!, "w1", "boom at last", RETRY.runTurn)).toEqual({ state: "failed" });
    expect(await loadTaskRun(pg.db, id)).toMatchObject({ state: "failed", attempts: 7, error: "boom at last" });
  });

  test("a dead worker's run goes to another one, and the dead worker cannot settle it any more", async () => {
    const id = await enqueue("runTurn", "t");
    const [first] = await claim("dead", 1);
    expect(await settleExpiredLeases(pg.db, () => RETRY.runTurn), "a live lease is left alone").toEqual([]);
    await pg.db.execute(sql`update task_runs set lease_until = now() - interval '1 second' where id = ${id}`);
    expect(await settleExpiredLeases(pg.db, () => RETRY.runTurn)).toEqual([{ id, settled: { state: "pending", retryInMs: 5_000 } }]);
    await due(id);
    expect((await claim("alive", 1))[0]).toMatchObject({ id, attempt: 2 });

    expect(await finishTaskRun(pg.db, id, "dead", "stale")).toBe(false);
    expect(await failTaskAttempt(pg.db, first!, "dead", "stale", RETRY.runTurn)).toEqual({ state: "lost" });
    expect([...(await renewTaskLeases(pg.db, "dead", LEASE_MS))]).toEqual([]);
    expect([...(await renewTaskLeases(pg.db, "alive", LEASE_MS))]).toEqual([id]);
    expect((await loadTaskRun(pg.db, id))?.state).toBe("running");
  });

  test("a dead worker's run without retries fails instead of running twice", async () => {
    const id = await enqueue("runCommand", "c");
    await claim("dead", 1);
    await pg.db.execute(sql`update task_runs set lease_until = now() - interval '1 second'`);
    expect(await settleExpiredLeases(pg.db, () => NO_RETRY)).toEqual([{ id, settled: { state: "failed" } }]);
  });

  test("a released run is due at once and has not spent an attempt", async () => {
    const id = await enqueue("runTurn", "t");
    await claim("stopping", 1);
    await releaseTaskRun(pg.db, id, "stopping");
    expect((await claim("next", 1))[0]).toMatchObject({ id, attempt: 1 });
  });

  test("cancel ends a waiting or running run once, and tells an ended one from one that never was", async () => {
    const tasks = pgTasks(pg.db);
    const [waiting, running] = [await enqueue("runTurn", "a"), await enqueue("runTurn", "b")];
    expect(await tasks.cancel(waiting)).toBe("canceled");
    expect((await claim("w1", 5)).map((run) => run.id)).toEqual([running]);
    expect(await tasks.cancel(running)).toBe("canceled");
    expect([...(await renewTaskLeases(pg.db, "w1", LEASE_MS))], "its worker learns of it from the renewal").toEqual([]);
    expect(await finishTaskRun(pg.db, running, "w1", null)).toBe(false);
    expect(await tasks.cancel(running)).toBe("over");
    expect(await tasks.status(running)).toBe("canceled");
    expect(await tasks.cancel("trn-never")).toBe("not_found");
    expect(await tasks.status("trn-never"), "a pruned run must not read as alive").toBe("failed");
  });

  test("prune deletes runs a week past their end, and never one still in the queue", async () => {
    const [old, recent, waiting] = [await enqueue("ping"), await enqueue("ping"), await enqueue("ping")];
    const at = (ms: number) => sql`now() - make_interval(secs => ${ms / 1_000})`;
    await pg.db.execute(sql`update task_runs set state = 'succeeded', finished_at = ${at(TASK_RUN_RETENTION_MS + 60_000)} where id = ${old}`);
    await pg.db.execute(sql`update task_runs set state = 'succeeded', finished_at = ${at(TASK_RUN_RETENTION_MS - 60_000)} where id = ${recent}`);
    await pg.db.execute(sql`update task_runs set created_at = ${at(2 * TASK_RUN_RETENTION_MS)} where id = ${waiting}`);
    expect(await pruneTaskRuns(pg.db)).toBe(1);
    expect(await loadTaskRun(pg.db, old)).toBeNull();
    expect((await loadTaskRun(pg.db, waiting))?.state).toBe("pending");
  });

  test("exclusively lets one caller through at a time over separate pools, and gives the lock back after a throw", async () => {
    const other = createDatabase(database.url, 2);
    let inside = 0;
    let most = 0;
    const work = async () => {
      most = Math.max(most, ++inside);
      await Bun.sleep(5);
      inside--;
    };
    try {
      await expect(exclusively(pg, "k", async () => { throw new Error("work failed"); })).rejects.toThrow("work failed");
      await Promise.all(Array.from({ length: 6 }, (_, i) => exclusively(i % 2 ? pg : other, "k", work)));
      expect(most).toBe(1);
      await Promise.all([exclusively(pg, "k", () => exclusively(other, "another key", work))]);
    } finally {
      await other.end();
    }
  });
});
