import { EFFECT_RETRY, JOB_LIMITS, RepoFullName, SandboxId, SnapshotId, commentEffectId, type Effect, lostRunError } from "@factory/core";
import { type Claimed, claimJob, createDatabase, type Database, loadBoardRow, loadJobProgress, loadPrHandoff, loadTurnProgress, readStream, recordPrResult, recordTurnFact, seedRepo, startEffect, type TurnFact } from "@factory/db";
import { migrate } from "@factory/db/migrate";
import { prReader } from "@factory/github";
import { describeDb, FakeGitHub, freshDatabase, NO_LIMIT, started, type Started, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { advanceJob } from "./advance-job";
import { noJobCrash } from "./crash";
import type { JobDeps } from "./deps";
import { sourceLinks } from "../sources/links";

const HEAD = "d".repeat(40);
const sandboxId = SandboxId.parse("sbx-giveup1");
const repo = RepoFullName.parse("acme/web");
const MINUTE = 60_000;

describeDb("an effect that keeps failing gives up (#123)", () => {
  let database: TestDatabase;
  let pg: Database;
  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 8);
    await seedRepo(pg.db, repo);
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  const attached: TurnFact[] = [
    { kind: "sandbox_reserved", name: "fx-giveup", recipeHash: null, baseBranch: "main" },
    { kind: "sandbox_attached", name: "fx-giveup", sandboxId, snapshotId: SnapshotId.parse("snp-giveup1"), credential: "proxy" },
    { kind: "workspace_prepared", path: "/workspace/giveup", baseSha: "e".repeat(40), mode: "clone" },
    { kind: "turn_started", runId: "trn-turn", sandboxId, deadline: new Date(Date.now() + 3_600_000), credential: "proxy" },
    { kind: "turn_ended", outcome: "done", lastSeq: 0, costUsd: null },
    { kind: "pr_dispatched", requestSeq: null, runId: "trn-pr-1", generation: 1 },
  ];

  /** A job with an open PR #1 whose CI passed, so the reactor decides a handover and comments on the PR. */
  async function prJob(github: FakeGitHub): Promise<Started<Claimed>> {
    const c = await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Create hello.txt", repo, claimedBy: "owner" }, NO_LIMIT).then(started);
    for (const fact of attached) expect(await recordTurnFact(pg.db, await loadTurnProgress(pg.db, c.turn), fact)).toBe("recorded");
    await recordPrResult(pg.db, await loadPrHandoff(pg.db, { job: c.job, attempt: c.attempt, turn: c.turn, requestSeq: null }), { kind: "opened", number: 1, url: "https://github.com/acme/web/pull/1", headSha: HEAD }, "trn-pr-1");
    github.seedRepo(repo, { "README.md": "hi\n" });
    github.refs.set(`${repo}#factory/pr-1`, HEAD);
    github.pulls.push({ repo, number: 1, head: "factory/pr-1", base: "main", title: "t", body: "", state: "open", merged: null, draft: false, mergeable: true, author: github.bot.name });
    github.checkRuns.set(HEAD, [{ id: 3, name: "test", status: "completed", conclusion: "success", app: "github-actions" }]);
    return c;
  }

  let now = new Date();
  const deps = (github: FakeGitHub, runId: string, upsertComment?: () => Promise<never>): JobDeps => {
    const reader = () => {
      const real = prReader({ appId: github.appId, privateKey: github.privateKey }, github.fetch);
      return upsertComment ? new Proxy(real, { get: (t, k, r) => (k === "upsertComment" ? upsertComment : Reflect.get(t, k, r)) }) : real;
    };
    return {
      db: pg.db,
      runId,
      tasks: { start: async () => ({ runId: "trn-x" }), status: async () => "succeeded", cancel: async () => "canceled" },
      maxRunning: NO_LIMIT,
      keptSandboxMs: JOB_LIMITS.keptSandboxMs,
      llmSettleMs: 0,
      sandboxes: { terminate: async () => {} },
      deliverControl: async () => {},
      stopCommand: async () => {},
      followTurn: async () => {},
      publicUrl: async () => null,
      prReader: async () => reader(),
      links: sourceLinks(pg.db, { github: async () => reader(), linear: async () => null }),
      crash: noJobCrash,
      clock: () => now,
      sleep: async () => {},
      log: () => {},
    };
  };
  const jobFacts = async (c: Started<Claimed>, type: string) => (await readStream(pg.db, `job:${c.job}`)).filter((e) => e.type === type).map((e) => e.payload as Record<string, unknown>);

  test("a comment whose perform throws a TypeError fails with backoff, gives up after its attempts, and shows on the job", async () => {
    const github = new FakeGitHub();
    const c = await prJob(github);
    now = new Date();
    for (let run = 1; run <= 10; run++) {
      await advanceJob(deps(github, `trn-advance-${run}`, async () => Promise.reject(new TypeError("boom: a bug in the comment path"))), { job: c.job });
      now = new Date(now.getTime() + 20 * MINUTE);
    }
    const starts = (await jobFacts(c, "effect.started")).map((e) => e.attempt);
    const failed = await jobFacts(c, "effect.failed");
    expect(starts, "the bug costs the effect's attempts and no more").toEqual([1, 2, 3, 4, 5, 6]);
    expect(failed.map((f) => f.next_at === null)).toEqual([false, false, false, false, false, true]);
    expect(failed[0]?.error).toBe("TypeError: boom: a bug in the comment path");
    expect(await jobFacts(c, "reactor.failed")).toMatchObject([{ step: "pr_comment", n: EFFECT_RETRY.attempts, retry_at: null }]);
    expect((await loadBoardRow(pg.db, c.job))?.reactorFailure).toMatchObject({ running: null, gaveUp: { step: "pr_comment", retryAt: null } });
  }, 120_000);

  test("an effect whose last attempt's run was lost past its lease gives up instead of a seventh takeover", async () => {
    const github = new FakeGitHub();
    const c = await prJob(github);
    const p = await loadJobProgress(pg.db, c.job, NO_LIMIT);
    const effect: Effect = { op: "pr_comment", id: commentEffectId(c.job, 1, "stopped"), number: 1, event: "stopped", cause: "stopped" };
    const long = new Date(Date.now() - 60 * MINUTE);
    expect(await startEffect(pg.db, p, effect, EFFECT_RETRY.attempts, "trn-lost", long)).toBe("recorded");
    now = new Date();
    await advanceJob(deps(github, "trn-advance"), { job: c.job });
    expect((await jobFacts(c, "effect.started")).filter((e) => e.effect_id === effect.id).map((e) => e.attempt)).toEqual([EFFECT_RETRY.attempts]);
    expect((await jobFacts(c, "effect.failed")).filter((e) => e.effect_id === effect.id)).toMatchObject([{ attempt: EFFECT_RETRY.attempts, next_at: null, error: lostRunError("trn-lost", EFFECT_RETRY.attempts) }]);
    expect(await jobFacts(c, "reactor.failed")).toMatchObject([{ step: "pr_comment", retry_at: null }]);
  }, 60_000);
});
