import { attemptBranch, RepoFullName } from "@factory/core";
import { EVENT_SPECS, parseLine } from "@factory/events";
import { describeDb, freshDatabase, type TestDatabase, NO_LIMIT, started } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { readJobFeed } from "./feed";
import { claimJob, jobKeyOf } from "./jobs";
import { migrate } from "./migrate";
import { createDatabase, type Database } from "./pool";
import { readJob } from "./read";
import { seedRepo } from "./repos";
import { moveStage } from "./stage";
import { appendTurnLines } from "./turn-log";
import { loadTurnProgress, recordTurnFact } from "./turns";
import { moveStageNow } from "./testing";

const FIXTURE = fileURLToPath(new URL("../../testing/fixtures/acp/claude-0.110.1-turn.events.jsonl", import.meta.url));
const TURN_LINES = readFileSync(FIXTURE, "utf8").trim().split("\n").map(parseLine);
const repo = RepoFullName.parse("acme/web");

describeDb("the job feed on Postgres", () => {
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

  async function recordedTurn() {
    const c = await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Create hello.txt", repo, claimedBy: "owner" }, NO_LIMIT).then(started);
    await recordTurnFact(pg.db, await loadTurnProgress(pg.db, c.turn), { kind: "sandbox_reserved", name: "fx-test", recipeHash: null, baseBranch: "main" });
    await pg.db.transaction(async (tx) => {
      await appendTurnLines(tx, { job: c.job, turn: c.turn }, TURN_LINES);
      await moveStage(tx, c.job, { stage: "implementing", at: new Date(Date.now() + 1_000), eventId: `report:${c.turn}:9`, branch: attemptBranch(jobKeyOf(c.job), c.attempt) });
    });
    return c;
  }

  test("every stored row comes back once, in order, parsed against its spec, internal facts included", async () => {
    const c = await recordedTurn();
    const rows = await readJob(pg.db, c.job, undefined, 1_000);
    const { events, cursor } = await readJobFeed(pg.db, c.job);
    expect(events.map((e) => e.event.type)).toEqual(rows.map((r) => r.type) as never);
    expect(events.map((e) => e.event.type)).toContain("sandbox.reserved");
    expect(cursor).toEqual({ tx: rows.at(-1)!.tx, seq: rows.at(-1)!.seq });
    for (const e of events) {
      const spec = EVENT_SPECS.find((s) => s.type === e.event.type)!;
      expect(spec.payload.parse(e.event.payload), e.event.type).toEqual(e.event.payload as never);
    }
    const turnRows = events.filter((e) => e.stream === "turn");
    expect(turnRows.map((e) => e.streamVersion)).toEqual(TURN_LINES.map((l) => l.seq));
    const jobOrAttemptLevel = new Set(["job.claimed", "attempt.started", "sandbox.reserved", "job.stage_changed"]);
    for (const e of events) expect(e.turn, e.event.type).toBe(jobOrAttemptLevel.has(e.event.type) ? null : c.turn);
    for (const e of events) expect(e.attempt, `${e.stream} ${e.event.type}`).toBe(e.stream === "attempt" ? c.attempt : null);
  });

  test("pages resume after their cursor with nothing twice and nothing skipped", async () => {
    const c = await recordedTurn();
    const all = (await readJobFeed(pg.db, c.job)).events.map((e) => e.cursor);
    const seen: string[] = [];
    let page = await readJobFeed(pg.db, c.job, undefined, 7);
    while (page.events.length > 0) {
      seen.push(...page.events.map((e) => e.cursor));
      page = await readJobFeed(pg.db, c.job, page.cursor, 7);
    }
    expect(seen).toEqual(all);
    expect(all.length).toBeGreaterThan(20);
  });

  test("a row this build cannot parse reads as an unreadable notice in its place, and the feed reads on past it", async () => {
    const c = await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "t", repo, claimedBy: "owner" }, NO_LIMIT).then(started);
    const stream = `job:${c.job}`;
    await pg.db.execute(sql`insert into events (stream, stream_version, job, type, version, source, payload) values (${stream}, 2, ${c.job}, 'job.renamed', 1, 'test', '{}')`);
    await pg.db.execute(sql`insert into events (stream, stream_version, job, type, version, source, payload) values (${stream}, 3, ${c.job}, 'job.stage_changed', 1, 'test', '{"from":"queued"}')`);
    await pg.db.transaction((tx) => moveStageNow(tx, c.job, { stage: "implementing", eventId: `test:${randomUUID()}`, branch: attemptBranch(jobKeyOf(c.job), c.attempt) }));
    const rows = await readJob(pg.db, c.job, undefined, 1_000);

    const { events, cursor } = await readJobFeed(pg.db, c.job);

    expect(events.map((e) => e.event.type)).toEqual(["job.claimed", "attempt.started", "turn.requested", "feed.unreadable", "feed.unreadable", "job.stage_changed"] as never);
    expect(events[3]).toMatchObject({ stream: "job", streamVersion: 2, event: { payload: { type: "job.renamed", stream, reason: expect.stringContaining("no spec") } } });
    expect(events[4]).toMatchObject({ stream: "job", streamVersion: 3, event: { payload: { type: "job.stage_changed", stream, reason: expect.stringContaining("to") } } });
    expect(cursor).toEqual({ tx: rows.at(-1)!.tx, seq: rows.at(-1)!.seq });
  });
});
