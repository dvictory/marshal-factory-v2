import type { TaskStarter } from "@factory/core";
import { createDatabase, type Database, readHeartbeats, recordHeartbeat } from "@factory/db";
import { migrate } from "@factory/db/migrate";
import { describeDb, freshDatabase, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { tick } from "./tick";

describeDb("the reconcile timer on Postgres", () => {
  let database: TestDatabase;
  let pg: Database;
  let starts: { task: string; args: unknown[]; key: string }[];
  const tasks: TaskStarter = {
    start: async (task, args, key) => (starts.push({ task, args, key }), { runId: "trn-1" }),
    status: async () => "running",
    cancel: async () => "canceled" as const,
  };
  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 2);
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });
  beforeEach(async () => {
    starts = [];
    await pg.db.execute(sql`truncate job_wakes, heartbeats`);
  });

  test("a minute with nothing due starts no run, and records that it looked", async () => {
    await recordHeartbeat(pg.db, { name: "reconcile", detail: [] }, new Date("2026-11-26T10:05:00.000Z"));
    await pg.db.execute(sql`insert into job_wakes (job, wake_at, version) values ('dashboard:a', '2026-11-26T11:00:00Z', 1), ('dashboard:b', null, 1)`);
    expect(await tick(tasks, pg.db, new Date("2026-11-26T10:07:00.200Z"))).toEqual({ at: "2026-11-26T10:07:00.000Z", started: null, reasons: [] });
    expect(starts).toEqual([]);
    expect((await readHeartbeats(pg.db)).cron).toEqual({ at: new Date("2026-11-26T10:07:00.000Z"), reading: { started: false, reasons: [] } });
  });

  test("a due wake starts reconcile, and every tick in one UTC minute starts the same run with that minute as its input", async () => {
    await recordHeartbeat(pg.db, { name: "reconcile", detail: [] }, new Date("2026-11-26T10:05:00.000Z"));
    await pg.db.execute(sql`insert into job_wakes (job, wake_at, version) values ('dashboard:a', '2026-11-26T10:06:30Z', 1)`);
    expect(await tick(tasks, pg.db, new Date("2026-11-26T10:07:00.200Z"))).toEqual({ at: "2026-11-26T10:07:00.000Z", started: { runId: "trn-1" }, reasons: ["wake_due"] });
    await tick(tasks, pg.db, new Date("2026-11-26T10:07:59.900Z"));
    expect(starts).toEqual([
      { task: "reconcile", args: [{ at: "2026-11-26T10:07:00.000Z" }], key: "reconcile:2026-11-26T10:07:00.000Z" },
      { task: "reconcile", args: [{ at: "2026-11-26T10:07:00.000Z" }], key: "reconcile:2026-11-26T10:07:00.000Z" },
    ]);
  });

  test("a factory reconcile never ticked in starts it at once, and a poll minute starts it with no wake due", async () => {
    expect((await tick(tasks, pg.db, new Date("2026-11-26T10:07:00Z"))).reasons).toEqual(["first_tick"]);
    await recordHeartbeat(pg.db, { name: "reconcile", detail: [] }, new Date("2026-11-26T10:07:00.000Z"));
    expect((await tick(tasks, pg.db, new Date("2026-11-26T10:10:00Z"))).reasons).toEqual(["sweep", "poll"]);
  });
});
