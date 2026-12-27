import { actorOf, type Autonomy, commentEffectId, DEFAULT_NO_CI_GRACE_MS, DEFAULT_REPO_POLICY, decideMerge, JOB_LIMITS, type Effect, type MergeAssessment, mergeEffectId, mergeInputOf, NO_CI, RepoFullName, SandboxId, SnapshotId } from "@factory/core";
import { appendTurnLines, type Claimed, claimJob, createDatabase, type Database, loadJobProgress, loadPrHandoff, loadTurnProgress, readStream, recordIntent, recordPrResult, recordTurnFact, schema, seedRepo, setRepoPolicy, type TurnFact } from "@factory/db";
import { seatMember } from "@factory/db/testing";
import { migrate } from "@factory/db/migrate";
import { jobCommentMarker, prReader, revertMarker } from "@factory/github";
import { describeDb, FakeGitHub, freshDatabase, NO_LIMIT, started, type Started, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { advanceJob } from "./advance-job";
import { JOB_CRASH_POINTS, noJobCrash } from "./crash";
import type { JobDeps } from "./deps";
import { EFFECTS } from "./effects";
import { observePr } from "./observe";
import { sourceLinks } from "../sources/links";

const BASE_MOVED = "Base branch was modified. Review and try the merge again.";

const OWNER = { actor: actorOf("owner"), role: "owner" } as const;

const HEAD = "d".repeat(40);
const sandboxId = SandboxId.parse("sbx-effects1");
const repo = RepoFullName.parse("acme/web");

class Crashed extends Error {}

describeDb("the merge, revert and comment effects", () => {
  let database: TestDatabase;
  let pg: Database;
  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 8);
    await seedRepo(pg.db, RepoFullName.parse("acme/web"));
    for (const member of ["alice", "bob"]) await seatMember(pg.db, actorOf(member));
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  const attachedOn = (baseBranch: string): TurnFact[] => [
    { kind: "sandbox_reserved", name: "fx-effects", recipeHash: null, baseBranch },
    { kind: "sandbox_attached", name: "fx-effects", sandboxId, snapshotId: SnapshotId.parse("snp-effects1"), credential: "proxy" },
    { kind: "workspace_prepared", path: "/workspace/effects", baseSha: "e".repeat(40), mode: "clone" },
    { kind: "turn_started", runId: "trn-turn", sandboxId, deadline: new Date(Date.now() + 3_600_000), credential: "proxy" },
    { kind: "turn_ended", outcome: "done", lastSeq: 0, costUsd: null },
    { kind: "pr_dispatched", requestSeq: null, runId: "trn-pr-1", generation: 1 },
  ];

  /** With `assessment`, the turn asks for the PR with it, as the agent's pr.requested does. */
  async function withGreenPr({ assessment, base = "main" }: { assessment?: MergeAssessment; base?: string } = {}) {
    const c: Started<Claimed> = await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Create hello.txt", repo, claimedBy: "owner" }, NO_LIMIT).then(started);
    const requestSeq = assessment ? 1 : null;
    for (const fact of attachedOn(base)) {
      if (fact.kind === "turn_ended" && assessment) {
        await pg.db.transaction((tx) => appendTurnLines(tx, { job: c.job, turn: c.turn }, [{ kind: "event", seq: 1, event: { type: "pr.requested", payload: { title: "Create hello.txt", body: "", assessment } } }]));
      }
      const given = fact.kind === "turn_ended" ? { ...fact, lastSeq: requestSeq ?? 0 } : fact.kind === "pr_dispatched" ? { ...fact, requestSeq } : fact;
      expect(await recordTurnFact(pg.db, await loadTurnProgress(pg.db, c.turn), given)).toBe("recorded");
    }
    await recordPrResult(pg.db, await loadPrHandoff(pg.db, { job: c.job, attempt: c.attempt, turn: c.turn, requestSeq }), { kind: "opened", number: 1, url: "https://github.com/acme/web/pull/1", headSha: HEAD }, "trn-pr-1");
    const github = new FakeGitHub();
    github.seedRepo(repo, { "README.md": "hi\n" });
    if (base !== "main") github.pushAsHuman(repo, base, { "README.md": `hi from ${base}\n` });
    github.refs.set(`${repo}#factory/pr-1`, HEAD);
    github.pulls.push({ repo, number: 1, head: "factory/pr-1", base, title: "Create hello.txt", body: "", state: "open", merged: null, draft: false, mergeable: true, author: github.bot.name });
    github.checkRuns.set(HEAD, [{ id: 3, name: "test", status: "completed", conclusion: "success", app: "github-actions" }]);
    // main requires test, so its pass is green at once instead of settling for the no-CI grace.
    github.rules = { required: ["test"] };
    const reader = () => prReader({ appId: github.appId, privateKey: github.privateKey }, github.fetch);
    const deps: JobDeps = {
      db: pg.db,
      runId: "trn-advance-1",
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
      clock: () => new Date(),
      sleep: async () => {},
      log: () => {},
    };
    return { c, github, deps, reader };
  }

  const puts = (github: FakeGitHub) => github.calls.filter((call) => call.method === "PUT");
  const jobFacts = async (c: Started<Claimed>, type: string) => (await readStream(pg.db, `job:${c.job}`)).filter((e) => e.type === type);

  test("a crash after the GitHub merge records one merge.recorded and makes no second PUT", async () => {
    const { c, github, deps } = await withGreenPr();
    await advanceJob(deps, { job: c.job });
    const [decided] = (await jobFacts(c, "merge.decided")).map((e) => e.payload);
    expect(decided, "no assessment is a policy reason only, so Merge is offered").toMatchObject({ head_sha: HEAD, outcome: "handover", blockers: [] });
    const requestId = randomUUID();
    expect(await recordIntent(pg.db, OWNER, c.job, { kind: "approve_merge", headSha: HEAD, requestId })).toMatchObject({ ok: true });
    expect(await recordIntent(pg.db, OWNER, c.job, { kind: "approve_merge", headSha: HEAD, requestId: randomUUID() }), "a second press while the first is open").toMatchObject({ ok: false, refusal: "not_allowed" });

    const crashing = { ...deps, crash: (point: string) => (point === "after-github-merge" ? Promise.reject(new Crashed(point)) : undefined) };
    await expect(advanceJob(crashing, { job: c.job })).rejects.toBeInstanceOf(Crashed);
    expect(puts(github)).toHaveLength(1);
    expect(await jobFacts(c, "merge.recorded"), "the crash came before the record").toHaveLength(0);

    const gets: number[] = [];
    const counted = { ...deps, log: (msg: string, fields?: Record<string, unknown>) => void (msg === "github.reads" && gets.push(fields?.gets as number)) };
    expect(await advanceJob(counted, { job: c.job }), "the queue's retry of the same run performs the same attempt again, then watches main").toMatchObject({ waiting: "watch" });
    expect(Math.max(...gets), "the replay run stays within 8 GETs").toBeLessThanOrEqual(8);
    expect(puts(github), "the replay finds our merge and sends no second PUT").toHaveLength(1);
    expect((await jobFacts(c, "merge.recorded")).map((e) => e.payload)).toEqual([
      { attempt: 1, number: 1, sha: github.merges[0]?.sha, via: "factory", by: null, head_sha: HEAD, method: "squash", trigger: "owner" },
    ]);
    expect((await jobFacts(c, "effect.started")).filter((e) => (e.payload as { effect_id: string }).effect_id === mergeEffectId(c.job, HEAD, { approval: requestId }))).toHaveLength(1);
    const [row] = await pg.db.select().from(schema.jobs).where(eq(schema.jobs.id, c.job));
    expect([row?.stage, row?.prState, row?.merging]).toEqual(["merged", "merged", null]);
    expect(await pg.db.select({ sha: schema.merges.sha, headSha: schema.merges.headSha, trigger: schema.merges.trigger }).from(schema.merges).where(eq(schema.merges.job, c.job))).toEqual([
      { sha: github.merges[0]?.sha ?? null, headSha: HEAD, trigger: "owner" },
    ]);
    expect(github.merges[0]).toMatchObject({ method: "squash", title: "Create hello.txt (#1)", message: `Merged by Marshal Factory after test passed at ${HEAD.slice(0, 7)}.` });
    expect(github.comments.filter((cm) => cm.body.includes(jobCommentMarker(c.job))), "one status comment, edited to the merge").toMatchObject([{ body: expect.stringContaining("Merged at") }]);
  });

  test("the autonomy the owner sets on the repo: off adds its reason to the recorded decision, and trial turns auto's merge into would_merge", async () => {
    const setAutonomy = (autonomy: Autonomy) => setRepoPolicy(pg.db, { repo, next: { ...DEFAULT_REPO_POLICY, autonomy }, by: actorOf("owner"), requestId: randomUUID() });
    try {
      const { c, deps, reader } = await withGreenPr();
      await setAutonomy("off");
      await advanceJob(deps, { job: c.job });
      expect((await jobFacts(c, "merge.decided")).map((e) => e.payload)).toMatchObject([{ head_sha: HEAD, outcome: "handover", autonomy: "off", reasons: expect.arrayContaining(["Autonomy is off, so the factory does not merge on its own."]) }]);

      const confident: MergeAssessment = { recommendation: "merge", interpretation: "Create hello.txt.", assumptions: [], confidence: { confident: true } };
      const read = await observePr(reader(), repo, 1, { seenAt: undefined, now: () => new Date() });
      const verdictAt = async (autonomy: Autonomy) => {
        await setAutonomy(autonomy);
        const p = await loadJobProgress(pg.db, c.job, NO_LIMIT);
        return decideMerge({ ...mergeInputOf(p, read, new Date()), assessment: confident });
      };
      expect(await verdictAt("auto")).toEqual({ outcome: "merge", blockers: [], reasons: [], waitingOn: [] });
      expect(await verdictAt("trial")).toEqual({ outcome: "would_merge", blockers: [], reasons: [], waitingOn: [] });
    } finally {
      await setAutonomy("auto");
    }
  });

  describe("the merge waits for CI that has not reported yet", () => {
    const confident: MergeAssessment = { recommendation: "merge", interpretation: "Create hello.txt.", assumptions: [], confidence: { confident: true } };
    const lint = { id: 4, name: "lint", status: "completed", conclusion: "success", app: "github-actions" } as const;
    const verdictOf = async (c: Started<Claimed>, read: Awaited<ReturnType<typeof observePr>>, now: Date) => decideMerge({ ...mergeInputOf(await loadJobProgress(pg.db, c.job, NO_LIMIT), read, now), assessment: confident });
    const wakeOf = async (c: Started<Claimed>) => {
      const { rows } = await pg.db.execute<{ wake_at: string | Date }>(sql`select wake_at from job_wakes where job = ${c.job}`);
      return rows[0] ? new Date(rows[0].wake_at) : null;
    };
    /** Runs the reactor until it waits on something other than its effects' GitHub budget, as the next runs would. */
    const settle = async (d: JobDeps, c: Started<Claimed>) => {
      let result = await advanceJob(d, { job: c.job });
      for (let run = 0; run < 3 && "waiting" in result && result.waiting === "effect"; run++) result = await advanceJob(d, { job: c.job });
      return result;
    };
    const branchReads = (github: FakeGitHub) => github.calls.filter((call) => /\/(rules\/)?branches\//.test(call.path)).length;

    test("one fast lint pass 20 s after the head, with no required check, never merges before slower CI could report", async () => {
      const { c, github, reader } = await withGreenPr();
      github.rules = { required: [] };
      github.checkRuns.set(HEAD, [lint]);
      const seen = new Date();
      const early = await observePr(reader(), repo, 1, { seenAt: new Map([[HEAD, seen]]), now: () => new Date(seen.getTime() + 20_000) });
      expect(early.checks, "the lone pass settles for the grace").toEqual({ kind: "read", value: { kind: "pending", names: [] } });
      expect((await verdictOf(c, early, new Date(seen.getTime() + 20_000))).outcome, "auto autonomy and a confident agent still wait").toBe("pending");

      github.statuses.set(HEAD, [{ context: "ci/buildkite", state: "failure" }]);
      const red = await observePr(reader(), repo, 1, { seenAt: new Map([[HEAD, seen]]), now: () => new Date(seen.getTime() + 90_000) });
      expect(red.checks, "the CI that reported a minute later gates the merge").toEqual({ kind: "read", value: { kind: "failure", failed: [{ name: "ci/buildkite", runId: null }] } });

      github.statuses.set(HEAD, [{ context: "ci/buildkite", state: "success" }]);
      const settled = new Date(seen.getTime() + DEFAULT_NO_CI_GRACE_MS);
      const green = await observePr(reader(), repo, 1, { seenAt: new Map([[HEAD, seen]]), now: () => settled });
      expect(green.checks).toEqual({ kind: "read", value: { kind: "success", names: ["lint", "ci/buildkite"] } });
      expect((await verdictOf(c, green, settled)).outcome, "once the grace passed with every check green, it merges").toBe("merge");
    });

    test("the reactor wakes when the settle ends, not on the hour's fallback", async () => {
      const { c, github, deps } = await withGreenPr();
      github.rules = { required: [] };
      github.checkRuns.set(HEAD, [lint]);
      const seen = (await loadJobProgress(pg.db, c.job, NO_LIMIT)).pr?.headSeenAt.get(HEAD);
      expect(await settle(deps, c)).toMatchObject({ waiting: "ci" });
      expect((await jobFacts(c, "merge.decided")).map((e) => e.payload)).toMatchObject([{ blockers: ["Checks are still running on the latest commit."], waiting_on: ["checks"] }]);
      expect(await wakeOf(c)).toEqual(new Date((seen?.getTime() ?? 0) + DEFAULT_NO_CI_GRACE_MS));
    });

    test("a required check only classic protection lists keeps the merge pending until it reports, read once per head", async () => {
      const { c, github, deps, reader } = await withGreenPr();
      github.rules = { required: [] };
      github.protection = { contexts: ["ci/buildkite"], checks: [] };
      github.checkRuns.set(HEAD, [lint]);
      const later = { ...deps, clock: () => new Date(Date.now() + 30 * 60_000) };
      expect(await settle(later, c)).toMatchObject({ waiting: "ci" });
      expect((await jobFacts(c, "pr.observed")).at(-1)?.payload).toMatchObject({ observation: { checks: { kind: "read", value: { kind: "pending", names: ["ci/buildkite"] } }, required: { kind: "read", names: ["ci/buildkite"] } } });
      expect(branchReads(github), "the rulesets and the branch").toBe(2);

      github.statuses.set(HEAD, [{ context: "ci/buildkite", state: "success" }]);
      expect(await settle(later, c), "the status webhook's wake reads green at once").not.toMatchObject({ waiting: "ci" });
      expect((await jobFacts(c, "pr.observed")).at(-1)?.payload).toMatchObject({ observation: { checks: { kind: "read", value: { kind: "success", names: ["lint", "ci/buildkite"] } } } });
      expect(branchReads(github), "the second read of the same head reuses the recorded required checks").toBe(2);
      const read = await observePr(reader(), repo, 1, { seenAt: undefined, now: () => new Date() });
      expect((await verdictOf(c, read, new Date())).outcome).toBe("merge");
    });

    test("a green head whose required checks are not cached yet merges one run later, within a minute", async () => {
      const { c, github, deps } = await withGreenPr({ assessment: confident });
      github.rules = { required: [] };
      github.checkRuns.set(HEAD, [lint]);
      let now = Date.now() + DEFAULT_NO_CI_GRACE_MS;
      const d = { ...deps, clock: () => new Date(now) };
      expect(await advanceJob(d, { job: c.job }), "the first decisive read spends the run's budget on the base's required checks").toMatchObject({ waiting: "effect" });
      expect((await jobFacts(c, "merge.decided")).map((e) => e.payload)).toMatchObject([{ outcome: "merge", blockers: [] }]);
      expect(github.merges).toHaveLength(0);
      const wake = await wakeOf(c);
      expect(wake && wake.getTime() - now, "the merge waits one run, a minute at most").toBeLessThanOrEqual(JOB_LIMITS.busyPrPollMs);
      now = wake?.getTime() ?? now;
      await advanceJob(d, { job: c.job });
      expect(github.merges, "the next run reuses the recorded required checks and merges").toHaveLength(1);
      expect(branchReads(github), "read once for the head").toBe(2);
    });

    test("classic protection requiring A with the rulesets refused: A passing at 20 s stays pending until the settle", async () => {
      const { c, github, reader } = await withGreenPr();
      github.rules = { refused: "Resource not accessible by integration" };
      github.protection = { contexts: [], checks: ["A"] };
      github.checkRuns.set(HEAD, [{ id: 5, name: "A", status: "completed", conclusion: "success", app: "github-actions" }]);
      const seen = new Date();
      const early = await observePr(reader(), repo, 1, { seenAt: new Map([[HEAD, seen]]), now: () => new Date(seen.getTime() + 20_000) });
      expect(early).toMatchObject({ checks: { kind: "read", value: { kind: "pending", names: [] } }, required: { kind: "partial", names: ["A"] } });
      expect((await verdictOf(c, early, new Date(seen.getTime() + 20_000))).outcome, "the rulesets may require more").toBe("pending");
      const settled = new Date(seen.getTime() + DEFAULT_NO_CI_GRACE_MS);
      const required = { headSha: HEAD, baseRef: "main", checks: early.required ?? { kind: "unreadable" as const, detail: "" } };
      const before = branchReads(github);
      const green = await observePr(reader(), repo, 1, { seenAt: new Map([[HEAD, seen]]), required, now: () => settled });
      expect(branchReads(github), "the recorded partial list is reused for the head").toBe(before);
      expect(green).toMatchObject({ checks: { kind: "read", value: { kind: "success", names: ["A"] } }, required: { kind: "partial", names: ["A"] } });
      expect((await verdictOf(c, green, settled)).outcome).toBe("merge");
    });

    test("protection GitHub will not show settles like a base with no required check", async () => {
      const { c, github, reader } = await withGreenPr();
      github.rules = { refused: "Resource not accessible by integration" };
      github.branchRefusal = { status: 403, message: "Resource not accessible by integration" };
      github.checkRuns.set(HEAD, [lint]);
      const seen = new Date();
      const early = await observePr(reader(), repo, 1, { seenAt: new Map([[HEAD, seen]]), now: () => new Date(seen.getTime() + 20_000) });
      expect(early).toMatchObject({ checks: { kind: "read", value: { kind: "pending", names: [] } }, required: { kind: "unreadable" } });
      const settled = new Date(seen.getTime() + DEFAULT_NO_CI_GRACE_MS);
      const green = await observePr(reader(), repo, 1, { seenAt: new Map([[HEAD, seen]]), now: () => settled });
      expect((await verdictOf(c, green, settled)).outcome).toBe("merge");
    });
  });

  test("an owner Merge on a no-CI repo merges in the run it kicks, within 8 GETs", async () => {
    const { c, github, deps } = await withGreenPr();
    github.checkRuns.set(HEAD, []);
    github.rules = { required: [] };
    const gets: number[] = [];
    const later = { ...deps, clock: () => new Date(Date.now() + 10 * 60_000), log: (msg: string, fields?: Record<string, unknown>) => void (msg === "github.reads" && gets.push(fields?.gets as number)) };
    await advanceJob(later, { job: c.job });
    expect((await jobFacts(c, "merge.decided")).map((e) => e.payload)).toMatchObject([{ outcome: "handover", blockers: [], reasons: [NO_CI, "The agent didn't report an assessment."] }]);
    expect(await recordIntent(pg.db, OWNER, c.job, { kind: "approve_merge", headSha: HEAD, requestId: randomUUID() })).toMatchObject({ ok: true });
    gets.length = 0;
    expect(await advanceJob(later, { job: c.job })).toMatchObject({ waiting: "watch" });
    expect(github.merges, "the full read with the rules leaves room for the merge").toHaveLength(1);
    expect(Math.max(...gets)).toBeLessThanOrEqual(8);
  });

  test("a Stop while a merge waits out a 5xx ends the merge, and the PR is never merged", async () => {
    const { c, github, deps } = await withGreenPr();
    let ahead = 0;
    const at = { ...deps, clock: () => new Date(Date.now() + ahead) };
    await advanceJob(at, { job: c.job });
    expect(await recordIntent(pg.db, OWNER, c.job, { kind: "approve_merge", headSha: HEAD, requestId: randomUUID() })).toMatchObject({ ok: true });
    const [wake] = await pg.db.select({ hintedAt: schema.jobWakes.hintedAt }).from(schema.jobWakes).where(eq(schema.jobWakes.job, c.job));
    expect(wake?.hintedAt, "the press hints the job, so its merge follows a read taken after it").not.toBeNull();
    github.mergeFailures.push(502);
    await advanceJob(at, { job: c.job });
    expect((await jobFacts(c, "effect.failed")).map((e) => e.payload)).toMatchObject([{ attempt: 1, next_at: expect.any(String) }]);
    expect(await recordIntent(pg.db, OWNER, c.job, { kind: "stop", requestId: randomUUID(), reason: "owner" })).toMatchObject({ ok: true });
    ahead = 60 * 60_000;
    await advanceJob(at, { job: c.job });
    await advanceJob(at, { job: c.job });
    expect(github.merges, "no merge after the stop").toHaveLength(0);
    expect(puts(github), "the one PUT before the stop").toHaveLength(1);
    expect((await jobFacts(c, "effect.started")).filter((e) => (e.payload as { args: { op: string } }).args.op === "merge_pr").map((e) => (e.payload as { attempt: number }).attempt)).toEqual([1]);
    expect((await jobFacts(c, "effect.finished")).map((e) => e.payload).filter((r) => (r as { effect_id: string }).effect_id.startsWith("merge:"))).toMatchObject([{ result: { kind: "refused", reasons: ["The job was stopped, so the factory did not merge."] } }]);
    expect(github.pull(1).state).toBe("open");
  });

  test("a 502 to a merge that landed, then a Stop: the attempt finishes merged, recorded as the factory's, with its comment", async () => {
    const { c, github, deps } = await withGreenPr();
    let ahead = 0;
    const at = { ...deps, clock: () => new Date(Date.now() + ahead) };
    await advanceJob(at, { job: c.job });
    expect(await recordIntent(pg.db, OWNER, c.job, { kind: "approve_merge", headSha: HEAD, requestId: randomUUID() })).toMatchObject({ ok: true });
    github.lostMergeAnswers.push(502);
    await advanceJob(at, { job: c.job });
    expect(github.merges, "GitHub merged though it answered 502").toHaveLength(1);
    expect(await jobFacts(c, "merge.recorded")).toHaveLength(0);
    expect(await recordIntent(pg.db, OWNER, c.job, { kind: "stop", requestId: randomUUID(), reason: "owner" })).toMatchObject({ ok: true });
    ahead = 60 * 60_000;
    await advanceJob(at, { job: c.job });
    await advanceJob(at, { job: c.job });
    expect(puts(github), "no PUT after the stop").toHaveLength(1);
    expect((await jobFacts(c, "merge.recorded")).map((e) => e.payload)).toMatchObject([{ via: "factory", by: null, sha: github.merges[0]?.sha, trigger: "owner" }]);
    expect((await jobFacts(c, "effect.finished")).map((e) => e.payload).filter((r) => (r as { effect_id: string }).effect_id.startsWith("merge:"))).toMatchObject([{ result: { kind: "merged", mergeSha: github.merges[0]?.sha } }]);
    const [row] = await pg.db.select({ stage: schema.jobs.stage }).from(schema.jobs).where(eq(schema.jobs.id, c.job));
    expect(row?.stage).toBe("merged");
    expect(github.comments.filter((cm) => cm.body.includes(jobCommentMarker(c.job)))).toMatchObject([{ body: expect.stringContaining("Merged at") }]);
  });

  test("a Stop during a merge PUT that landed but answered 502 finishes the merge as the factory's, in the same run and the next", async () => {
    const { c, github, deps, reader } = await withGreenPr();
    let ahead = 0;
    const stopDuringPut = async () => {
      const r = reader();
      return {
        ...r,
        merge: async (...args: Parameters<typeof r.merge>) => {
          try {
            return await r.merge(...args);
          } catch (error) {
            expect(await recordIntent(pg.db, OWNER, c.job, { kind: "stop", requestId: randomUUID(), reason: "owner" })).toMatchObject({ ok: true });
            throw error;
          }
        },
      };
    };
    const at = { ...deps, prReader: stopDuringPut, clock: () => new Date(Date.now() + ahead) };
    await advanceJob(at, { job: c.job });
    expect(await recordIntent(pg.db, OWNER, c.job, { kind: "approve_merge", headSha: HEAD, requestId: randomUUID() })).toMatchObject({ ok: true });
    github.lostMergeAnswers.push(502);
    await advanceJob(at, { job: c.job });
    expect(github.merges, "GitHub merged though it answered 502").toHaveLength(1);
    expect((await jobFacts(c, "effect.finished")).filter((e) => (e.payload as { effect_id: string }).effect_id.startsWith("merge:")), "the run that saw the 502 cancels nothing from its stale read").toHaveLength(0);
    ahead = 60 * 60_000;
    await advanceJob(at, { job: c.job });
    await advanceJob(at, { job: c.job });
    expect(puts(github)).toHaveLength(1);
    expect((await jobFacts(c, "merge.recorded")).map((e) => e.payload)).toMatchObject([{ via: "factory", by: null, sha: github.merges[0]?.sha }]);
    expect((await jobFacts(c, "effect.finished")).map((e) => e.payload).filter((r) => (r as { effect_id: string }).effect_id.startsWith("merge:"))).toMatchObject([{ result: { kind: "merged" } }]);
  });

  test("an owner merge_pr on a no-CI head at a round cap merges, and an auto merge_pr on it returns refused", async () => {
    const { c, github, deps, reader } = await withGreenPr();
    github.checkRuns.set(HEAD, []);
    github.rules = { required: [] };
    const p = await loadJobProgress(pg.db, c.job, NO_LIMIT);
    const read = await observePr(reader(), repo, 1, { seenAt: new Map([[HEAD, new Date(Date.now() - 3_600_000)]]), now: () => new Date() });
    expect(read.checks).toEqual({ kind: "read", value: { kind: "none" } });
    const gate = { ...mergeInputOf(p, read, new Date()), limits: ["The CI fix loop used all 3 rounds."], observed: read };
    const ctx = { deps, p, reader: reader(), gate, observed: null };
    const merge = (via: "auto" | "owner"): Extract<Effect, { op: "merge_pr" }> => ({ op: "merge_pr", id: mergeEffectId(c.job, HEAD, via === "auto" ? "auto" : { approval: "r1" }), number: 1, headSha: HEAD, method: "squash", via, approval: via === "auto" ? null : "r1" });

    const auto = await EFFECTS.merge_pr(ctx, merge("auto"));
    expect(auto).toMatchObject({ kind: "refused", reasons: expect.arrayContaining([NO_CI, "The CI fix loop used all 3 rounds."]) });
    expect(puts(github), "a refused auto merge sends no PUT").toHaveLength(0);
    expect(await EFFECTS.merge_pr(ctx, merge("owner"))).toEqual({ kind: "merged", mergeSha: github.merges[0]?.sha ?? "", method: "squash" });
    expect(github.merges[0]?.message).toBe(`Merged by Marshal Factory at ${HEAD.slice(0, 7)} on the owner's approval; no CI ran on this repo.`);
  });

  test("a merge GitHub refuses because another merge just moved main is tried again, and merges", async () => {
    const { c, github, deps } = await withGreenPr();
    let ahead = 0;
    const at = { ...deps, clock: () => new Date(Date.now() + ahead) };
    await advanceJob(at, { job: c.job });
    expect(await recordIntent(pg.db, OWNER, c.job, { kind: "approve_merge", headSha: HEAD, requestId: randomUUID() })).toMatchObject({ ok: true });
    github.mergeRefusal = BASE_MOVED;
    expect(await advanceJob(at, { job: c.job })).toMatchObject({ waiting: "effect" });
    expect(github.merges).toHaveLength(0);
    expect((await jobFacts(c, "effect.failed")).map((e) => e.payload)).toMatchObject([{ attempt: 1, error: BASE_MOVED, next_at: expect.any(String) }]);
    expect((await jobFacts(c, "merge.decided")).flatMap((e) => (e.payload as { reasons: string[] }).reasons).filter((r) => r.includes("refused"))).toEqual([]);

    github.mergeRefusal = null;
    ahead = 60_000;
    await advanceJob(at, { job: c.job });
    await advanceJob(at, { job: c.job });
    expect((await jobFacts(c, "merge.recorded")).map((e) => e.payload)).toMatchObject([{ via: "factory", sha: github.merges[0]?.sha }]);
    expect(puts(github)).toHaveLength(2);
  });

  test("a revert whose merge loses the same race is tried again, and merges", async () => {
    const { c, github, deps, mergeSha } = await mergedByOwner();
    let ahead = 0;
    const at = { ...deps, clock: () => new Date(Date.now() + ahead) };
    redMain(github, mergeSha);
    github.mergeRefusal = BASE_MOVED;
    for (let run = 0; run < 3 && (await jobFacts(c, "effect.failed")).length === 0; run++) await advanceJob(at, { job: c.job });
    expect((await jobFacts(c, "effect.failed")).map((e) => e.payload)).toMatchObject([{ error: BASE_MOVED }]);
    expect(await watchEnds(c)).toEqual([]);
    github.mergeRefusal = null;
    ahead = 60_000;
    for (let run = 0; run < 3 && (await watchEnds(c)).length === 0; run++) await advanceJob(at, { job: c.job });
    expect(await watchEnds(c)).toMatchObject([{ state: "reverted" }]);
    expect(github.merges).toHaveLength(2);
  });

  test("a 405 hands GitHub's message over verbatim, and a moved head is head_moved", async () => {
    const { c, github, deps, reader } = await withGreenPr();
    const p = await loadJobProgress(pg.db, c.job, NO_LIMIT);
    const read = await observePr(reader(), repo, 1, { seenAt: undefined, now: () => new Date() });
    const ctx = { deps, p, reader: reader(), gate: { ...mergeInputOf(p, read, new Date()), observed: read }, observed: read };
    const owner: Extract<Effect, { op: "merge_pr" }> = { op: "merge_pr", id: mergeEffectId(c.job, HEAD, { approval: "r1" }), number: 1, headSha: HEAD, method: "squash", via: "owner", approval: "r1" };
    github.mergeRefusal = "Pull request is in draft state";
    expect(await EFFECTS.merge_pr(ctx, owner)).toEqual({ kind: "blocked", message: "Pull request is in draft state" });
    github.mergeRefusal = null;
    github.refs.set(`${repo}#factory/pr-1`, "f".repeat(40));
    expect(await EFFECTS.merge_pr(ctx, owner)).toEqual({ kind: "head_moved" });
    expect(github.merges).toHaveLength(0);
    const byHand = { ...ctx, gate: { ...ctx.gate, observed: { ...read, state: "merged" as const, mergedSha: "b".repeat(40), mergedBy: "jan" } } };
    expect(await EFFECTS.merge_pr(byHand, owner), "a human's merge of our head is the observer's to record").toEqual({ kind: "head_moved" });
  });

  test("pr_comment refuses a number that is not the job's PR, and edits the comment it finds by marker", async () => {
    const { c, github, deps, reader } = await withGreenPr();
    const loaded = await loadJobProgress(pg.db, c.job, NO_LIMIT);
    const p = { ...loaded, pr: loaded.pr && { ...loaded.pr, observed: { fingerprint: "0".repeat(16), state: "open" as const, author: github.bot.name } } };
    const ctx = { deps, p, reader: reader(), gate: null, observed: null };
    const comment = (number: number): Extract<Effect, { op: "pr_comment" }> => ({ op: "pr_comment", id: commentEffectId(c.job, number, "decided-x"), number, event: "decided", cause: "x" });
    expect(await EFFECTS.pr_comment(ctx, comment(2))).toEqual({ kind: "refused", reasons: ["#2 is not this job's pull request (#1)."] });
    expect(github.comments).toHaveLength(0);

    github.comments.push({ id: 1, number: 1, body: `${jobCommentMarker(c.job)} a human quoting the marker`, type: "User" }, { id: 2, number: 1, body: `${jobCommentMarker(c.job)}\nold`, type: "Bot" });
    expect(await EFFECTS.pr_comment(ctx, comment(1))).toEqual({ kind: "commented", commentId: 2, action: "edited" });
    expect(await EFFECTS.pr_comment(ctx, comment(1))).toEqual({ kind: "commented", commentId: 2, action: "edited" });
    expect(github.comments.map((cm) => [cm.id, cm.body.includes("old")])).toEqual([
      [1, false],
      [2, false],
    ]);
    expect(github.comments).toHaveLength(2);
  });

  async function mergedByOwner(base = "main") {
    const setup = await withGreenPr({ base });
    const { c, github, deps } = setup;
    github.files.set(1, [{ filename: "hello.txt", additions: 1, deletions: 0 }]);
    const mainBefore = github.refs.get(`${repo}#${base}`) ?? "";
    await advanceJob(deps, { job: c.job });
    expect(await recordIntent(pg.db, OWNER, c.job, { kind: "approve_merge", headSha: HEAD, requestId: randomUUID() })).toMatchObject({ ok: true });
    expect(await advanceJob(deps, { job: c.job }), "the merge run cannot afford main's read too, so it waits for the next").toMatchObject({ waiting: "watch" });
    const mergeSha = github.merges[0]?.sha ?? "";
    expect(github.commits.get(mergeSha)?.parents[0], "the fake lands the squash on main").toBe(mainBefore);
    return { ...setup, mergeSha, mainBefore, mergeId: `${c.job}#1` };
  }

  const redMain = (github: FakeGitHub, mergeSha: string) => {
    github.checkRuns.set(mergeSha, [{ id: 40, name: "main-only", status: "completed", conclusion: "failure", app: "github-actions" }]);
    const before = github.commits.get(mergeSha)?.parents[0];
    if (before && !github.checkRuns.has(before)) github.checkRuns.set(before, [{ id: 39, name: "main-only", status: "completed", conclusion: "success", app: "github-actions" }]);
  };
  const reverts = (github: FakeGitHub, mergeId: string, retry = false) => github.pulls.filter((pr) => pr.body.includes(revertMarker(mergeId, retry)));
  const watchEnds = async (c: Started<Claimed>) => (await jobFacts(c, "watch.ended")).map((e) => e.payload);
  const gotGets = (deps: JobDeps, gets: number[]): JobDeps => ({ ...deps, log: (msg, fields) => void (msg === "github.reads" && gets.push(fields?.gets as number)) });

  test("a crash after the revert PR is created finds it by marker and opens no second one", async () => {
    const { c, github, deps, mergeSha, mergeId, mainBefore } = await mergedByOwner();
    redMain(github, mergeSha);
    const crashing = { ...deps, crash: (point: string) => (point === "after-revert-created" ? Promise.reject(new Crashed(point)) : undefined) };
    await expect(advanceJob(crashing, { job: c.job })).rejects.toBeInstanceOf(Crashed);
    expect(reverts(github, mergeId)).toHaveLength(1);
    expect(await jobFacts(c, "effect.finished").then((f) => f.filter((e) => (e.payload as { effect_id: string }).effect_id === `revert:${mergeId}`)), "the crash came before the finish").toHaveLength(0);
    expect(await pg.db.select({ state: schema.merges.watchState }).from(schema.merges).where(eq(schema.merges.job, c.job)), "the card shows Reverting while the revert runs").toEqual([{ state: "reverting" }]);

    const gets: number[] = [];
    for (let run = 0; run < 3 && (await watchEnds(c)).length === 0; run++) await advanceJob(gotGets(deps, gets), { job: c.job });
    expect(github.graphqlOps.filter((op) => op === "RevertPull"), "the replay found the marked PR instead of asking GitHub again").toHaveLength(1);
    expect(reverts(github, mergeId)).toHaveLength(1);
    expect(github.merges.map((m) => m.number), "the revert merged without waiting for its CI").toEqual([1, 2]);
    expect(github.merges[1]?.message).toBe(`Reverted by Marshal Factory: main went red at ${mergeSha.slice(0, 7)} (main-only).`);
    expect(await watchEnds(c)).toEqual([{ merge_id: mergeId, state: "reverted", retry: false, compared_sha: mainBefore, detail: `Reverted in #2: main went red at ${mergeSha.slice(0, 7)} (main-only).`, revert_number: 2 }]);
    expect(Math.max(...gets), "each watch run stays within 8 GETs").toBeLessThanOrEqual(8);
    const [row] = await pg.db.select({ stage: schema.jobs.stage }).from(schema.jobs).where(eq(schema.jobs.id, c.job));
    expect(row?.stage, "the job stays merged").toBe("merged");
    expect(await pg.db.select({ state: schema.merges.watchState, revert: schema.merges.revertNumber }).from(schema.merges).where(eq(schema.merges.job, c.job))).toEqual([{ state: "reverted", revert: 2 }]);
    expect(github.comments.filter((cm) => cm.body.includes(jobCommentMarker(c.job))), "the status comment names the revert").toMatchObject([{ body: expect.stringContaining("Reverted in #2") }]);
  });

  test("a job that works from another branch merges there, watches it, and reverts there when it goes red, leaving main alone", async () => {
    const { c, github, deps, mergeSha, mergeId, mainBefore: developBefore } = await mergedByOwner("develop");
    const main = github.refs.get(`${repo}#main`);
    expect(github.refs.get(`${repo}#develop`)).toBe(mergeSha);
    redMain(github, mergeSha);
    for (let run = 0; run < 4 && (await watchEnds(c)).length === 0; run++) await advanceJob(deps, { job: c.job });
    expect(await watchEnds(c)).toMatchObject([{ merge_id: mergeId, state: "reverted", compared_sha: developBefore, detail: `Reverted in #2: develop went red at ${mergeSha.slice(0, 7)} (main-only).` }]);
    expect(reverts(github, mergeId)).toMatchObject([{ base: "develop" }]);
    expect(github.refs.get(`${repo}#main`)).toBe(main);
  });

  test("a revert PR whose files are not a subset is refused, and the owner's one Retry revert runs again", async () => {
    const { c, github, deps, mergeSha, mergeId } = await mergedByOwner();
    redMain(github, mergeSha);
    const crashing = { ...deps, crash: (point: string) => (point === "after-revert-created" ? Promise.reject(new Crashed(point)) : undefined) };
    await expect(advanceJob(crashing, { job: c.job })).rejects.toBeInstanceOf(Crashed);
    const [revert] = reverts(github, mergeId);
    github.files.set(revert?.number ?? 0, [{ filename: "hello.txt", additions: 0, deletions: 1 }, { filename: ".github/workflows/ci.yml", additions: 1, deletions: 0 }]);
    for (let run = 0; run < 3 && (await watchEnds(c)).length === 0; run++) await advanceJob(deps, { job: c.job });
    expect(github.merges.map((m) => m.number), "nothing but the original merged").toEqual([1]);
    expect(await watchEnds(c)).toMatchObject([{ state: "revert_failed", retry: false, revert_number: 2, detail: "The revert PR #2 touches files #1 did not: .github/workflows/ci.yml." }]);
    expect(await advanceJob(deps, { job: c.job }), "no automatic retry").toMatchObject({ waiting: "settled" });

    const requestId = randomUUID();
    expect(await recordIntent(pg.db, OWNER, c.job, { kind: "retry_revert", requestId })).toMatchObject({ ok: true });
    expect(await recordIntent(pg.db, OWNER, c.job, { kind: "retry_revert", requestId: randomUUID() }), "one retry per merge").toMatchObject({ ok: false, refusal: "not_allowed", revert: "already_retried" });
    for (let run = 0; run < 3 && (await watchEnds(c)).length === 1; run++) await advanceJob(deps, { job: c.job });
    expect((await watchEnds(c)).at(-1)).toMatchObject({ state: "reverted", retry: true, revert_number: 3 });
    expect([reverts(github, mergeId).map((pr) => pr.number), reverts(github, mergeId, true).map((pr) => pr.number)], "the retry opens a fresh revert PR").toEqual([[2], [3]]);
    expect(github.merges.map((m) => m.number)).toEqual([1, 3]);
  });

  test("a revert's merge is never watched", async () => {
    const { c, github, deps, mergeSha, mergeId } = await mergedByOwner();
    redMain(github, mergeSha);
    for (let run = 0; run < 3 && (await watchEnds(c)).length === 0; run++) await advanceJob(deps, { job: c.job });
    expect(github.merges).toHaveLength(2);
    redMain(github, github.merges[1]?.sha ?? "");
    const before = github.calls.length;
    expect(await advanceJob(deps, { job: c.job })).toMatchObject({ waiting: "settled" });
    expect(github.calls.slice(before).filter((call) => call.path.includes("/check-runs")), "nothing reads main at the revert's merge").toEqual([]);
    expect((await jobFacts(c, "merge.recorded")).map((e) => (e.payload as { number: number }).number), "a revert's merge writes no merge.recorded").toEqual([1]);
    expect(await watchEnds(c)).toHaveLength(1);
    expect(reverts(github, mergeId)).toHaveLength(1);
  });

  test("a main already red at parents[0] ends red_preexisting and opens no revert", async () => {
    const { c, github, deps, mergeSha, mainBefore } = await mergedByOwner();
    redMain(github, mergeSha);
    github.checkRuns.set(mainBefore, [{ id: 41, name: "main-only", status: "completed", conclusion: "failure", app: "github-actions" }]);
    await advanceJob(deps, { job: c.job });
    expect(await watchEnds(c)).toMatchObject([{ state: "red_preexisting", compared_sha: mainBefore, revert_number: null }]);
    expect(github.graphqlOps).not.toContain("RevertPull");
    expect(github.merges).toHaveLength(1);
  });

  test("a green main ends the watch green", async () => {
    const { c, github, deps, mergeSha } = await mergedByOwner();
    github.checkRuns.set(mergeSha, [{ id: 42, name: "test", status: "completed", conclusion: "success", app: "github-actions" }]);
    expect(await advanceJob(deps, { job: c.job })).toMatchObject({ waiting: "settled" });
    expect(await watchEnds(c)).toMatchObject([{ state: "green", compared_sha: null }]);
  });

  test("a PR someone else opened with the revert marker is never adopted as the revert", async () => {
    const { c, github, deps, mergeSha, mergeId } = await mergedByOwner();
    redMain(github, mergeSha);
    github.refs.set(`${repo}#someone/fake-revert`, "e".repeat(40));
    github.pulls.push({ repo, number: 2, head: "someone/fake-revert", base: "main", title: "Revert", body: revertMarker(mergeId, false), state: "open", merged: null, draft: false, mergeable: true, author: "mallory" });
    github.files.set(2, [{ filename: "hello.txt", additions: 5, deletions: 0 }]);
    for (let run = 0; run < 3 && (await watchEnds(c)).length === 0; run++) await advanceJob(deps, { job: c.job });
    expect(github.graphqlOps.filter((op) => op === "RevertPull"), "the factory opened its own revert").toHaveLength(1);
    expect(github.merges.map((m) => m.number), "the foreign PR never merged").toEqual([1, 3]);
    expect(await watchEnds(c)).toMatchObject([{ state: "reverted", revert_number: 3 }]);
  });

  test("a revert past one page of files is refused, never assumed a subset, so every merge_revert run stays within 8 GETs", async () => {
    const { c, github, deps, mergeSha } = await mergedByOwner();
    github.files.set(1, Array.from({ length: 100 }, (_, i) => ({ filename: `f${i}.txt`, additions: 1, deletions: 0 })));
    redMain(github, mergeSha);
    const gets: number[] = [];
    for (let run = 0; run < 3 && (await watchEnds(c)).length === 0; run++) await advanceJob(gotGets(deps, gets), { job: c.job });
    expect(await watchEnds(c)).toMatchObject([{ state: "revert_failed", detail: "#1 or its revert #2 changes more files than the factory can check in one run, so a human merges the revert." }]);
    expect(github.merges).toHaveLength(1);
    expect(Math.max(...gets)).toBeLessThanOrEqual(8);
  });

  test("merge_revert pins its PUT to the head revert_pr returned, and a revert PR someone pushed to is refused", async () => {
    const { c, github, deps, mergeSha, mergeId } = await mergedByOwner();
    redMain(github, mergeSha);
    const crashing = { ...deps, crash: (point: string) => (point === "after-revert-created" ? Promise.reject(new Crashed(point)) : undefined) };
    await expect(advanceJob(crashing, { job: c.job })).rejects.toBeInstanceOf(Crashed);
    const [revert] = reverts(github, mergeId);
    await advanceJob(deps, { job: c.job });
    const opened = (await jobFacts(c, "effect.finished")).map((e) => e.payload as { effect_id: string; result: { headSha?: string } }).find((e) => e.effect_id === `revert:${mergeId}`);
    expect(opened?.result.headSha).toBe(github.headOf(revert?.number ?? 0));
    expect(await watchEnds(c), "the replay run cannot afford merge_revert's reads too").toEqual([]);
    github.refs.set(`${repo}#${revert?.head}`, "f".repeat(40));
    for (let run = 0; run < 3 && (await watchEnds(c)).length === 0; run++) await advanceJob(deps, { job: c.job });
    expect(await watchEnds(c)).toMatchObject([{ state: "revert_failed", detail: expect.stringContaining("head moved") }]);
    expect(github.merges).toHaveLength(1);
  });

  test("a replay after the revert PR was created refuses it when someone pushed to it in between, even a signed commit claiming the bot", async () => {
    const { c, github, deps, mergeSha, mergeId } = await mergedByOwner();
    redMain(github, mergeSha);
    const crashing = { ...deps, crash: (point: string) => (point === "after-revert-created" ? Promise.reject(new Crashed(point)) : undefined) };
    await expect(advanceJob(crashing, { job: c.job })).rejects.toBeInstanceOf(Crashed);
    const [revert] = reverts(github, mergeId);
    const forged = { name: github.bot.name, email: "collaborator@example.com" };
    github.pushAsHuman(repo, revert?.head ?? "", { "hello.txt": "changed\n" }, { claimedAs: forged, signed: true });
    for (let run = 0; run < 3 && (await watchEnds(c)).length === 0; run++) await advanceJob(deps, { job: c.job });
    expect(await watchEnds(c)).toMatchObject([{ state: "revert_failed", detail: `The revert PR #${revert?.number} has a commit the factory did not make, so it is not merged.` }]);
    expect(github.merges).toHaveLength(1);
  });

  describe("takeover beside the reactor", () => {
    const ALICE = { actor: actorOf("alice"), role: "member" } as const;
    const takeOver = (job: Started<Claimed>["job"]) => recordIntent(pg.db, ALICE, job, { kind: "take_over", displaces: null, requestId: randomUUID() });
    const turnsOf = async (c: Started<Claimed>) => (await readStream(pg.db, `attempt:${c.job}#1`)).filter((e) => e.type === "turn.requested").map((e) => e.payload as { cause?: { kind: string } });

    test("a crash before the GitHub merge leaves the merge effect started, no PUT, and jobs.merging set, so a take over is refused merging", async () => {
      const { c, github, deps } = await withGreenPr();
      await advanceJob(deps, { job: c.job });
      expect(await recordIntent(pg.db, OWNER, c.job, { kind: "approve_merge", headSha: HEAD, requestId: randomUUID() })).toMatchObject({ ok: true });
      const crashing = { ...deps, crash: (point: string) => (point === "before-github-merge" ? Promise.reject(new Crashed(point)) : undefined) };
      await expect(advanceJob(crashing, { job: c.job })).rejects.toBeInstanceOf(Crashed);
      expect(puts(github), "no PUT reached GitHub").toHaveLength(0);
      expect((await jobFacts(c, "effect.started")).filter((e) => (e.payload as { args: { op: string } }).args.op === "merge_pr"), "the merge effect started").toHaveLength(1);
      const [row] = await pg.db.select({ merging: schema.jobs.merging }).from(schema.jobs).where(eq(schema.jobs.id, c.job));
      expect(row?.merging).toMatch(new RegExp(`^merge:${c.job}:${HEAD}:`));
      expect(await takeOver(c.job)).toEqual({ ok: false, refusal: "merging" });
      expect(JOB_CRASH_POINTS).toContain("before-github-merge");
    });

    test("a held job whose head is red gets no ci_fix turn, and after the hand back it gets its round", async () => {
      const { c, github, deps } = await withGreenPr();
      github.checkRuns.set(HEAD, [{ id: 3, name: "test", status: "completed", conclusion: "failure", app: "github-actions" }]);
      expect(await takeOver(c.job)).toMatchObject({ ok: true });
      expect(await advanceJob(deps, { job: c.job })).toMatchObject({ waiting: expect.any(String) });
      expect((await jobFacts(c, "merge.decided")).map((e) => (e.payload as { head_sha: string }).head_sha), "the decision is recorded while held").toEqual([HEAD]);
      expect((await turnsOf(c)).map((t) => t.cause?.kind ?? "start"), "no loop turn while held").toEqual(["start"]);
      expect(await recordIntent(pg.db, ALICE, c.job, { kind: "hand_back", note: null, requestId: randomUUID() })).toMatchObject({ ok: true });
      await advanceJob(deps, { job: c.job });
      expect((await turnsOf(c)).map((t) => t.cause?.kind ?? "start"), "the red head's round, which the hold kept unspent").toEqual(["start", "ci_fix"]);
    });

    test("a take over while a turn is live lets it continue, and once it ends done its PR is dispatched while held", async () => {
      const claimed: Started<Claimed> = await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Create hello.txt", repo, claimedBy: "owner" }, NO_LIMIT).then(started);
      for (const fact of attachedOn("main").slice(0, 4)) expect(await recordTurnFact(pg.db, await loadTurnProgress(pg.db, claimed.turn), fact)).toBe("recorded");
      expect(await takeOver(claimed.job)).toMatchObject({ ok: true });
      expect((await loadTurnProgress(pg.db, claimed.turn)).turn.life.phase, "the turn continues").toBe("running");
      await recordTurnFact(pg.db, await loadTurnProgress(pg.db, claimed.turn), { kind: "turn_ended", outcome: "done", lastSeq: 0, costUsd: null });
      const startedTasks: string[] = [];
      const { deps } = await withGreenPr();
      const tasks = { ...deps.tasks, start: async (name: string) => (startedTasks.push(name), { runId: `trn-${startedTasks.length}` }) };
      await advanceJob({ ...deps, tasks }, { job: claimed.job });
      expect(startedTasks, "dispatch_pr is world, so a hold does not keep a finished turn's PR").toContain("openPr");
    });
  });
});
