import type { TickStep } from "@factory/core";
import { deliveryRecorded } from "@factory/events";
import { describeDb, freshDatabase, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { deliveriesBySource, lastDeliveryAt } from "./deliveries";
import { readGate, readHeartbeats, recordHeartbeat } from "./heartbeats";
import { migrate } from "./migrate";
import { pruneDeliveries } from "./retention";
import { createDatabase, type Database } from "./pool";
import { heartbeats } from "./schema";
import { append } from "./store";
import { DeliveryId, deliveryStream } from "./streams";

describeDb("heartbeats and delivery summaries on Postgres", () => {
  let database: TestDatabase;
  let pg: Database;
  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 2);
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  const t = (iso: string) => new Date(`2026-12-08T${iso}Z`);
  const reading = (inGroup: number) => ({ listed: inGroup + 1, group: { state: "counted" as const, inGroup, limit: 10 }, swept: { orphan: 1 } });

  test("each name keeps its newest reading, and a retried older write does not move it back", async () => {
    await recordHeartbeat(pg.db, { name: "sweep", detail: reading(2) }, t("12:00:00"));
    await recordHeartbeat(pg.db, { name: "sweep", detail: reading(4) }, t("12:10:00"));
    await recordHeartbeat(pg.db, { name: "sweep", detail: reading(2) }, t("12:00:00"));
    const steps = [{ name: "kicks", state: "ran" }, { name: "sweep", state: "failed", failure: { kind: "Error", message: "Incus 500", since: "2026-12-08T12:00:00.000Z", lastAt: "2026-12-08T12:10:00.000Z" } }, { name: "poll", state: "skipped" }] as const satisfies TickStep[];
    await recordHeartbeat(pg.db, { name: "reconcile", detail: [...steps] }, t("12:11:00"));

    expect(await readHeartbeats(pg.db), "a tick keeps its step order").toEqual({
      tick: { at: t("12:11:00"), steps: [...steps] },
      sweep: { at: t("12:10:00"), reading: reading(4) },
      cron: null,
    });
    expect(await pg.db.$count(heartbeats), "one row per name").toBe(2);
  });

  test("a stored detail that no longer parses reads as missing", async () => {
    await pg.db.update(heartbeats).set({ detail: { listed: "many" } }).where(sql`name = 'sweep'`);
    expect((await readHeartbeats(pg.db)).sweep).toBeNull();
  });

  test("every source that recorded a delivery reports its newest one and its count over the last 24 hours", async () => {
    const now = new Date();
    const record = async (source: "github" | "linear", event: string, hoursAgo: number) => {
      const id = DeliveryId.parse(randomUUID());
      await pg.db.transaction((tx) => append(tx, deliveryStream(source, id), [{ type: deliveryRecorded, source, payload: { event, verdict: `${event} seen`, jobs: [] } }]));
      await pg.db.execute(sql`update events set created_at = ${new Date(now.getTime() - hoursAgo * 3_600_000).toISOString()}::timestamptz where stream = ${deliveryStream(source, id)}`);
      return id;
    };
    const linear = await record("linear", "Issue.update", 48);
    await record("github", "push", 30);
    await record("github", "issues.labeled", 2);
    const newest = await record("github", "check_run.completed", 1);

    const summary = await deliveriesBySource(pg.db, now);
    expect(summary.map(({ source, lastDay, last }) => ({ source, lastDay, id: last.id, event: last.event }))).toEqual([
      { source: "github", lastDay: 2, id: newest, event: "check_run.completed" },
      { source: "linear", lastDay: 0, id: linear, event: "Issue.update" },
    ]);

    await pg.db.execute(sql`update events set payload = '{"event": 42}'::jsonb where stream = ${deliveryStream("github", newest)}`);
    const [github] = await deliveriesBySource(pg.db, now);
    expect(github, "a payload that no longer parses still shows as the newest delivery").toMatchObject({ source: "github", lastDay: 2, last: { id: newest, event: "unreadable", jobs: 0 } });

    expect(await pruneDeliveries(pg.db, new Date(now.getTime() - 40 * 3_600_000), 100), "retention prunes only the linear delivery").toBe(1);
    expect((await deliveriesBySource(pg.db, now)).map(({ source, lastDay }) => ({ source, lastDay })), "a source whose deliveries were all pruned drops out, and the last day's count holds").toEqual([{ source: "github", lastDay: 2 }]);
  });

  test("the cron's beat records whether it started reconcile and why", async () => {
    await recordHeartbeat(pg.db, { name: "cron", detail: { started: false, reasons: [] } }, t("12:12:00"));
    expect((await readHeartbeats(pg.db)).cron).toEqual({ at: t("12:12:00"), reading: { started: false, reasons: [] } });
  });

  test("the gate reads the earliest wake, the last tick, and whether Slack is connected", async () => {
    const gateDb = await freshDatabase({ setup: migrate });
    const gate = createDatabase(gateDb.url, 1);
    try {
      expect(await readGate(gate.db), "a fresh factory has nothing").toEqual({ nextWakeAt: null, tickAt: null, slackConnected: false });
      await gate.db.execute(sql`insert into job_wakes (job, wake_at, version) values ('dashboard:a', ${t("12:30:00").toISOString()}::timestamptz, 1), ('dashboard:b', ${t("12:20:00").toISOString()}::timestamptz, 1), ('dashboard:c', null, 1)`);
      await recordHeartbeat(gate.db, { name: "reconcile", detail: [] }, t("12:15:00"));
      expect(await readGate(gate.db)).toEqual({ nextWakeAt: t("12:20:00"), tickAt: t("12:15:00"), slackConnected: false });

      await gate.db.execute(sql`insert into source_connections (source, config, inbound, outbound, state, updated_by) values ('slack', '{}'::jsonb, '', '', 'connected', 'owner')`);
      expect((await readGate(gate.db)).slackConnected).toBe(true);
      await gate.db.execute(sql`update source_connections set state = 'failed' where source = 'slack'`);
      expect((await readGate(gate.db)).slackConnected, "a failed connection plans nothing").toBe(false);
      expect(await lastDeliveryAt(gate.db, "github")).toBeNull();
      const id = DeliveryId.parse(randomUUID());
      await gate.db.transaction((tx) => append(tx, deliveryStream("github", id), [{ type: deliveryRecorded, source: "github", payload: { event: "push", verdict: "no job", jobs: [] } }]));
      expect(await lastDeliveryAt(gate.db, "github"), "a delivery is GitHub's last delivery").toBeInstanceOf(Date);
      expect(await lastDeliveryAt(gate.db, "linear")).toBeNull();
    } finally {
      await gate.end();
      await gateDb.drop();
    }
  });
});
