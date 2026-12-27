import { actorOf, attemptBranch, AttemptNumber, JOB_LIMITS, RepoFullName, SandboxId, SnapshotId } from "@factory/core";
import { type Claimed, claimJob, createDatabase, type Database, loadPrHandoff, loadTurnProgress, readStream, recordIntent, recordPrHead, recordPrResult, recordTurnFact, schema, type TurnFact } from "@factory/db";
import { migrate } from "@factory/db/migrate";
import { prReader, supersededMarker } from "@factory/github";
import { describeDb, FakeGitHub, freshDatabase, NO_LIMIT, started, type Started, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { advanceJob } from "./advance-job";
import { noJobCrash } from "./crash";
import type { JobDeps } from "./deps";
import { sourceLinks } from "../sources/links";

const OWNER = { actor: actorOf("owner"), role: "owner" } as const;
const HEAD = "d".repeat(40);
const sandboxId = SandboxId.parse("sbx-retry1");
const repo = RepoFullName.parse("acme/web");

class Crashed extends Error {}

describeDb("Retry job through the reactor", () => {
  let database: TestDatabase;
  let pg: Database;
  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 8);
    await pg.db.insert(schema.repos).values({ fullName: repo, autonomy: "trial" });
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  const attached: TurnFact[] = [
    { kind: "sandbox_reserved", name: "fx-retry", recipeHash: null, baseBranch: "main" },
    { kind: "sandbox_attached", name: "fx-retry", sandboxId, snapshotId: SnapshotId.parse("snp-retry1"), credential: "proxy" },
    { kind: "workspace_prepared", path: "/workspace/retry", baseSha: "e".repeat(40), mode: "clone" },
    { kind: "turn_started", runId: "trn-turn", sandboxId, deadline: new Date(Date.now() + 3_600_000), credential: "proxy" },
    { kind: "turn_ended", outcome: "done", lastSeq: 0, costUsd: 1.5 },
    { kind: "pr_dispatched", requestSeq: null, runId: "trn-pr-1", generation: 1 },
  ];

  async function stoppedWithPr(pr: "recorded" | "opened_unrecorded" | "never_opened" = "recorded") {
    const unrecorded = pr !== "recorded";
    const c: Started<Claimed> = await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Create hello.txt", repo, claimedBy: "owner" }, NO_LIMIT).then(started);
    for (const fact of attached) expect(await recordTurnFact(pg.db, await loadTurnProgress(pg.db, c.turn), fact)).toBe("recorded");
    const handoff = await loadPrHandoff(pg.db, { job: c.job, attempt: c.attempt, turn: c.turn, requestSeq: null });
    const branch = unrecorded ? attemptBranch((await jobRow(c)).key, 1) : "factory/pr-1";
    if (unrecorded) await recordPrHead(pg.db, handoff, HEAD);
    else await recordPrResult(pg.db, handoff, { kind: "opened", number: 1, url: "https://github.com/acme/web/pull/1", headSha: HEAD }, "trn-pr-1");
    const github = new FakeGitHub();
    github.seedRepo(repo, { "README.md": "hi\n" });
    github.refs.set(`${repo}#${branch}`, HEAD);
    if (pr !== "never_opened") github.pulls.push({ repo, number: 1, head: branch, base: "main", title: "Create hello.txt", body: "", state: "open", merged: null, draft: false, mergeable: true, author: github.bot.name });
    const starts: string[] = [];
    const deps: JobDeps = {
      db: pg.db,
      runId: "trn-advance-1",
      tasks: { start: async (_task, _args, key) => (starts.push(key), { runId: `trn-${starts.length}` }), status: async (runId) => (unrecorded && runId === "trn-pr-1" ? "failed" : "running"), cancel: async () => "canceled" },
      maxRunning: NO_LIMIT,
      keptSandboxMs: JOB_LIMITS.keptSandboxMs,
      llmSettleMs: 0,
      sandboxes: { terminate: async () => {} },
      deliverControl: async () => {},
      stopCommand: async () => {},
      followTurn: async () => {},
      publicUrl: async () => null,
      prReader: async () => prReader({ appId: github.appId, privateKey: github.privateKey }, github.fetch),
      links: sourceLinks(pg.db, { github: async () => prReader({ appId: github.appId, privateKey: github.privateKey }, github.fetch), linear: async () => null }),
      crash: noJobCrash,
      clock: () => new Date(),
      sleep: async () => {},
      log: () => {},
    };
    expect(await recordIntent(pg.db, OWNER, c.job, { kind: "stop", requestId: randomUUID(), reason: "owner" })).toMatchObject({ ok: true });
    await advanceJob(deps, { job: c.job });
    expect(await jobRow(c)).toMatchObject({ stage: "failed", attempt: 1 });
    return { c, github, deps, starts };
  }

  const jobRow = async (c: Started<Claimed>) => (await pg.db.select().from(schema.jobs).where(eq(schema.jobs.id, c.job)))[0]!;
  const jobFacts = async (c: Started<Claimed>, type: string) => (await readStream(pg.db, `job:${c.job}`)).filter((e) => e.type === type);
  const attempt2 = async (c: Started<Claimed>) => readStream(pg.db, `attempt:${c.job}#2`);
  const retry = (c: Started<Claimed>, note: string | null = "Use the v2 API.") => recordIntent(pg.db, OWNER, c.job, { kind: "retry_job", from: AttemptNumber.parse(1), note, requestId: randomUUID(), reason: "owner" });
  const patches = (github: FakeGitHub) => github.calls.filter((call) => call.method === "PATCH" && /\/pulls\/\d+$/.test(call.path));
  const superseded = (github: FakeGitHub, c: Started<Claimed>) => github.comments.filter((cm) => cm.body.includes(supersededMarker(c.job)));

  test("close_pr on an owned open PR comments once and closes, and attempt 2 starts on its own branch with the note and the failure", async () => {
    const { c, github, deps, starts } = await stoppedWithPr();
    expect(await retry(c)).toMatchObject({ ok: true });
    await advanceJob(deps, { job: c.job });
    expect(github.pulls[0]?.state).toBe("closed");
    expect(superseded(github, c)).toMatchObject([{ body: expect.stringContaining("Superseded by attempt 2") }]);
    expect(await jobRow(c)).toMatchObject({ stage: "queued", attempt: 2, retry: null, prNumber: null, stopRequestedAt: null });
    const [opened, requested] = await attempt2(c);
    expect(opened?.payload).toMatchObject({ retry: { of: 1, note: "Use the v2 API.", failure: { cause: "stop" }, pr: { number: 1, closedBy: "factory" }, spendUsd: 1.5 } });
    expect(requested).toMatchObject({ type: "turn.requested" });
    const prompt = (requested?.payload as { prompt: string }).prompt;
    expect(prompt).toContain("Attempt 1 ended because the owner stopped it.");
    expect(prompt).toContain("#1 https://github.com/acme/web/pull/1, which the factory closed.");
    expect(prompt).toContain(`branch factory/${(await jobRow(c)).key}-a2`);
    expect(prompt).toContain("> Use the v2 API.");
    expect(starts.filter((key) => key.startsWith("runTurn:")), "attempt 2's turn is dispatched").toHaveLength(1);
  });

  test.each(["refused", "ignored"] as const)("a human merge of the old PR in the seconds before the close, with the PATCH %s: attempt 2 never starts and the job settles merged", async (answer) => {
    const { c, github, deps } = await stoppedWithPr();
    github.mergedPatch = answer;
    expect(await retry(c)).toMatchObject({ ok: true });
    const pull = github.pulls[0]!;
    const racing = { ...deps, log: (msg: string) => void (msg === "reactor observed the PR" && pull.state === "open" && Object.assign(pull, { state: "closed", merged: { sha: "b".repeat(40), by: "jan" } })) };
    await advanceJob(racing, { job: c.job });
    await advanceJob(deps, { job: c.job });
    expect(github.updates, "nothing reopens or closes a merged PR").toEqual([]);
    const spent = answer === "refused" ? [{ reason: "close_refused" }] : [];
    expect((await jobFacts(c, "attempt.retry_refused")).map((e) => e.payload)).toMatchObject(spent);
    expect(await jobRow(c)).toMatchObject({ stage: "merged", attempt: 1 });
    expect(await attempt2(c)).toEqual([]);
  });

  test("a merge before the retry's read is decideSettle's: no close, and the request is void", async () => {
    const { c, github, deps } = await stoppedWithPr();
    expect(await retry(c)).toMatchObject({ ok: true });
    Object.assign(github.pulls[0]!, { state: "closed", merged: { sha: "b".repeat(40), by: "jan" } });
    await advanceJob(deps, { job: c.job });
    expect(patches(github)).toHaveLength(0);
    expect(superseded(github, c)).toEqual([]);
    expect(await jobRow(c)).toMatchObject({ stage: "merged", attempt: 1 });
  });

  test("a human push to attempt 1's branch refuses the retry pr_not_owned, and after the PR is closed a second press starts attempt 2", async () => {
    const { c, github, deps } = await stoppedWithPr();
    github.refs.set(`${repo}#factory/pr-1`, "f".repeat(40));
    expect(await retry(c)).toMatchObject({ ok: true });
    await advanceJob(deps, { job: c.job });
    expect((await jobFacts(c, "attempt.retry_refused")).map((e) => e.payload)).toMatchObject([{ from: 1, reason: "pr_not_owned" }]);
    expect(await jobRow(c)).toMatchObject({ stage: "failed", attempt: 1, retry: null });
    expect(github.pulls[0]?.state, "the factory leaves a PR it does not own open").toBe("open");

    github.pulls[0]!.state = "closed";
    expect(await retry(c, null)).toMatchObject({ ok: true });
    await advanceJob(deps, { job: c.job });
    expect(await jobRow(c)).toMatchObject({ stage: "queued", attempt: 2 });
    expect((await attempt2(c))[0]?.payload).toMatchObject({ retry: { pr: { number: 1, closedBy: "human" }, note: null } });
  });

  test("a PR that openPr opened and never recorded is found by its branch and closed before attempt 2 starts", async () => {
    const { c, github, deps } = await stoppedWithPr("opened_unrecorded");
    expect(await jobRow(c)).toMatchObject({ prNumber: null });
    expect(await retry(c)).toMatchObject({ ok: true });
    await advanceJob(deps, { job: c.job });
    expect(github.pulls[0]?.state, "invariant 18: attempt 2 never starts beside attempt 1's open PR").toBe("closed");
    expect(superseded(github, c)).toHaveLength(1);
    expect(await jobRow(c)).toMatchObject({ stage: "queued", attempt: 2 });
    expect((await attempt2(c))[0]?.payload).toMatchObject({ retry: { pr: { number: 1, url: "https://github.com/acme/web/pull/1", closedBy: "factory" } } });
  });

  test("a push that died before GitHub opened a PR asks the branch once and starts attempt 2", async () => {
    const { c, github, deps } = await stoppedWithPr("never_opened");
    expect(await retry(c)).toMatchObject({ ok: true });
    await advanceJob(deps, { job: c.job });
    expect(github.calls.filter((call) => call.method === "GET" && call.path.includes("/pulls?head="))).toHaveLength(1);
    expect(patches(github)).toHaveLength(0);
    expect(await jobRow(c)).toMatchObject({ stage: "queued", attempt: 2 });
    expect((await attempt2(c))[0]?.payload).toMatchObject({ retry: { pr: null } });
  });

  test("GitHub refusing the close ends the request with its message, and the job stays failed", async () => {
    const { c, github, deps } = await stoppedWithPr();
    github.closeRefusal = { status: 403, message: "Resource not accessible by integration" };
    expect(await retry(c)).toMatchObject({ ok: true });
    await advanceJob(deps, { job: c.job });
    expect((await jobFacts(c, "attempt.retry_refused")).map((e) => e.payload)).toMatchObject([{ reason: "close_refused", detail: "Resource not accessible by integration" }]);
    expect(await jobRow(c)).toMatchObject({ stage: "failed", attempt: 1, retry: null });
    expect(await attempt2(c)).toEqual([]);
    expect(github.pulls[0]?.state).toBe("open");
  });

  test("a crash after the comment edits it and does not repeat it, and the replay closes the PR and opens attempt 2", async () => {
    const { c, github, deps } = await stoppedWithPr();
    expect(await retry(c)).toMatchObject({ ok: true });
    const crashing = { ...deps, crash: (point: string) => (point === "after-close-comment" ? Promise.reject(new Crashed(point)) : undefined) };
    await expect(advanceJob(crashing, { job: c.job })).rejects.toBeInstanceOf(Crashed);
    expect(superseded(github, c)).toHaveLength(1);
    expect(github.pulls[0]?.state).toBe("open");

    const replay = { ...deps, clock: () => new Date(Date.now() + 10 * 60_000) };
    // Past the no-CI grace the replay's full read also reads the base's required checks, which spends the run's
    // budget, so the close waits one more run.
    expect(await advanceJob(replay, { job: c.job })).toMatchObject({ waiting: "effect" });
    await advanceJob(replay, { job: c.job });
    expect(superseded(github, c), "found by its marker and edited").toHaveLength(1);
    expect(github.pulls[0]?.state).toBe("closed");
    expect(await jobRow(c)).toMatchObject({ stage: "queued", attempt: 2 });
  });

  test("a crash between the close and openAttempt finds the close done and opens attempt 2 without a second PATCH", async () => {
    const { c, github, deps } = await stoppedWithPr();
    expect(await retry(c)).toMatchObject({ ok: true });
    const killed = {
      ...deps,
      log: (msg: string, fields?: Record<string, unknown>) => {
        if (msg === "reactor finished an effect" && fields?.op === "close_pr") throw new Crashed("killed after the close");
      },
    };
    await expect(advanceJob(killed, { job: c.job })).rejects.toBeInstanceOf(Crashed);
    expect(github.pulls[0]?.state).toBe("closed");
    expect(await jobRow(c)).toMatchObject({ stage: "failed", attempt: 1 });
    await advanceJob(deps, { job: c.job });
    expect(patches(github)).toHaveLength(1);
    expect(await jobRow(c)).toMatchObject({ stage: "queued", attempt: 2 });
    expect((await attempt2(c))[0]?.payload).toMatchObject({ retry: { pr: { closedBy: "factory" } } });
  });
});
