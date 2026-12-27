import { actorOf, boardCard, inboxItemOf, REACTOR_BACKOFF, RepoFullName, type RunStatus, SandboxId, SnapshotId, type TaskStarter, type TurnId } from "@factory/core";
import { type Claimed, claimJob, createDatabase, type Database, dispatchTurn, loadBoardRow, loadTurnProgress, readStream, recordIntent, recordTurnFact, schema, seedRepo, type TurnFact } from "@factory/db";
import { migrate } from "@factory/db/migrate";
import { describeDb, freshDatabase, NO_LIMIT, started, type Started, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { advanceJob, MAX_STEPS_PER_RUN } from "./advance-job";
import { noJobCrash } from "./crash";
import type { JobDeps } from "./deps";
import { sourceLinks } from "../sources/links";

const OWNER = { actor: actorOf("owner"), role: "owner" } as const;
const sandboxId = SandboxId.parse("sbx-failing1");
const MINUTE = 60_000;

function render(status: RunStatus): TaskStarter {
  const runs = new Map<string, string>();
  return {
    start: async (_task, _args, key) => {
      if (!runs.has(key)) runs.set(key, `trn-${runs.size + 1}`);
      return { runId: runs.get(key)! };
    },
    status: async () => status,
    cancel: async () => "canceled",
  };
}

describeDb("a reactor run that fails", () => {
  let database: TestDatabase;
  let pg: Database;
  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 8);
    await seedRepo(pg.db, RepoFullName.parse("acme/web"));
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  let now = new Date();
  const deps = (over: Partial<JobDeps> = {}): JobDeps => ({
    db: pg.db,
    runId: "trn-reactor",
    tasks: render("running"),
    maxRunning: NO_LIMIT,
    keptSandboxMs: 0,
    llmSettleMs: 0,
    sandboxes: { terminate: async () => {} },
    deliverControl: async () => {},
    stopCommand: async () => {},
    followTurn: async () => {},
    publicUrl: async () => null,
    prReader: async () => null,
    links: sourceLinks(pg.db, { github: async () => null, linear: async () => null }),
    crash: noJobCrash,
    clock: () => now,
    sleep: async () => {},
    log: () => {},
    ...over,
  });

  const claim = () => claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Create hello.txt", repo: RepoFullName.parse("acme/web"), claimedBy: "owner" }, NO_LIMIT).then(started);
  const record = async (turn: TurnId, facts: TurnFact[]) => {
    for (const fact of facts) expect(await recordTurnFact(pg.db, await loadTurnProgress(pg.db, turn), fact)).toBe("recorded");
  };
  const attached: TurnFact[] = [
    { kind: "sandbox_reserved", name: "fx-failing", recipeHash: null, baseBranch: "main" },
    { kind: "sandbox_attached", name: "fx-failing", sandboxId, snapshotId: SnapshotId.parse("snp-failing1"), credential: "proxy" },
    { kind: "workspace_prepared", path: "/workspace/failing", baseSha: "e".repeat(40), mode: "clone" },
    { kind: "turn_started", runId: "trn-turn", sandboxId, deadline: new Date(Date.now() + 3_600_000), credential: "proxy" },
  ];
  const facts = async (c: Started<Claimed>, type: string) => (await readStream(pg.db, `job:${c.job}`)).filter((e) => e.type === type).map((e) => e.payload as Record<string, unknown>);
  const wakeAt = async (c: Started<Claimed>) => (await pg.db.select({ wakeAt: schema.jobWakes.wakeAt }).from(schema.jobWakes).where(eq(schema.jobWakes.job, c.job)))[0]?.wakeAt ?? null;

  test("records reactor.failed once per backoff window, moves its wake to 1, 2, 4 minutes, shows as stuck after three, and clears when a run reaches a wait", async () => {
    const c = await claim();
    await record(c.turn, [...attached, { kind: "turn_ended", outcome: "cancelled", lastSeq: 0, costUsd: null }]);
    let broken = true;
    const d = deps({ sandboxes: { terminate: async () => void (broken && (() => { throw new TypeError("terminate is broken"); })()) } });
    now = new Date();
    const start = now.getTime();

    await expect(advanceJob(d, { job: c.job })).rejects.toThrow("terminate is broken");
    expect((await wakeAt(c))?.getTime(), "the wake waits the first backoff").toBe(start + REACTOR_BACKOFF.firstMs);
    await expect(advanceJob(d, { job: c.job }), "the queue's retry of the same run").rejects.toThrow();
    expect(await facts(c, "reactor.failed"), "a second run in the window counts nothing").toMatchObject([{ step: "release", n: 1, error: "TypeError: terminate is broken" }]);

    for (const [n, waited] of [[2, 1], [3, 2], [4, 4]] as const) {
      now = new Date(now.getTime() + waited * MINUTE);
      await expect(advanceJob(d, { job: c.job })).rejects.toThrow();
      expect((await facts(c, "reactor.failed")).at(-1)).toMatchObject({ n, retry_at: new Date(now.getTime() + 2 ** (n - 1) * MINUTE).toISOString() });
      expect((await wakeAt(c))?.getTime()).toBe(now.getTime() + 2 ** (n - 1) * MINUTE);
    }

    const card = boardCard((await loadBoardRow(pg.db, c.job))!, now);
    expect(card.attention).toMatchObject({ kind: "stuck", text: "The factory keeps failing to advance this job: TypeError: terminate is broken", gaveUp: false });
    expect(inboxItemOf(card, now)?.kind).toBe("stuck");

    broken = false;
    now = new Date(now.getTime() + 8 * MINUTE);
    expect(await advanceJob(d, { job: c.job })).toMatchObject({ waiting: "settled" });
    expect(await facts(c, "reactor.recovered")).toMatchObject([{ n: 4 }]);
    expect((await loadBoardRow(pg.db, c.job))?.reactorFailure, "the board forgets the failure").toEqual({ running: null, gaveUp: null });
    expect(await wakeAt(c)).toBeNull();
  }, 30_000);

  test("the backoff stops growing at an hour", async () => {
    const c = await claim();
    await record(c.turn, [...attached, { kind: "turn_ended", outcome: "cancelled", lastSeq: 0, costUsd: null }]);
    const d = deps({ sandboxes: { terminate: async () => Promise.reject(new Error("409 Conflict")) } });
    now = new Date();
    const waits: number[] = [];
    for (let run = 0; run < 7; run++) {
      await expect(advanceJob(d, { job: c.job })).rejects.toThrow("409 Conflict");
      const next = (await wakeAt(c))!;
      waits.push((next.getTime() - now.getTime()) / MINUTE);
      now = next;
    }
    expect(waits).toEqual([1, 2, 4, 8, 16, 32, 60]);
    expect((await facts(c, "reactor.failed")).map((f) => f.n)).toEqual([1, 2, 3, 4, 5, 6, 7]);
  }, 30_000);

  test(`a run that uses its ${MAX_STEPS_PER_RUN} steps yields with its wake due now, and the next run goes on`, async () => {
    const c = await claim();
    const tasks = render("running");
    await dispatchTurn(pg.db, tasks, c.turn);
    await record(c.turn, attached);
    for (let i = 0; i <= MAX_STEPS_PER_RUN; i++) expect(await recordIntent(pg.db, OWNER, c.job, { kind: "steer", text: `Steer ${i}.`, requestId: randomUUID() })).toMatchObject({ ok: true });
    const delivered: string[] = [];
    const d = deps({ tasks, deliverControl: async (_sandbox, _turn, message) => void delivered.push(message.type) });
    const queuedAt = new Date("2026-12-01T10:00:00Z");
    await pg.db.update(schema.jobWakes).set({ slotWantedAt: queuedAt }).where(eq(schema.jobWakes.job, c.job));
    now = new Date();
    expect(await advanceJob(d, { job: c.job })).toMatchObject({ waiting: "budget", steps: MAX_STEPS_PER_RUN });
    expect((await pg.db.select({ at: schema.jobWakes.slotWantedAt }).from(schema.jobWakes).where(eq(schema.jobWakes.job, c.job)))[0]?.at, "a follow-up keeps its slot place across the yield").toEqual(queuedAt);
    expect(delivered).toHaveLength(MAX_STEPS_PER_RUN);
    expect((await wakeAt(c))?.getTime(), "reconcile kicks it on its next tick").toBe(now.getTime());
    expect(await facts(c, "reactor.failed")).toEqual([]);
    expect(await advanceJob(d, { job: c.job })).toMatchObject({ waiting: "turn" });
    expect(delivered).toHaveLength(MAX_STEPS_PER_RUN + 1);
  }, 30_000);
});
