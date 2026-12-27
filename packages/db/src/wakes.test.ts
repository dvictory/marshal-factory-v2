import { type JobId, RepoFullName, SandboxId, SnapshotId, type TurnId } from "@factory/core";
import { describeDb, freshDatabase, type TestDatabase, NO_LIMIT, started } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { claimJob } from "./jobs";
import { loadJobProgress } from "./job-progress";
import { migrate } from "./migrate";
import { createDatabase, type Database } from "./pool";
import { seedRepo } from "./repos";
import { jobWakes } from "./schema";
import { loadTurnProgress, recordTurnFact, type TurnFact } from "./turns";
import { dueWakes, scheduleWake } from "./wakes";

const sandboxId = SandboxId.parse("sbx-wake1");

describeDb("job_wakes on Postgres", () => {
  let database: TestDatabase;
  let pg: Database;

  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 4);
    await seedRepo(pg.db, RepoFullName.parse("acme/web"));
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  async function runningTurn(): Promise<{ job: JobId; turn: TurnId }> {
    const c = await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Wake me", repo: RepoFullName.parse("acme/web"), claimedBy: "owner" }, NO_LIMIT).then(started);
    for (const fact of [
      { kind: "sandbox_reserved", name: "fx-wake", recipeHash: null, baseBranch: "main" },
      { kind: "sandbox_attached", name: "fx-wake", sandboxId, snapshotId: SnapshotId.parse("snp-wake1"), credential: "proxy" },
      { kind: "workspace_prepared", path: "/workspace/wake", baseSha: "c".repeat(40), mode: "clone" },
      { kind: "turn_started", runId: "trn-1", sandboxId, deadline: new Date(Date.now() + 60_000), credential: "proxy" },
    ] satisfies TurnFact[]) {
      expect(await recordTurnFact(pg.db, await loadTurnProgress(pg.db, c.turn), fact)).toBe("recorded");
    }
    return c;
  }

  const wakeRow = async (job: JobId) => (await pg.db.select().from(jobWakes).where(eq(jobWakes.job, job)))[0];

  test("scheduleWake returns moved when a turn_ended on the attempt stream woke the job after the load", async () => {
    const { job, turn } = await runningTurn();
    const loaded = await loadJobProgress(pg.db, job, NO_LIMIT);
    expect(loaded.live?.state).toBe("running");
    await recordTurnFact(pg.db, await loadTurnProgress(pg.db, turn), { kind: "turn_ended", outcome: "done", lastSeq: 0, costUsd: null });
    expect((await loadJobProgress(pg.db, job, NO_LIMIT)).job.version, "a done turn moves no stage, so the job stream did not move").toBe(loaded.job.version);

    expect(await scheduleWake(pg.db, loaded, null)).toBe("moved");
    expect((await wakeRow(job))?.wakeAt, "the turn's wake is still due").not.toBeNull();

    expect(await scheduleWake(pg.db, await loadJobProgress(pg.db, job, NO_LIMIT), null)).toBe("settled");
    expect((await wakeRow(job))?.wakeAt).toBeNull();
  });

  test("scheduleWake creates the row on a job no fact has woken yet, and a second exit on the same load moves", async () => {
    const { job } = await runningTurn();
    await pg.db.delete(jobWakes).where(eq(jobWakes.job, job));
    const loaded = await loadJobProgress(pg.db, job, NO_LIMIT);
    expect(loaded.wake.version).toBe(0);
    const at = new Date("2026-11-29T10:00:00Z");
    expect(await scheduleWake(pg.db, loaded, at)).toBe("settled");
    expect(await wakeRow(job)).toEqual({ job, wakeAt: at, hintedAt: null, kickedAt: null, slotWantedAt: null, version: 1 });
    expect(await scheduleWake(pg.db, loaded, null)).toBe("moved");
  });

  test("dueWakes orders by wake_at, honors the limit, and marks what it returns kicked", async () => {
    const at = (minute: number) => new Date(Date.UTC(2001, 0, 1, 0, minute));
    const [a, b, c, d] = await Promise.all([runningTurn(), runningTurn(), runningTurn(), runningTurn()]).then((all) => all.map((t) => t.job));
    for (const [job, wakeAt] of [[a, at(3)], [b, at(1)], [c, at(2)], [d, null]] as const) {
      await pg.db.update(jobWakes).set({ wakeAt }).where(eq(jobWakes.job, job!));
    }
    expect(await dueWakes(pg.db, at(0), 10)).toEqual([]);
    expect(await dueWakes(pg.db, at(5), 2)).toEqual([{ job: b!, wakeAt: at(1) }, { job: c!, wakeAt: at(2) }]);
    expect((await wakeRow(b!))?.kickedAt).toEqual(at(5));
    expect((await wakeRow(a!))?.kickedAt).toBeNull();
    const third = await dueWakes(pg.db, at(6), 3);
    expect(third[0], "a wake never kicked goes before the two kicked a minute ago").toEqual({ job: a!, wakeAt: at(3) });
    expect(third.slice(1).map((w) => w.job).sort()).toEqual([b!, c!].sort());
  });

  test("38 wakes that stay due cannot hide a healthy wake from the next tick", async () => {
    const now = new Date(Date.UTC(1990, 0, 10));
    const minutes = (n: number) => new Date(now.getTime() + n * 60_000);
    const stuck = await Promise.all(Array.from({ length: 38 }, () => runningTurn())).then((all) => all.map((t) => t.job));
    for (const job of stuck) await pg.db.update(jobWakes).set({ wakeAt: new Date(now.getTime() - 3 * 24 * 3_600_000) }).where(eq(jobWakes.job, job));
    const { job: healthy } = await runningTurn();
    await pg.db.update(jobWakes).set({ wakeAt: minutes(-1) }).where(eq(jobWakes.job, healthy));

    const first = await dueWakes(pg.db, now, 38);
    expect(first.map((w) => w.job).sort(), "the oldest wakes go first").toEqual([...stuck].sort());
    const second = await dueWakes(pg.db, minutes(1), 38);
    expect(second[0]?.job, "the next tick kicks the healthy job before any it kicked a minute ago").toBe(healthy);
    expect(second).toHaveLength(38);
  }, 60_000);

  test("scheduleWake keeps a queued job's slot place unless the run says it waits on something else", async () => {
    const { job } = await runningTurn();
    const slotAt = async () => (await wakeRow(job))?.slotWantedAt ?? null;
    expect(await scheduleWake(pg.db, await loadJobProgress(pg.db, job, NO_LIMIT), new Date(), { slot: true })).toBe("settled");
    const queued = await slotAt();
    expect(queued).not.toBeNull();
    expect(await scheduleWake(pg.db, await loadJobProgress(pg.db, job, NO_LIMIT), new Date()), "the step budget's wake decides nothing about slots").toBe("settled");
    expect(await slotAt()).toEqual(queued);
    expect(await scheduleWake(pg.db, await loadJobProgress(pg.db, job, NO_LIMIT), new Date(), { slot: true }), "a second slot wait keeps its first place").toBe("settled");
    expect(await slotAt()).toEqual(queued);
    expect(await scheduleWake(pg.db, await loadJobProgress(pg.db, job, NO_LIMIT), null, { slot: false })).toBe("settled");
    expect(await slotAt()).toBeNull();
  });

  test("a claim that finds no slot leaves its job due, so a lost first kick is not lost", async () => {
    const queued = await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "No slot", repo: RepoFullName.parse("acme/web"), claimedBy: "owner" }, 0);
    expect(queued.turn).toBeNull();
    expect((await wakeRow(queued.job))?.wakeAt).not.toBeNull();
    expect((await dueWakes(pg.db, new Date(Date.now() + 1_000), 1_000)).map((w) => w.job)).toContain(queued.job);
  });
});
