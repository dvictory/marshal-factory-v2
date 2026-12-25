import { cancelTaskRun, createDatabase, type Database, enqueueTask, loadTaskRun, type TaskRunRow } from "@factory/db";
import { migrate } from "@factory/db/migrate";
import { describeDb, freshDatabase, type TestDatabase } from "@factory/testing";
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { type LaunchAttempt, processAttempts } from "./attempt";
import { tasks } from "./fixtures/tasks";
import { claimLimits } from "./limits";
import { startWorker, type Worker, type WorkerTimings } from "./worker";

const ENTRY = fileURLToPath(new URL("./fixtures/tasks.ts", import.meta.url));
const FAST: WorkerTimings = { pollMs: 15, leaseMs: 5_000, renewMs: 50, drainMs: 100 };

describeDb("the worker, with real attempt processes on Postgres", () => {
  let database: TestDatabase;
  let pg: Database;
  let dir: string;
  let workers: Worker[];
  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 8);
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });
  beforeEach(async () => {
    dir = mkdtempSync(`${tmpdir()}/worker-test-`);
    workers = [];
    await pg.db.execute(sql`delete from task_runs`);
  });
  afterEach(async () => {
    await Promise.all(workers.map((worker) => worker.stop()));
    rmSync(dir, { recursive: true, force: true });
  });

  const start = ({ cap = 4, timings = {}, launch = processAttempts(ENTRY, { termGraceMs: 150 }) }: { cap?: number; timings?: Partial<WorkerTimings>; launch?: LaunchAttempt } = {}) => {
    const worker = startWorker({ db: pg.db, tasks, launch, limits: claimLimits({ FACTORY_MAX_WORKERS: String(cap) }), timings: { ...FAST, ...timings }, log: () => {} });
    workers.push(worker);
    return worker;
  };
  const enqueue = async (task: string, ...args: unknown[]) => (await enqueueTask(pg.db, task, args, null)).runId;
  const until = async <T>(read: () => Promise<T | null | false | undefined> | T | null | false | undefined, what: string): Promise<T> => {
    const giveUp = Date.now() + 15_000;
    for (;;) {
      const value = await read();
      if (value) return value;
      if (Date.now() > giveUp) throw new Error(`gave up waiting for ${what}`);
      await Bun.sleep(15);
    }
  };
  const ended = (runId: string) => until(async (): Promise<TaskRunRow | null> => {
    const run = await loadTaskRun(pg.db, runId);
    return run && run.state !== "pending" && run.state !== "running" ? run : null;
  }, `${runId} to end`);
  const lines = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : []);
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return !/^State:\s+Z/m.test(readFileSync(`/proc/${pid}/status`, "utf8"));
    } catch {
      return false;
    }
  };

  test("an attempt runs in its own process and its return value lands on the run", async () => {
    start();
    const [first, second] = [await enqueue("echo", 1, { a: "b" }), await enqueue("echo")];
    const run = await ended(first);
    expect(run).toMatchObject({ state: "succeeded", attempts: 1, result: { ctx: { runId: first, attempt: 1 }, args: [1, { a: "b" }] } });
    const pids = [run, await ended(second)].map((row) => (row.result as { pid: number }).pid);
    expect(new Set([...pids, process.pid]).size).toBe(3);
  }, 20_000);

  test("a throw is retried with the attempt number moving on, and its error is kept when retries run out", async () => {
    start();
    const file = `${dir}/fails`;
    expect(await ended(await enqueue("fails", file))).toMatchObject({ state: "succeeded", attempts: 3, result: "third time", error: null });
    expect(lines(file)).toEqual(["attempt 1", "attempt 2", "attempt 3"]);
    const dead = await ended(await enqueue("alwaysFails"));
    expect(dead).toMatchObject({ state: "failed", attempts: 1 });
    expect(dead.error).toContain("never works");
  }, 20_000);

  test("a process killed under the attempt is a failed attempt, and the next one succeeds", async () => {
    start();
    expect(await ended(await enqueue("killsItself"))).toMatchObject({ state: "succeeded", attempts: 2, result: 2 });
  }, 20_000);

  test("a task nobody registered fails at once and says so", async () => {
    start();
    expect(await ended(await enqueue("renamedLongAgo"))).toMatchObject({ state: "failed", error: "no task is named renamedLongAgo" });
  });

  test("an attempt past its timeout is killed with everything it started, even when it ignores SIGTERM", async () => {
    start();
    const file = `${dir}/hangs`;
    const run = await ended(await enqueue("hangs", file, true));
    expect(run).toMatchObject({ state: "failed", error: "the attempt ran past its 1 s" });
    const pids = lines(file)[0]!.split(" ").slice(1).map(Number);
    expect(pids).toHaveLength(2);
    await until(() => pids.every((pid) => !alive(pid)), "both processes to be gone");
    expect(lines(file)).toContain("ignored SIGTERM");
  }, 20_000);

  test("a cancel kills the running attempt and starts no other", async () => {
    start();
    const file = `${dir}/waits`;
    const runId = await enqueue("waits", file, 300_000);
    const pid = Number((await until(() => lines(file)[0], "the attempt to start")).split(" ")[2]);
    expect(await cancelTaskRun(pg.db, runId)).toBe("canceled");
    await until(() => !alive(pid), "the attempt to be killed");
    await Bun.sleep(100);
    expect(await loadTaskRun(pg.db, runId)).toMatchObject({ state: "canceled", attempts: 1 });
    expect(lines(file)).toHaveLength(1);
  }, 20_000);

  test("two workers together stay under the cap, and the runs past it wait in Postgres until a slot opens", async () => {
    const live = new Set<string>();
    let most = 0;
    const finish: (() => void)[] = [];
    const launch: LaunchAttempt = (input) => {
      live.add(input.runId);
      most = Math.max(most, live.size);
      return { kill: () => {}, outcome: new Promise((resolve) => finish.push(() => (live.delete(input.runId), resolve({ kind: "returned", result: null })))) };
    };
    const runs = await Promise.all(Array.from({ length: 9 }, () => enqueue("echo")));
    start({ cap: 3, launch });
    start({ cap: 3, launch });
    await until(() => live.size === 3, "three attempts");
    await Bun.sleep(150);
    const states = async () => (await pg.db.execute<{ state: string; n: number }>(sql`select state, count(*)::int as n from task_runs group by state order by state`)).rows;
    expect(await states()).toEqual([{ state: "pending", n: 6 }, { state: "running", n: 3 }]);
    const draining = setInterval(() => finish.shift()?.(), 5);
    await Promise.all(runs.map(ended));
    clearInterval(draining);
    expect(most).toBe(3);
  }, 20_000);

  test("a stopping worker lets a short attempt finish and hands a long one back unspent", async () => {
    const worker = start({ timings: { drainMs: 1_500 } });
    const [short, long, once] = [`${dir}/short`, `${dir}/long`, `${dir}/once`];
    const [shortRun, longRun, onceRun] = [await enqueue("waits", short, 600), await enqueue("waits", long, 300_000), await enqueue("waitsOnce", once, 300_000)];
    await until(() => [short, long, once].every((file) => lines(file).length > 0), "all three to start");
    await worker.stop();
    expect(lines(short)).toContain("end 1");
    expect(await loadTaskRun(pg.db, shortRun)).toMatchObject({ state: "succeeded" });
    expect(await loadTaskRun(pg.db, longRun)).toMatchObject({ state: "pending", attempts: 0 });
    expect(await loadTaskRun(pg.db, onceRun), "a task without retries must not run twice").toMatchObject({ state: "failed", error: "the worker was stopped" });
    expect(alive(Number(lines(long)[0]!.split(" ")[2]))).toBe(false);

    start();
    await until(() => lines(long).length === 2, "the next worker to take it");
    expect(lines(long)[1]).toStartWith("start 1 ");
    await cancelTaskRun(pg.db, longRun);
  }, 30_000);

  test("a worker that is killed takes its attempts with it, and another worker runs them again after the lease", async () => {
    const file = `${dir}/orphan`;
    const runId = await enqueue("waits", file, 300_000);
    const process_ = spawn(process.execPath, [ENTRY], { env: { ...process.env, DATABASE_URL: database.url, FACTORY_MAX_WORKERS: "2" }, stdio: "ignore" });
    const pid = Number((await until(() => lines(file)[0], "the attempt to start")).split(" ")[2]);
    process_.kill("SIGKILL");
    await until(() => !alive(pid), "the orphaned attempt to exit by itself");
    await pg.db.execute(sql`update task_runs set lease_until = now() where id = ${runId}`);
    start();
    await until(() => lines(file).length === 2, "the second attempt");
    expect(lines(file)[1]).toStartWith("start 2 ");
    await cancelTaskRun(pg.db, runId);
  }, 30_000);

  test("the served worker process ends cleanly on SIGTERM", async () => {
    const child = spawn(process.execPath, [ENTRY], { env: { ...process.env, DATABASE_URL: database.url }, stdio: ["ignore", "pipe", "inherit"] });
    let out = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    const runId = await enqueue("echo", "hi");
    expect(await ended(runId)).toMatchObject({ state: "succeeded" });
    const exited = new Promise((resolve) => child.on("exit", (code, signal) => resolve({ code, signal })));
    child.kill("SIGTERM");
    expect(await exited).toEqual({ code: 0, signal: null });
    expect(out).toContain("\"maxWorkers\":12");
  }, 30_000);
});

test("the cap comes from FACTORY_MAX_WORKERS, a quarter of it stays free of long tasks, and those never outnumber the sandboxes", () => {
  expect(claimLimits({})).toMatchObject({ running: 12, long: 9 });
  expect(claimLimits({ FACTORY_MAX_WORKERS: "4" })).toMatchObject({ running: 4, long: 3 });
  expect(claimLimits({ FACTORY_MAX_WORKERS: "2" })).toMatchObject({ running: 2, long: 1 });
  expect(claimLimits({ FACTORY_MAX_WORKERS: "1" })).toMatchObject({ running: 1, long: 1 });
  expect(claimLimits({ FACTORY_MAX_WORKERS: "40", FACTORY_MAX_SANDBOXES: "6" })).toMatchObject({ running: 40, long: 6 });
  for (const bad of ["0", "-2", "1.5", "many", "9999"]) expect(() => claimLimits({ FACTORY_MAX_WORKERS: bad }), bad).toThrow("FACTORY_MAX_WORKERS");
});
