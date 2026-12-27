import { principalOf, RepoFullName, type RunStatus, SandboxId, SnapshotId, type TaskStarter, TurnId } from "@factory/core";
import { claimJob, createDatabase, type Database, loadPrHandoff, loadTurnProgress, readStream, recordPrResult, recordTurnFact, schema, seedRepo, submitIntent, type TurnFact } from "@factory/db";
import { migrate } from "@factory/db/migrate";
import { seatMember } from "@factory/db/testing";
import type { PrFailure } from "@factory/events";
import { describeDb, freshDatabase, type TestDatabase, NO_LIMIT, started } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { retryPr } from "./retry-pr";

const OWNER = principalOf({ id: "owner1", githubLogin: "octocat" }, "owner");

function renderLike(): TaskStarter & { keys: string[] } {
  const runs = new Map<string, string>();
  const keys: string[] = [];
  return {
    keys,
    async start(_task, _args, key) {
      keys.push(key);
      await Bun.sleep(5);
      if (!runs.has(key)) runs.set(key, `trn-${runs.size + 1}`);
      return { runId: runs.get(key)! };
    },
    status: async (runId): Promise<RunStatus> => ([...runs.values()].includes(runId) ? "running" : "succeeded"),
    cancel: async () => "canceled" as const,
  };
}

describeDb("Retry PR", () => {
  let database: TestDatabase;
  let pg: Database;
  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 6);
    await seedRepo(pg.db, RepoFullName.parse("acme/web"));
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  const sandboxId = SandboxId.parse("sbx-retry");
  async function failedPr(reason: PrFailure) {
    const claimed = await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Create hello.txt", repo: RepoFullName.parse("acme/web"), claimedBy: "owner" }, NO_LIMIT).then(started);
    for (const fact of [
      { kind: "sandbox_reserved", name: "fx-retry", recipeHash: null, baseBranch: "main" },
      { kind: "sandbox_attached", name: "fx-retry", sandboxId, snapshotId: SnapshotId.parse("snp-retry"), credential: "proxy" },
      { kind: "workspace_prepared", path: "/workspace/retry", baseSha: "e".repeat(40), mode: "clone" },
      { kind: "turn_started", runId: "trn-turn", sandboxId, deadline: new Date("2026-11-26T18:00:00Z"), credential: "proxy" },
      { kind: "turn_ended", outcome: "done", lastSeq: 0, costUsd: null },
      { kind: "pr_dispatched", requestSeq: null, runId: "trn-pr-1", generation: 1 },
    ] satisfies TurnFact[]) {
      expect(await recordTurnFact(pg.db, await loadTurnProgress(pg.db, claimed.turn), fact)).toBe("recorded");
    }
    const handoff = await loadPrHandoff(pg.db, { job: claimed.job, attempt: claimed.attempt, turn: claimed.turn, requestSeq: null });
    await recordPrResult(pg.db, handoff, { kind: "failed", reason, detail: "from the test" }, "trn-pr-1");
    return claimed;
  }
  const dispatches = async (job: string) => (await readStream(pg.db, `attempt:${job}#1`)).filter((e) => e.type === "pr.dispatched").map((e) => (e.payload as { generation?: number }).generation ?? 1);

  test.each<PrFailure>(["github_files", "secret_in_changes", "truncated", "scratch_workspace", "no_changes"])("retryPr refuses a non-retriable reason: %s", async (reason) => {
    const claimed = await failedPr(reason);
    const tasks = renderLike();
    expect(await retryPr({ db: pg.db, tasks: async () => tasks }, claimed.turn, OWNER)).toMatchObject({ kind: "refused", reason: expect.stringMatching(/^A retry cannot fix this\./) });
    expect(tasks.keys).toEqual([]);
    expect(await dispatches(claimed.job)).toEqual([1]);
  });

  test("retryPr refuses a turn id that was never requested instead of throwing", async () => {
    const tasks = renderLike();
    expect(await retryPr({ db: pg.db, tasks: async () => tasks }, TurnId.parse(`turn_${"f".repeat(24)}`), OWNER)).toEqual({ kind: "refused", reason: "This job has no such turn." });
    expect(tasks.keys).toEqual([]);
  });

  test("retryPr refuses a turn that a later turn of the attempt replaced", async () => {
    const claimed = await failedPr("not_installed");
    await pg.db.insert(schema.turns).values({ id: TurnId.parse(`turn_${"e".repeat(24)}`), job: claimed.job, attempt: 1, n: 2, kind: "answer", prompt: "go on", state: "pending", requestedAt: new Date() });
    const tasks = renderLike();
    expect(await retryPr({ db: pg.db, tasks: async () => tasks }, claimed.turn, OWNER)).toMatchObject({ kind: "refused" });
    expect(tasks.keys).toEqual([]);
  });

  test("Retry PR records one intent per press and kicks the reactor, starting no openPr itself", async () => {
    const claimed = await failedPr("not_installed");
    const tasks = renderLike();
    const deps = { db: pg.db, tasks: async () => tasks };
    expect(await Promise.all([retryPr(deps, claimed.turn, OWNER), retryPr(deps, claimed.turn, OWNER)])).toEqual([{ kind: "retrying" }, { kind: "retrying" }]);
    const intents = (await readStream(pg.db, `job:${claimed.job}`)).filter((e) => e.type === "pr_retry.requested").map((e) => e.payload as { turn_id: string; by: string; request_id: string });
    expect(intents.map(({ turn_id, by }) => ({ turn_id, by }))).toEqual([
      { turn_id: claimed.turn, by: "user:owner1" },
      { turn_id: claimed.turn, by: "user:owner1" },
    ]);
    expect(new Set(tasks.keys)).toEqual(new Set(intents.map((i) => `advanceJob:${claimed.job}:intent:${i.request_id}`)));
    expect(await dispatches(claimed.job)).toEqual([1]);
  });

  test("retryPr while another person holds the job says so, records nothing and starts nothing", async () => {
    const claimed = await failedPr("not_installed");
    const member = principalOf({ id: "member1", githubLogin: "hubot" }, "member");
    await seatMember(pg.db, member.actor);
    expect(await submitIntent(pg.db, async () => renderLike(), member, claimed.job, { kind: "take_over", displaces: null, requestId: randomUUID() })).toMatchObject({ ok: true });
    const tasks = renderLike();
    expect(await retryPr({ db: pg.db, tasks: async () => tasks }, claimed.turn, OWNER)).toEqual({ kind: "refused", reason: "member1 has taken over this job. Only they can do this until they hand it back." });
    expect((await readStream(pg.db, `job:${claimed.job}`)).filter((e) => e.type === "pr_retry.requested")).toEqual([]);
    expect(tasks.keys).toEqual([]);
  });

  test("Retry PR still records the intent when the queue is unreachable, so the wake row carries it", async () => {
    const claimed = await failedPr("not_installed");
    expect(await retryPr({ db: pg.db, tasks: () => Promise.reject(new Error("the queue is down")) }, claimed.turn, OWNER)).toEqual({ kind: "retrying" });
    expect((await readStream(pg.db, `job:${claimed.job}`)).filter((e) => e.type === "pr_retry.requested")).toHaveLength(1);
  });
});
