import { actorOf, BUGBOT_PENDING, BUGBOT_WAIT_MS, decideMerge, DEFAULT_REPO_POLICY, type Effect, mergeEffectId, mergeGate, mergeInputOf, RepoFullName, SandboxId, settleMoveId, SnapshotId } from "@factory/core";
import { observation } from "@factory/core/progress-fixture";
import { sandboxReleased } from "@factory/events";
import { describeDb, freshDatabase, type TestDatabase, NO_LIMIT, started } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { startEffect } from "./effects";
import { recordIntent } from "./intents";
import { claimJob } from "./jobs";
import { loadJobProgress, recordJobFact } from "./job-progress";
import { migrate } from "./migrate";
import { createDatabase, type Database } from "./pool";
import { readStream } from "./read";
import { loadPrHandoff, recordPrResult } from "./pr";
import { seedRepo, setRepoPolicy } from "./repos";
import { retryFailedJob } from "./retry-fixture";
import { jobStream } from "./streams";
import { loadTurnProgress, recordTurnFact, type TurnFact } from "./turns";
import { moveStageNow } from "./testing";

const OWNER = { actor: actorOf("owner"), role: "owner" } as const;

const sandboxId = SandboxId.parse("sbx-prog1");

describeDb("loadJobProgress and recordJobFact on Postgres", () => {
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

  async function failedTurn() {
    const c = await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Fail", repo: RepoFullName.parse("acme/web"), claimedBy: "owner" }, NO_LIMIT).then(started);
    for (const fact of [
      { kind: "sandbox_reserved", name: "fx-prog", recipeHash: null, baseBranch: "main" },
      { kind: "sandbox_attached", name: "fx-prog", sandboxId, snapshotId: SnapshotId.parse("snp-prog1"), credential: "proxy" },
      { kind: "turn_ended", outcome: "failed_start", lastSeq: 0, costUsd: null },
    ] satisfies TurnFact[]) {
      expect(await recordTurnFact(pg.db, await loadTurnProgress(pg.db, c.turn), fact)).toBe("recorded");
    }
    return c;
  }

  test("loadJobProgress folds the stage cause, the sandbox and the turn", async () => {
    const c = await failedTurn();
    const p = await loadJobProgress(pg.db, c.job, NO_LIMIT);
    expect(p.job).toMatchObject({ stage: "failed", stageCause: "turn_failed" });
    expect(p.attempt).toMatchObject({ sandbox: { state: "attached", sandboxId }, released: false, turns: [{ id: c.turn, n: 1, state: "failed", dispatch: null, pr: "none" }] });
    expect(p.live).toBeNull();
    expect(p.wake.version, "turn 1's request and turn_ended each woke the job").toBe(2);
  });

  test("recordJobFact returns conflict when the job stream moved", async () => {
    const c = await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Stop", repo: RepoFullName.parse("acme/web"), claimedBy: "owner" }, NO_LIMIT).then(started);
    for (const fact of [
      { kind: "sandbox_reserved", name: "fx-prog", recipeHash: null, baseBranch: "main" },
      { kind: "sandbox_attached", name: "fx-prog", sandboxId, snapshotId: SnapshotId.parse("snp-prog1"), credential: "proxy" },
    ] satisfies TurnFact[]) {
      await recordTurnFact(pg.db, await loadTurnProgress(pg.db, c.turn), fact);
    }
    const stale = await loadJobProgress(pg.db, c.job, NO_LIMIT);
    await recordTurnFact(pg.db, await loadTurnProgress(pg.db, c.turn), { kind: "turn_ended", outcome: "cancelled", lastSeq: 0, costUsd: null });

    expect(await recordJobFact(pg.db, stale, { kind: "sandbox_released", sandboxId })).toBe("conflict");
    const fresh = await loadJobProgress(pg.db, c.job, NO_LIMIT);
    expect(await recordJobFact(pg.db, fresh, { kind: "sandbox_released", sandboxId })).toBe("recorded");
    expect(await recordJobFact(pg.db, fresh, { kind: "sandbox_released", sandboxId }), "the per-attempt key returns the first").toBe("already");
    expect((await readStream(pg.db, jobStream(c.job))).filter((e) => e.type === sandboxReleased.type)).toHaveLength(1);
    expect((await loadJobProgress(pg.db, c.job, NO_LIMIT)).attempt.released).toBe(true);
  });

  test("a pr.dispatched recorded after its run's pr.opened leaves the turn opened", async () => {
    const c = await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Open", repo: RepoFullName.parse("acme/web"), claimedBy: "owner" }, NO_LIMIT).then(started);
    await recordTurnFact(pg.db, await loadTurnProgress(pg.db, c.turn), { kind: "sandbox_reserved", name: "fx-prog", recipeHash: null, baseBranch: "main" });
    await recordTurnFact(pg.db, await loadTurnProgress(pg.db, c.turn), { kind: "sandbox_attached", name: "fx-prog", sandboxId, snapshotId: SnapshotId.parse("snp-prog1"), credential: "proxy" });
    await recordTurnFact(pg.db, await loadTurnProgress(pg.db, c.turn), { kind: "workspace_prepared", path: "/workspace/p", baseSha: "c".repeat(40), mode: "clone" });
    await recordTurnFact(pg.db, await loadTurnProgress(pg.db, c.turn), { kind: "turn_started", runId: "trn-t", sandboxId, deadline: new Date(Date.now() + 60_000), credential: "proxy" });
    await recordTurnFact(pg.db, await loadTurnProgress(pg.db, c.turn), { kind: "turn_ended", outcome: "done", lastSeq: 0, costUsd: null });
    const handoff = await loadPrHandoff(pg.db, { job: c.job, attempt: c.attempt, turn: c.turn, requestSeq: null });
    await recordPrResult(pg.db, handoff, { kind: "opened", number: 7, url: "https://github.com/acme/web/pull/7", headSha: "d".repeat(40) }, "trn-pr-1");
    await recordTurnFact(pg.db, await loadTurnProgress(pg.db, c.turn), { kind: "pr_dispatched", requestSeq: null, runId: "trn-pr-1", generation: 1 });
    expect((await loadJobProgress(pg.db, c.job, NO_LIMIT)).attempt.turns).toMatchObject([{ pr: "opened" }]);
  });

  test("a repo that requires Bugbot hands over a PR whose Bugbot is pending past 10 minutes with the Bugbot wait among its reasons, and leaves the owner's Merge open", async () => {
    const repo = RepoFullName.parse("acme/bugbot");
    await seedRepo(pg.db, repo);
    const requireBugbot = async (on: boolean) => (await setRepoPolicy(pg.db, { repo, next: { ...DEFAULT_REPO_POLICY, requireBugbot: on }, by: OWNER.actor, requestId: randomUUID() })).kind;
    expect(await requireBugbot(true)).toBe("changed");
    const c = await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Gate", repo, claimedBy: "owner" }, NO_LIMIT).then(started);
    await recordTurnFact(pg.db, await loadTurnProgress(pg.db, c.turn), { kind: "sandbox_reserved", name: "fx-bugbot", recipeHash: null, baseBranch: "main" });
    await recordTurnFact(pg.db, await loadTurnProgress(pg.db, c.turn), { kind: "sandbox_attached", name: "fx-bugbot", sandboxId, snapshotId: SnapshotId.parse("snp-prog1"), credential: "proxy" });
    await recordTurnFact(pg.db, await loadTurnProgress(pg.db, c.turn), { kind: "workspace_prepared", path: "/workspace/b", baseSha: "c".repeat(40), mode: "clone" });
    await recordTurnFact(pg.db, await loadTurnProgress(pg.db, c.turn), { kind: "turn_started", runId: "trn-b", sandboxId, deadline: new Date(Date.now() + 60_000), credential: "proxy" });
    await recordTurnFact(pg.db, await loadTurnProgress(pg.db, c.turn), { kind: "turn_ended", outcome: "done", lastSeq: 0, costUsd: null });
    const head = "e".repeat(40);
    const handoff = await loadPrHandoff(pg.db, { job: c.job, attempt: c.attempt, turn: c.turn, requestSeq: null });
    await recordPrResult(pg.db, handoff, { kind: "opened", number: 9, url: "https://github.com/acme/bugbot/pull/9", headSha: head }, "trn-pr-b");

    const pastWait = new Date(Date.now() + BUGBOT_WAIT_MS + 60_000);
    const read = observation({ at: pastWait, number: 9, headSha: head, checks: { kind: "read", value: { kind: "success", names: ["test"] } }, bugbot: { state: "pending" } });
    const required = await loadJobProgress(pg.db, c.job, NO_LIMIT);
    expect(required.policy.requireBugbot).toBe(true);
    const input = mergeInputOf(required, read, pastWait);
    expect(decideMerge(input)).toMatchObject({ outcome: "handover", reasons: [expect.anything(), BUGBOT_PENDING] });
    expect(mergeGate(input, "auto")).toContain(BUGBOT_PENDING);
    expect(mergeGate(input, "owner"), "the owner's Merge is never held for Bugbot").toEqual([]);

    expect(await requireBugbot(false)).toBe("changed");
    const lifted = await loadJobProgress(pg.db, c.job, NO_LIMIT);
    expect(lifted.policy.requireBugbot).toBe(false);
    expect(decideMerge(mergeInputOf(lifted, read, pastWait)).reasons).not.toContain(BUGBOT_PENDING);
  });

  const claim = (task: string) => claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task, repo: RepoFullName.parse("acme/web"), claimedBy: "owner" }, NO_LIMIT).then(started);
  const fail = (job: Parameters<typeof retryFailedJob>[1]) => pg.db.transaction((tx) => moveStageNow(tx, job, { stage: "failed", eventId: settleMoveId("stop", job, 1) }));

  test("a stop, a steer and an interrupt of attempt 1 are absent from attempt 2's progress", async () => {
    const c = await claim("Controls");
    for (const intent of [
      { kind: "steer", text: "Use tabs.", requestId: randomUUID() },
      { kind: "interrupt", requestId: randomUUID() },
      { kind: "stop", requestId: randomUUID(), reason: "owner" },
    ] as const) expect(await recordIntent(pg.db, OWNER, c.job, intent)).toMatchObject({ ok: true });
    const first = await loadJobProgress(pg.db, c.job, NO_LIMIT);
    expect(first.intents.stop).not.toBeNull();
    expect(first.intents.controls.map((control) => control.kind)).toEqual(["steer", "interrupt"]);

    await fail(c.job);
    await retryFailedJob(pg.db, c.job);
    const second = await loadJobProgress(pg.db, c.job, NO_LIMIT);
    expect(second.attempt.n).toBe(2 as never);
    expect(second.intents.stop, "attempt 1's stop would settle attempt 2 failed before its first turn").toBeNull();
    expect(second.intents.controls, "attempt 1's steer would be sent again").toEqual([]);

    expect(await recordIntent(pg.db, OWNER, c.job, { kind: "stop", requestId: randomUUID(), reason: "owner" })).toMatchObject({ ok: true });
    expect((await loadJobProgress(pg.db, c.job, NO_LIMIT)).intents.stop, "attempt 2's own stop").not.toBeNull();
  });

  test("a merge effect of attempt 1 does not block attempt 2's merge", async () => {
    const c = await claim("Merge");
    const head = "e".repeat(40);
    const merge = (n: number): Effect => ({ op: "merge_pr", id: mergeEffectId(c.job, head, "auto"), number: n, headSha: head, method: "squash", via: "auto", approval: null });
    const now = new Date();
    expect(await startEffect(pg.db, await loadJobProgress(pg.db, c.job, NO_LIMIT), merge(3), 1, "trn-merge-1", now)).toBe("recorded");
    expect([...(await loadJobProgress(pg.db, c.job, NO_LIMIT)).effects.values()]).toMatchObject([{ state: { state: "in_flight" } }]);

    await fail(c.job);
    await retryFailedJob(pg.db, c.job);
    const second = await loadJobProgress(pg.db, c.job, NO_LIMIT);
    expect([...second.effects.keys()], "attempt 1's open merge would hold wantedMerge for attempt 2").toEqual([]);
    const attempt2 = { ...merge(4), id: mergeEffectId(c.job, "f".repeat(40), "auto"), headSha: "f".repeat(40) };
    expect(await startEffect(pg.db, second, attempt2, 1, "trn-merge-2", now)).toBe("recorded");
    expect([...(await loadJobProgress(pg.db, c.job, NO_LIMIT)).effects.keys()]).toEqual([attempt2.id]);
  });
});
