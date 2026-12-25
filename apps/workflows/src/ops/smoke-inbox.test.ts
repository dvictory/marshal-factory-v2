import { actorOf, boardCard, JOB_LIMITS, type JobId, inboxItemOf, RepoFullName } from "@factory/core";
import { createDatabase, type Database, loadBoardRow, readStream, jobStream, recordIntent, schema, seedRepo } from "@factory/db";
import { migrate } from "@factory/db/migrate";
import { describeDb, freshDatabase, NO_LIMIT, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, expect, setSystemTime, test } from "bun:test";
import { eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { advanceJob } from "../job/advance-job";
import { noJobCrash } from "../job/crash";
import { FIXTURE_DETAIL, smokeInbox } from "./smoke-inbox";
import { NO_LINKS } from "../sources/links";

const OWNER = { actor: actorOf("owner"), role: "owner" } as const;

describeDb("smokeInbox", () => {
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

  const outsideCalls: string[] = [];
  const outside = (name: string) => () => {
    outsideCalls.push(name);
    return Promise.reject(new Error("the fixture must not reach the queue or GitHub"));
  };
  const advance = (job: JobId) =>
    advanceJob(
      {
        db: pg.db,
        runId: "trn-fixture",
        tasks: { start: outside("start"), status: outside("status"), cancel: outside("cancel") },
        maxRunning: NO_LIMIT,
        keptSandboxMs: JOB_LIMITS.keptSandboxMs,
        llmSettleMs: 0,
        sandboxes: { terminate: outside("terminate") },
        deliverControl: outside("deliverControl"),
        stopCommand: outside("stopCommand"),
        followTurn: outside("followTurn"),
        publicUrl: async () => null,
        prReader: outside("prReader"),
        links: NO_LINKS,
        crash: noJobCrash,
        clock: () => new Date(),
        sleep: async () => {},
        log: () => {},
      },
      { job },
    );

  test("the fixture is one revert_failed inbox item that the reactor leaves alone", async () => {
    const { job } = await smokeInbox(pg.db, { repo: RepoFullName.parse("acme/web"), number: 999_999 });
    const card = boardCard((await loadBoardRow(pg.db, job))!);
    expect(card.attention).toEqual({ kind: "revert_failed", reason: FIXTURE_DETAIL, retried: false });
    expect(inboxItemOf(card, new Date())?.kind).toBe("revert_failed");

    const before = await readStream(pg.db, jobStream(job));
    expect(await advance(job)).toMatchObject({ waiting: "settled" });
    expect(await readStream(pg.db, jobStream(job)), "the reactor wrote nothing").toEqual(before);
  });

  test("the fixture's merge has no sha, so a Retry revert on it reaches neither GitHub nor the queue, even when its number is a real PR", async () => {
    outsideCalls.length = 0;
    const { job } = await smokeInbox(pg.db, { repo: RepoFullName.parse("acme/web"), number: 1 });
    const [merge] = await pg.db.select().from(schema.merges).where(eq(schema.merges.job, job));
    expect(merge).toMatchObject({ number: 1, sha: null, via: "factory", watchState: "revert_failed" });

    expect(await recordIntent(pg.db, OWNER, job, { kind: "retry_revert", requestId: randomUUID() })).toMatchObject({ ok: true });
    const before = await readStream(pg.db, jobStream(job));
    await advance(job);
    expect(outsideCalls, "no outside call").toEqual([]);
    expect(await readStream(pg.db, jobStream(job)), "the reactor wrote nothing").toEqual(before);
    expect(boardCard((await loadBoardRow(pg.db, job))!).attention, "the card stays at reverting for good").toEqual({ kind: "reverting" });
  });

  test("the fixture moves to merged when the workflow host's clock runs behind the database's", async () => {
    setSystemTime(new Date(Date.now() - 60_000));
    try {
      const { job } = await smokeInbox(pg.db, { repo: RepoFullName.parse("acme/web"), number: 999_999 });
      expect((await loadBoardRow(pg.db, job))?.stage).toBe("merged");
    } finally {
      setSystemTime();
    }
  });
});
