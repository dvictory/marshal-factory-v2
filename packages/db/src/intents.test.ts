import { type Actor, type ActorId, actorOf, agentQuestionId, AttemptNumber, boardCard, CommandId, COMMANDS_PARAGRAPH, type Effect, factoryEventId, freshRunMemory, inboxItemOf, ItemKey, jobActions, factoryQuestionId, type JobId, mergeEffectId, nextJobStep, principalOf, RepoFullName, reportMoveId, SandboxId, settleMoveId, SnapshotId, type TurnId } from "@factory/core";
import { commandEnded, commandRequested, driverChanged, mergeApproved, type ParsedLine, prFailed, turnEnded, turnRequested } from "@factory/events";
import { describeDb, freshDatabase, NO_LIMIT, started, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { loadBoardRow } from "./board";
import { startEffect } from "./effects";
import { recordIntent, submitIntent } from "./intents";
import { loadJobProgress, recordJobFact } from "./job-progress";
import { claimJob } from "./jobs";
import { moveStageNow, seatMember } from "./testing";
import { migrate } from "./migrate";
import { createDatabase, type Database } from "./pool";
import { readStream } from "./read";
import { seedRepo } from "./repos";
import { retryFailedJob } from "./retry-fixture";
import { jobs } from "./schema";
import { moveStage } from "./stage";
import { insertEvents } from "./store";
import { attemptStream, jobStream } from "./streams";
import { appendTurnLines } from "./turn-log";
import { loadTurnProgress, recordTurnFact, type TurnFact } from "./turns";

const OWNER = { actor: actorOf("owner"), role: "owner" } as const;

const sandboxId = SandboxId.parse("sbx-intent1");

describeDb("recordIntent answers on Postgres", () => {
  let database: TestDatabase;
  let pg: Database;

  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 6);
    await seedRepo(pg.db, RepoFullName.parse("acme/web"));
    for (const member of ["alice", "bob"]) await seatMember(pg.db, actorOf(member));
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  async function waitingJob() {
    const c = started(await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Rename the key", repo: RepoFullName.parse("acme/web"), claimedBy: "owner" }, NO_LIMIT));
    for (const fact of [
      { kind: "sandbox_reserved", name: "fx-intent", recipeHash: null, baseBranch: "main" },
      { kind: "sandbox_attached", name: "fx-intent", sandboxId, snapshotId: SnapshotId.parse("snp-intent1"), credential: "proxy" },
      { kind: "workspace_prepared", path: "/workspace/intent", baseSha: "d".repeat(40), mode: "clone" },
      { kind: "turn_started", runId: "trn-1", sandboxId, deadline: new Date(Date.now() + 60_000), credential: "proxy" },
    ] satisfies TurnFact[]) {
      await recordTurnFact(pg.db, await loadTurnProgress(pg.db, c.turn), fact);
    }
    const lines: ParsedLine[] = [
      { kind: "event", seq: 1, event: { type: "session.ready", payload: { harness: "claude", harness_version: "1", session_id: "ses-1", resumed: false, mode: "m" } } },
      { kind: "event", seq: 2, event: { type: "stage.reported", payload: { stage: "waiting", summary: "two names fit", question: { text: "Which name?", options: ["max_items", "limit"] } } } },
    ];
    await pg.db.transaction(async (tx) => {
      const rows = await appendTurnLines(tx, { job: c.job, turn: c.turn }, lines);
      const report = rows.at(-1)!;
      await moveStage(tx, c.job, { stage: "waiting", at: report.createdAt, eventId: reportMoveId(c.turn, report.seq) });
    });
    await recordTurnFact(pg.db, await loadTurnProgress(pg.db, c.turn), { kind: "turn_ended", outcome: "done", lastSeq: 2, costUsd: null });
    return { ...c, question: agentQuestionId(c.turn as TurnId, 2) };
  }

  const answer = (option: number | null, text: string) => ({ kind: "answer" as const, option, text, requestId: randomUUID() });
  const answers = async (job: JobId) => (await readStream(pg.db, jobStream(job))).filter((e) => e.type === "answer.recorded");

  test("a second answer returns already_answered with the first text", async () => {
    const w = await waitingJob();
    const [row] = await pg.db.select({ stage: jobs.stage, question: jobs.question }).from(jobs).where(eq(jobs.id, w.job));
    expect(row).toMatchObject({ stage: "waiting", question: { id: w.question, source: "agent", options: ["max_items", "limit"] } });

    const first = await recordIntent(pg.db, OWNER, w.job, { ...answer(1, "keep it short"), questionId: w.question });
    expect(first).toEqual({ ok: true, intent: `answer:${w.job}:${w.question}` });
    const second = await recordIntent(pg.db, OWNER, w.job, { ...answer(0, "the other one"), questionId: w.question });
    expect(second).toEqual({ ok: false, refusal: "already_answered", answer: { questionId: w.question, option: 1, text: "keep it short", by: "user:owner" } });
    expect(await answers(w.job)).toHaveLength(1);

    const racing = await waitingJob();
    const both = await Promise.all([0, 1].map((option) => recordIntent(pg.db, OWNER, racing.job, { ...answer(option, ""), questionId: racing.question })));
    expect(both.filter((r) => r.ok), "two tabs answering at once record one answer").toHaveLength(1);
    expect(both.filter((r) => !r.ok && r.refusal === "already_answered")).toHaveLength(1);
    expect(await answers(racing.job)).toHaveLength(1);
  });

  test("an answer after the stage left waiting is question_closed", async () => {
    const w = await waitingJob();
    expect(await pg.db.transaction((tx) => moveStageNow(tx, w.job, { stage: "implementing", eventId: reportMoveId(w.turn, 9) }))).toMatchObject({ outcome: "apply" });
    expect(await recordIntent(pg.db, OWNER, w.job, { ...answer(0, ""), questionId: w.question })).toEqual({ ok: false, refusal: "question_closed" });
    expect(await answers(w.job)).toEqual([]);

    const other = await waitingJob();
    const [row] = await pg.db.select({ stage: jobs.stage }).from(jobs).where(eq(jobs.id, other.job));
    expect(row?.stage).toBe("waiting");
    const stale = agentQuestionId(other.turn as TurnId, 1);
    expect(await recordIntent(pg.db, OWNER, other.job, { ...answer(0, ""), questionId: stale }), "a question that is not the open one is closed").toEqual({ ok: false, refusal: "question_closed" });
  });

  test("an option the question never offered is refused as not_an_option and records nothing", async () => {
    const w = await waitingJob();
    expect(await recordIntent(pg.db, OWNER, w.job, { ...answer(2, ""), questionId: w.question })).toEqual({ ok: false, refusal: "not_an_option" });
    expect(await answers(w.job)).toEqual([]);
    expect(await recordIntent(pg.db, OWNER, w.job, { ...answer(1, ""), questionId: w.question }), "the question stays open for a real option").toMatchObject({ ok: true });

    const c = started(await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Explain", repo: RepoFullName.parse("acme/web"), claimedBy: "owner" }, NO_LIMIT));
    await pg.db.transaction(async (tx) => {
      const [row] = await insertEvents(tx, attemptStream(c.job, c.attempt), [{ type: prFailed, source: "test", payload: { turn_id: c.turn, reason: "no_changes", detail: "none" } }]);
      await moveStage(tx, c.job, { stage: "waiting", at: row!.createdAt, eventId: factoryEventId("pr_result", "waiting", c.turn) });
    });
    const refusal = { ...answer(0, ""), questionId: factoryQuestionId(c.turn) };
    expect(await recordIntent(pg.db, OWNER, c.job, refusal), "the factory's question offers no options").toEqual({ ok: false, refusal: "not_an_option" });
  });

  describe("controls", () => {
    const claim = async () => started(await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Add a README", repo: RepoFullName.parse("acme/web"), claimedBy: "owner" }, NO_LIMIT));
    const controls = async (job: JobId) => (await readStream(pg.db, jobStream(job))).filter((e) => e.type === "control.requested");
    const stop = () => ({ kind: "stop" as const, requestId: randomUUID(), reason: "owner" as const });

    test("a second stop returns the first intent", async () => {
      const c = await claim();
      const first = await recordIntent(pg.db, OWNER, c.job, stop());
      expect(first).toEqual({ ok: true, intent: `control-stop:${c.job}` });
      expect(await recordIntent(pg.db, OWNER, c.job, stop()), "a double click with a new request id").toEqual(first);
      const racing = await Promise.all([stop(), stop(), { kind: "stop" as const, requestId: null, reason: "pr_closed" as const }].map((s) => recordIntent(pg.db, OWNER, c.job, s)));
      expect(racing).toEqual([first, first, first]);
      const [row] = await controls(c.job);
      expect(await controls(c.job), "one stop per job, ever, and the first reason wins").toHaveLength(1);
      expect(row?.payload).toMatchObject({ kind: "stop", reason: "owner", by: "user:owner" });
      expect((await pg.db.select({ at: jobs.stopRequestedAt }).from(jobs).where(eq(jobs.id, c.job)))[0]?.at).toEqual(row!.createdAt);
    });

    test("attempt 1's stop key is still control-stop:<job>, and attempt 2's is control-stop-a2:<job> and writes", async () => {
      const c = await claim();
      expect(await recordIntent(pg.db, OWNER, c.job, stop())).toEqual({ ok: true, intent: `control-stop:${c.job}` });
      await pg.db.transaction((tx) => moveStageNow(tx, c.job, { stage: "failed", eventId: settleMoveId("stop", c.job, 1) }));
      await retryFailedJob(pg.db, c.job);
      expect(await recordIntent(pg.db, OWNER, c.job, { kind: "steer", text: "Use tabs.", requestId: randomUUID() }), "attempt 1's stop does not stop attempt 2").toMatchObject({ ok: true });
      expect(await recordIntent(pg.db, OWNER, c.job, stop())).toEqual({ ok: true, intent: `control-stop-a2:${c.job}` });
      const stops = (await controls(c.job)).filter((e) => (e.payload as { kind: string }).kind === "stop");
      expect(stops.map((e) => e.idempotencyKey)).toEqual([`control-stop:${c.job}`, `control-stop-a2:${c.job}`]);
      expect(stops[0]!.payload, "attempt 1 stays unstamped").not.toHaveProperty("attempt");
      expect(stops[1]!.payload).toMatchObject({ attempt: 2 });
      expect((await pg.db.select({ at: jobs.stopRequestedAt }).from(jobs).where(eq(jobs.id, c.job)))[0]?.at).toEqual(stops[1]!.createdAt);
      expect(await recordIntent(pg.db, OWNER, c.job, stop()), "a second stop of attempt 2 returns the first").toEqual({ ok: true, intent: `control-stop-a2:${c.job}` });
    });

    test("a control id carries the time it was recorded under the job lock, so the driver applies controls in the order they were recorded", async () => {
      const c = await claim();
      const requestIds = [randomUUID(), randomUUID(), randomUUID()];
      for (const requestId of requestIds) expect(await recordIntent(pg.db, OWNER, c.job, { kind: "steer", text: "Use two spaces.", requestId })).toMatchObject({ ok: true });
      const rows = await controls(c.job);
      const ids = rows.map((r) => (r.payload as { control_id: string }).control_id);
      expect([...ids].sort(), "name order is the order the controls were recorded in").toEqual(ids);
      for (const [i, row] of rows.entries()) expect(Number(ids[i]!.slice(0, 13)), "the id's time is read in the recording transaction").toBeGreaterThanOrEqual(row.createdAt.getTime());
      expect(await recordIntent(pg.db, OWNER, c.job, { kind: "steer", text: "again", requestId: requestIds[0]! }), "a retried request records nothing new").toEqual({ ok: true, intent: `control:${c.job}:${requestIds[0]}` });
      expect(await controls(c.job)).toHaveLength(3);
    });

    test("a waiting or stopped job takes no steer or interrupt, and a terminal job takes no stop", async () => {
      const w = await waitingJob();
      expect(await recordIntent(pg.db, OWNER, w.job, { kind: "steer", text: "go", requestId: randomUUID() })).toEqual({ ok: false, refusal: "no_control", stage: "waiting" });
      expect(await recordIntent(pg.db, OWNER, w.job, stop()), "a waiting job can still be stopped").toMatchObject({ ok: true });
      expect(await recordIntent(pg.db, OWNER, w.job, { kind: "interrupt", requestId: randomUUID() })).toEqual({ ok: false, refusal: "already_stopped" });

      const c = await claim();
      await pg.db.transaction((tx) => moveStageNow(tx, c.job, { stage: "failed", eventId: factoryEventId("turn_failed", c.turn) }));
      expect(await recordIntent(pg.db, OWNER, c.job, stop())).toEqual({ ok: false, refusal: "no_control", stage: "failed" });
      expect(await controls(c.job)).toEqual([]);
    });
  });

  describe("dismiss", () => {
    const dismissals = async (job: JobId) => (await readStream(pg.db, jobStream(job))).filter((e) => e.type === "attention.dismissed");
    const card = async (job: JobId) => boardCard((await loadBoardRow(pg.db, job))!);
    const dismiss = (itemKey: string) => ({ kind: "dismiss" as const, itemKey: ItemKey.parse(itemKey), requestId: randomUUID() });

    test("dismiss with a stale item key returns item_changed", async () => {
      const c = started(await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Add a README", repo: RepoFullName.parse("acme/web"), claimedBy: "owner" }, NO_LIMIT));
      await pg.db.transaction((tx) => moveStageNow(tx, c.job, { stage: "failed", eventId: settleMoveId("stop", c.job, 1) }));
      const first = (await card(c.job)).acts.dismissible!;
      expect(first).toBe(ItemKey.parse(`failed:${c.job}#1:stop:${c.job}#1`));
      await retryFailedJob(pg.db, c.job);
      await pg.db.transaction((tx) => moveStageNow(tx, c.job, { stage: "failed", eventId: settleMoveId("stop", c.job, 2) }));
      const second = (await card(c.job)).acts.dismissible!;

      expect(await recordIntent(pg.db, OWNER, c.job, dismiss(first)), "attempt 1's item is gone").toEqual({ ok: false, refusal: "item_changed" });
      expect(await dismissals(c.job)).toEqual([]);

      const recorded = await recordIntent(pg.db, OWNER, c.job, dismiss(second));
      expect(recorded).toEqual({ ok: true, intent: `dismiss:${c.job}:${second}` });
      expect(await recordIntent(pg.db, OWNER, c.job, dismiss(second)), "a second press returns the first").toEqual(recorded);
      expect((await dismissals(c.job)).map((e) => e.payload)).toEqual([expect.objectContaining({ attempt: 2, item_key: second, by: OWNER.actor })]);
      expect(inboxItemOf(await card(c.job), new Date()), "the dismissed item is hidden").toBeNull();
      expect(jobActions((await card(c.job)).acts, OWNER).retryJob, "and Retry is still offered on the job").toBe(true);
    });

    test("a question cannot be dismissed", async () => {
      const w = await waitingJob();
      const key = `question:${w.job}#1:${w.question}`;
      expect(inboxItemOf(await card(w.job), new Date())?.key).toBe(ItemKey.parse(key));
      expect(await recordIntent(pg.db, OWNER, w.job, dismiss(key))).toEqual({ ok: false, refusal: "not_allowed", dismiss: "not_offered" });
      expect(await dismissals(w.job)).toEqual([]);
    });
  });

  describe("takeover", () => {
    const ALICE = { actor: actorOf("alice"), role: "member" } as const;
    const BOB = { actor: actorOf("bob"), role: "member" } as const;
    const HEAD = "a".repeat(40);
    const claim = async () => started(await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Add a README", repo: RepoFullName.parse("acme/web"), claimedBy: "owner" }, NO_LIMIT));
    const OTHER_OWNER = { actor: actorOf("owner-2"), role: "owner" } as const;
    const takeOver = (me: Actor, job: JobId, displaces: ActorId | null = null, requestId = randomUUID()) => recordIntent(pg.db, me, job, { kind: "take_over", displaces, requestId });
    const handBack = (me: Actor, job: JobId, note: string | null = null, requestId = randomUUID()) => recordIntent(pg.db, me, job, { kind: "hand_back", note, requestId });
    const factsOf = async (job: JobId, type: string) => (await readStream(pg.db, jobStream(job))).filter((e) => e.type === type);
    const held = async (job: JobId) => (await pg.db.select({ driver: jobs.driver, since: jobs.driverSince, activeAt: jobs.driverActiveAt }).from(jobs).where(eq(jobs.id, job)))[0];
    const ran = (job: JobId, text: string, exitCode: number | null) => {
      const id = CommandId.parse(`cmd_${randomUUID().replace(/[^a-z2-7]/g, "").padEnd(24, "a").slice(0, 24)}`);
      const requested = { type: commandRequested, source: "web", payload: { id, text, by: ALICE.actor, request_id: randomUUID() } };
      const ended = { type: commandEnded, source: "workflows", payload: { id, outcome: exitCode === 0 ? "ok" : "exit_nonzero", exit_code: exitCode, bytes: 0, truncated: false } };
      return pg.db.transaction((tx) => insertEvents(tx, attemptStream(job, AttemptNumber.parse(1)), exitCode === null ? [requested] : [requested, ended]));
    };

    test("two take overs race on the row lock: one driver and one held_by, and a double press returns the first", async () => {
      const c = await claim();
      const results = await Promise.all([takeOver(ALICE, c.job), takeOver(BOB, c.job)]);
      const winner = results[0]!.ok ? ALICE : BOB;
      expect(results.filter((r) => r.ok)).toHaveLength(1);
      expect(results.find((r) => !r.ok)).toEqual({ ok: false, refusal: "held_by", by: winner.actor });
      const [changed] = await factsOf(c.job, "driver.changed");
      expect((await factsOf(c.job, "driver.changed")).map((e) => e.payload)).toEqual([expect.objectContaining({ attempt: 1, how: "take_over", driver: winner.actor, previous: null, note: null, by: winner.actor })]);
      expect(await held(c.job)).toEqual({ driver: winner.actor, since: changed!.createdAt, activeAt: changed!.createdAt });

      const requestId = randomUUID();
      const again = await takeOver(winner, c.job, null, requestId);
      expect(again, "the driver's own press keeps the standing hold").toMatchObject({ ok: true });
      expect(await factsOf(c.job, "driver.changed")).toHaveLength(1);
      const d = await claim();
      const first = await takeOver(ALICE, d.job, null, requestId);
      expect(first).toEqual({ ok: true, intent: `driver:${d.job}#1:${requestId}` });
      expect(await takeOver(ALICE, d.job, null, requestId), "a double press").toEqual(first);
      expect(await factsOf(d.job, "driver.changed")).toHaveLength(1);
    });

    test("take over is refused while jobs.merging is set, while a stop is pending, on a terminal job and on an attempt with no turn", async () => {
      const approved = await claim();
      await pg.db.transaction((tx) => insertEvents(tx, jobStream(approved.job), [{ type: mergeApproved, source: "web", payload: { attempt: 1, head_sha: HEAD, by: OWNER.actor, request_id: randomUUID() } }]));
      expect(await takeOver(ALICE, approved.job), "after a merge.approved").toEqual({ ok: false, refusal: "merging" });

      const auto = await claim();
      const effect: Effect = { op: "merge_pr", id: mergeEffectId(auto.job, HEAD, "auto"), number: 1, headSha: HEAD, method: "squash", via: "auto", approval: null };
      expect(await startEffect(pg.db, await loadJobProgress(pg.db, auto.job, NO_LIMIT), effect, 1, "trn-merge", new Date())).toBe("recorded");
      expect(await takeOver(ALICE, auto.job), "an automatic merge effect started").toEqual({ ok: false, refusal: "merging" });

      const stopping = await claim();
      expect(await recordIntent(pg.db, OWNER, stopping.job, { kind: "stop", requestId: randomUUID(), reason: "owner" })).toMatchObject({ ok: true });
      expect(await takeOver(ALICE, stopping.job), "a stop is pending").toEqual({ ok: false, refusal: "already_stopped" });

      const failed = await claim();
      await pg.db.transaction((tx) => moveStageNow(tx, failed.job, { stage: "failed", eventId: settleMoveId("stop", failed.job, 1) }));
      expect(await takeOver(ALICE, failed.job)).toEqual({ ok: false, refusal: "terminal" });
      await retryFailedJob(pg.db, failed.job);
      expect(await takeOver(ALICE, failed.job), "attempt 2 has no turn yet").toEqual({ ok: false, refusal: "not_started" });

      for (const job of [approved.job, auto.job, stopping.job, failed.job]) expect(await factsOf(job, "driver.changed"), job).toEqual([]);
    });

    test("a hand back with a note writes driver.changed and one steer in one transaction, and one without a note writes no steer", async () => {
      const c = await claim();
      expect(await takeOver(ALICE, c.job)).toMatchObject({ ok: true });
      const requestId = randomUUID();
      expect(await handBack(ALICE, c.job, "Use the v2 API.", requestId)).toEqual({ ok: true, intent: `driver:${c.job}#1:${requestId}` });
      expect(await handBack(ALICE, c.job, "Use the v2 API.", requestId), "a double press returns the first").toEqual({ ok: true, intent: `driver:${c.job}#1:${requestId}` });
      const [, back] = await factsOf(c.job, "driver.changed");
      const steers = await factsOf(c.job, "control.requested");
      expect(back?.payload).toEqual({ attempt: 1, how: "hand_back", driver: null, previous: ALICE.actor, note: "Use the v2 API.", by: ALICE.actor, request_id: requestId });
      expect(steers.map((e) => [e.idempotencyKey, e.payload])).toEqual([[`control:${c.job}:${requestId}`, expect.objectContaining({ kind: "steer", text: "Use the v2 API.", reason: "owner", by: ALICE.actor, request_id: requestId })]]);
      expect(steers[0]!.tx, "one transaction").toBe(back!.tx);
      expect(await held(c.job)).toEqual({ driver: null, since: null, activeAt: null });

      const quiet = await claim();
      await takeOver(ALICE, quiet.job);
      expect(await handBack(ALICE, quiet.job, null)).toMatchObject({ ok: true });
      expect(await factsOf(quiet.job, "control.requested"), "no note and no command: no steer").toEqual([]);
      expect(await handBack(ALICE, quiet.job, null), "a job no one holds").toEqual({ ok: false, refusal: "not_held" });
    });

    test("a hand back after a command writes the fixed steer, and one while a command runs is refused", async () => {
      const c = await claim();
      await takeOver(ALICE, c.job);
      await ran(c.job, "npm run fix", 1);
      expect(await handBack(ALICE, c.job, null)).toMatchObject({ ok: true });
      const [steer] = await factsOf(c.job, "control.requested");
      const text = (steer?.payload as { text: string }).text;
      expect(text).toStartWith(COMMANDS_PARAGRAPH);
      expect(text).toContain("npm run fix");
      expect(text).toContain("exit 1");

      const open = await claim();
      await takeOver(ALICE, open.job);
      await ran(open.job, "sleep 60", null);
      expect(await handBack(ALICE, open.job, "done")).toEqual({ ok: false, refusal: "command_open" });
      expect(await factsOf(open.job, "driver.changed")).toHaveLength(1);
    });

    test("a hand back after a command whose steer turn was interrupted before it pushed still writes the fixed steer", async () => {
      const c = await claim();
      await takeOver(ALICE, c.job);
      await ran(c.job, "npm run fix", 0);
      const T2 = `${c.turn}-steer`;
      await pg.db.transaction((tx) =>
        insertEvents(tx, attemptStream(c.job, AttemptNumber.parse(1)), [
          { type: turnRequested, source: "factory", payload: { turn_id: T2, n: 2, kind: "steer", prompt: "Use the v2 API.", model: null } },
          { type: turnEnded, source: "workflows", payload: { turn_id: T2, outcome: "interrupted", last_seq: 0, cost_usd: null } },
        ]),
      );
      expect(await handBack(ALICE, c.job, null)).toMatchObject({ ok: true });
      const steers = await factsOf(c.job, "control.requested");
      expect(steers, "the commands are unpushed, so the hand back writes the steer").toHaveLength(1);
      const text = (steers[0]?.payload as { text: string }).text;
      expect(text).toStartWith(COMMANDS_PARAGRAPH);
      expect(text).toContain("npm run fix");
    });

    test("a hand back at waiting refuses a note, commits without one, and the answer prompt carries the command lines", async () => {
      const w = await waitingJob();
      await takeOver(ALICE, w.job);
      await ran(w.job, "npm run fix", 0);
      expect(await handBack(ALICE, w.job, "Pick limit.")).toEqual({ ok: false, refusal: "no_control", stage: "waiting" });
      expect(await handBack(ALICE, w.job, null)).toMatchObject({ ok: true });
      expect(await factsOf(w.job, "control.requested")).toEqual([]);
      expect(await recordIntent(pg.db, OWNER, w.job, { kind: "answer", questionId: w.question, option: 1, text: "", requestId: randomUUID() })).toMatchObject({ ok: true });
      const p = await loadJobProgress(pg.db, w.job, NO_LIMIT);
      expect(p.driver).toBeNull();
      const step = nextJobStep(p, { ...freshRunMemory(), checkedPrDispatch: new Set([w.turn]) }, new Date());
      expect(step).toMatchObject({ kind: "request_turn", cause: { kind: "answer" } });
      expect(step.kind === "request_turn" && step.prompt).toContain(COMMANDS_PARAGRAPH);
      expect(step.kind === "request_turn" && step.prompt).toContain("npm run fix");
    });

    test("a hand back by another member is refused and by an owner is how: force, and an owner forces a take over only when asked", async () => {
      const c = await claim();
      await takeOver(ALICE, c.job);
      expect(await handBack(BOB, c.job, null)).toEqual({ ok: false, refusal: "not_driver" });
      expect(await handBack(OWNER, c.job, null)).toMatchObject({ ok: true });
      expect((await factsOf(c.job, "driver.changed")).at(-1)?.payload).toMatchObject({ how: "force", driver: null, previous: ALICE.actor, by: OWNER.actor });

      const d = await claim();
      await takeOver(ALICE, d.job);
      expect(await takeOver(OWNER, d.job), "an owner who did not ask to force").toEqual({ ok: false, refusal: "held_by", by: ALICE.actor });
      expect(await takeOver(BOB, d.job, ALICE.actor), "a member cannot force").toEqual({ ok: false, refusal: "held_by", by: ALICE.actor });
      expect(await takeOver(OWNER, d.job, ALICE.actor)).toMatchObject({ ok: true });
      expect((await factsOf(d.job, "driver.changed")).at(-1)?.payload).toMatchObject({ how: "force", driver: OWNER.actor, previous: ALICE.actor, by: OWNER.actor });
      expect((await held(d.job))?.driver).toBe(OWNER.actor);
    });

    test("a forced take over displaces only the driver its dialog named: two owners forcing at once give one winner and one held_by, and a hold handed back meanwhile is taken plainly", async () => {
      const c = await claim();
      await takeOver(ALICE, c.job);
      const results = await Promise.all([takeOver(OWNER, c.job, ALICE.actor), takeOver(OTHER_OWNER, c.job, ALICE.actor)]);
      const winner = results[0]!.ok ? OWNER : OTHER_OWNER;
      expect(results.filter((r) => r.ok)).toHaveLength(1);
      expect(results.find((r) => !r.ok)).toEqual({ ok: false, refusal: "held_by", by: winner.actor });
      expect((await factsOf(c.job, "driver.changed")).map((e) => e.payload)).toEqual([
        expect.objectContaining({ how: "take_over", driver: ALICE.actor, previous: null }),
        expect.objectContaining({ how: "force", driver: winner.actor, previous: ALICE.actor, by: winner.actor }),
      ]);
      expect((await held(c.job))?.driver).toBe(winner.actor);

      const d = await claim();
      await takeOver(ALICE, d.job);
      await handBack(ALICE, d.job);
      expect(await takeOver(OWNER, d.job, ALICE.actor)).toMatchObject({ ok: true });
      expect((await factsOf(d.job, "driver.changed")).at(-1)?.payload).toMatchObject({ how: "take_over", driver: OWNER.actor, previous: null });
    });

    test("while held another person's steer, interrupt and Retry PR are refused held_by, and anyone's stop is recorded", async () => {
      const c = await claim();
      await takeOver(ALICE, c.job);
      expect(await recordIntent(pg.db, BOB, c.job, { kind: "steer", text: "go", requestId: randomUUID() })).toEqual({ ok: false, refusal: "held_by", by: ALICE.actor });
      expect(await recordIntent(pg.db, BOB, c.job, { kind: "interrupt", requestId: randomUUID() })).toEqual({ ok: false, refusal: "held_by", by: ALICE.actor });
      expect(await recordIntent(pg.db, BOB, c.job, { kind: "retry_pr", turn: c.turn, requestId: randomUUID() })).toEqual({ ok: false, refusal: "held_by", by: ALICE.actor });
      expect(await recordIntent(pg.db, ALICE, c.job, { kind: "steer", text: "go", requestId: randomUUID() }), "the driver steers").toMatchObject({ ok: true });
      expect(await recordIntent(pg.db, BOB, c.job, { kind: "stop", requestId: randomUUID(), reason: "owner" })).toMatchObject({ ok: true });
    });

    test("attempt 2 has no driver, and attempt 1's late driver.changed sets none", async () => {
      const c = await claim();
      await takeOver(ALICE, c.job);
      await pg.db.transaction((tx) => moveStageNow(tx, c.job, { stage: "failed", eventId: settleMoveId("stop", c.job, 1) }));
      expect(await held(c.job), "a driver never outlives the attempt's working stages").toEqual({ driver: null, since: null, activeAt: null });
      await retryFailedJob(pg.db, c.job);
      const late = { type: driverChanged, source: "web", payload: { attempt: 1, how: "take_over", driver: BOB.actor, previous: null, note: null, by: BOB.actor, request_id: randomUUID() } };
      await pg.db.transaction((tx) => insertEvents(tx, jobStream(c.job), [late]));
      expect(await held(c.job)).toEqual({ driver: null, since: null, activeAt: null });
      expect((await loadJobProgress(pg.db, c.job, NO_LIMIT)).driver).toBeNull();
    });

    test("a retry_revert on a job with no failed revert answers not_allowed { revert: not_offered } and writes nothing", async () => {
      const c = await claim();
      expect(await recordIntent(pg.db, OWNER, c.job, { kind: "retry_revert", requestId: randomUUID() })).toEqual({ ok: false, refusal: "not_allowed", revert: "not_offered" });
      expect(await factsOf(c.job, "revert.retry_requested")).toEqual([]);
    });
  });

  describe("run_command", () => {
    const ALICE = { actor: actorOf("alice"), role: "member" } as const;
    const BOB = { actor: actorOf("bob"), role: "member" } as const;
    const run = (me: Actor, job: JobId, text = "bun test", requestId = randomUUID()) => recordIntent(pg.db, me, job, { kind: "run_command", text, requestId });
    const requested = async (job: JobId) =>
      (await readStream(pg.db, attemptStream(job, AttemptNumber.parse(1)))).filter((e) => e.type === commandRequested.type).map((e) => commandRequested.payload.parse(e.payload));
    const fail = (job: JobId) => pg.db.transaction((tx) => moveStageNow(tx, job, { stage: "failed", eventId: settleMoveId("stop", job, AttemptNumber.parse(1)) }));

    test("is refused for a non-driver, with a live turn, with a second open command and with a secret in its text, and stores the text once", async () => {
      const c = await waitingJob();
      expect(await run(ALICE, c.job), "no hold").toEqual({ ok: false, refusal: "not_held" });
      expect(await recordIntent(pg.db, ALICE, c.job, { kind: "take_over", displaces: null, requestId: randomUUID() })).toMatchObject({ ok: true });
      expect(await run(BOB, c.job)).toEqual({ ok: false, refusal: "held_by", by: ALICE.actor });
      expect(await run(OWNER, c.job), "an owner does not run commands in another person's hold").toEqual({ ok: false, refusal: "held_by", by: ALICE.actor });
      const key = `sk-ant-api03-${"Q".repeat(40)}`;
      for (const text of [`ANTHROPIC_API_KEY=${key} bun test`, "X_TOKEN=abcdefghij;cd sub && rm -rf build"]) {
        expect(await run(ALICE, c.job, text), "redacting would change what runs, so it is refused").toEqual({ ok: false, refusal: "secret_in_command" });
      }
      const requestId = randomUUID();
      const first = await run(ALICE, c.job, "bun test", requestId);
      expect(first).toMatchObject({ ok: true });
      expect(await run(ALICE, c.job, "bun test", requestId), "a resent press returns the first").toEqual(first);
      expect(await run(ALICE, c.job, "git status"), "one command at a time").toEqual({ ok: false, refusal: "command_open" });
      const stored = await requested(c.job);
      expect(stored.map((s) => ({ text: s.text, by: s.by }))).toEqual([{ text: "bun test", by: ALICE.actor }]);
      expect(await recordIntent(pg.db, ALICE, c.job, { kind: "hand_back", note: null, requestId: randomUUID() }), "no hand back while it runs").toEqual({ ok: false, refusal: "command_open" });

      const live = started(await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Add a README", repo: RepoFullName.parse("acme/web"), claimedBy: "owner" }, NO_LIMIT));
      expect(await recordIntent(pg.db, ALICE, live.job, { kind: "take_over", displaces: null, requestId: randomUUID() })).toMatchObject({ ok: true });
      expect(await run(ALICE, live.job), "interrupt first").toEqual({ ok: false, refusal: "turn_live" });
      expect(await requested(live.job)).toEqual([]);
    });

    test("is offered on a failed job's kept sandbox without a hold, and refused once the sandbox is released", async () => {
      const c = await waitingJob();
      await fail(c.job);
      expect(await run(BOB, c.job, "git status")).toMatchObject({ ok: true });
      expect((await requested(c.job)).map((r) => r.text)).toEqual(["git status"]);

      const gone = await waitingJob();
      await fail(gone.job);
      expect(await recordJobFact(pg.db, await loadJobProgress(pg.db, gone.job, NO_LIMIT), { kind: "sandbox_released", sandboxId })).toBe("recorded");
      expect(await run(BOB, gone.job)).toEqual({ ok: false, refusal: "no_sandbox" });
    });
  });
});

describeDb("recordIntent merge approvals on Postgres", () => {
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

  const HEAD = "a".repeat(40);
  async function decidedJob(blockers: string[] = []) {
    const c = started(await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Create hello.txt", repo: RepoFullName.parse("acme/web"), claimedBy: "owner" }, NO_LIMIT));
    await pg.db.update(jobs).set({ stage: "pr", prState: "open", decision: { headSha: HEAD, outcome: blockers.length ? "handover" : "would_merge", blockers, reasons: [] } }).where(eq(jobs.id, c.job));
    return c;
  }
  const approve = (job: JobId, requestId = randomUUID(), headSha = HEAD) => recordIntent(pg.db, OWNER, job, { kind: "approve_merge", headSha, requestId });
  const approvals = async (job: JobId) => (await readStream(pg.db, jobStream(job))).filter((e) => e.type === "merge.approved");

  test("a second approval while the first is open returns not_allowed", async () => {
    const c = await decidedJob();
    const results = await Promise.all([approve(c.job), approve(c.job)]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.find((r) => !r.ok)).toEqual({ ok: false, refusal: "not_allowed", merge: "not_offered" });
    expect(await approvals(c.job)).toHaveLength(1);
    const [row] = await pg.db.select({ merging: jobs.merging }).from(jobs).where(eq(jobs.id, c.job));
    expect(row?.merging).toMatch(new RegExp(`^merge:${c.job}:${HEAD}:`));
  });

  test("the same press twice records one approval, and a decision with fact blockers or another head offers no Merge", async () => {
    const c = await decidedJob();
    const requestId = randomUUID();
    expect(await approve(c.job, requestId)).toEqual({ ok: true, intent: `approve:${c.job}:${requestId}` });
    expect(await approve(c.job, requestId)).toEqual({ ok: true, intent: `approve:${c.job}:${requestId}` });
    expect(await approvals(c.job)).toHaveLength(1);
    const blocked = await decidedJob(["A check failed on the latest commit."]);
    expect(await approve(blocked.job)).toEqual({ ok: false, refusal: "not_allowed", merge: "not_offered" });
    const moved = await decidedJob();
    expect(await approve(moved.job, randomUUID(), "b".repeat(40))).toEqual({ ok: false, refusal: "not_allowed", merge: "head_moved" });
  });
});

describeDb("recordIntent beside the reactor on Postgres", () => {
  let database: TestDatabase;
  let pg: Database;

  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 6);
    await seedRepo(pg.db, RepoFullName.parse("acme/web"));
    await seatMember(pg.db, actorOf("alice"));
    await pg.db.execute(sql`create function delay_merge_decided() returns trigger language plpgsql as $$
      begin if new.type in ('merge.decided', 'effect.started') then perform pg_sleep(0.5); end if; return new; end $$`);
    await pg.db.execute(sql`create trigger delay_merge_decided after insert on events for each row execute function delay_merge_decided()`);
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  test("an intent that holds the jobs row lock and a reactor fact that projects to jobs both finish", async () => {
    const c = started(await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Add a README", repo: RepoFullName.parse("acme/web"), claimedBy: "owner" }, NO_LIMIT));
    const p = await loadJobProgress(pg.db, c.job, NO_LIMIT);
    const verdict = { outcome: "handover" as const, blockers: [], reasons: ["Autonomy is off."], waitingOn: [] };
    const fact = recordJobFact(pg.db, p, { kind: "merge_decided", headSha: "a".repeat(40), verdict, fingerprint: "0123456789abcdef" });
    await Bun.sleep(150);
    const intent = recordIntent(pg.db, OWNER, c.job, { kind: "steer", text: "Keep it short.", requestId: randomUUID() });
    const [decided, steered] = await Promise.all([fact, intent]);
    expect(steered).toMatchObject({ ok: true });
    expect(["recorded", "conflict"], "a deadlock victim reloads like a lost version race").toContain(decided);
    const types = (await readStream(pg.db, jobStream(c.job))).map((e) => e.type);
    expect(types.filter((t) => t === "control.requested")).toHaveLength(1);
    expect(types.filter((t) => t === "merge.decided")).toHaveLength(decided === "recorded" ? 1 : 0);
  });

  test("a take over racing the reactor's merge effect.started both finish, and exactly one of them wins", async () => {
    const ALICE = { actor: actorOf("alice"), role: "member" } as const;
    const c = started(await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Add a README", repo: RepoFullName.parse("acme/web"), claimedBy: "owner" }, NO_LIMIT));
    const head = "a".repeat(40);
    const effect: Effect = { op: "merge_pr", id: mergeEffectId(c.job, head, "auto"), number: 1, headSha: head, method: "squash", via: "auto", approval: null };
    const start = startEffect(pg.db, await loadJobProgress(pg.db, c.job, NO_LIMIT), effect, 1, "trn-merge", new Date());
    await Bun.sleep(150);
    const takeOver = recordIntent(pg.db, ALICE, c.job, { kind: "take_over", displaces: null, requestId: randomUUID() });
    const [effectStarted, tookOver] = await Promise.all([start, takeOver]);
    const types = (await readStream(pg.db, jobStream(c.job))).map((e) => e.type);
    const reloaded = await loadJobProgress(pg.db, c.job, NO_LIMIT);
    if (tookOver.ok) {
      expect(effectStarted, "the take over committed first, so the fenced effect.started conflicts").toBe("conflict");
      expect(types.filter((t) => t === "effect.started")).toEqual([]);
      expect(reloaded.driver?.by, "the reactor's reload sees the driver").toBe(ALICE.actor);
    } else {
      expect(tookOver, "the effect committed first, so the take over reads merging").toEqual({ ok: false, refusal: "merging" });
      expect(effectStarted).toBe("recorded");
      expect(types.filter((t) => t === "driver.changed")).toEqual([]);
      expect(reloaded.driver).toBeNull();
    }
  });

});

describeDb("submitIntent with two principals on Postgres", () => {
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

  test("in a two-principal world a member's intent writes user:<member id>", async () => {
    const owner = principalOf({ id: "owner1", githubLogin: "octocat" }, "owner");
    const member = principalOf({ id: "member1", githubLogin: "hubot" }, "member");
    const c = started(await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Add a README", repo: RepoFullName.parse("acme/web"), claimedBy: owner.actor }, NO_LIMIT));
    const noTasks = () => Promise.reject(new Error("no queue in this test"));
    expect(await submitIntent(pg.db, noTasks, member, c.job, { kind: "steer", text: "Use tabs.", requestId: randomUUID() })).toMatchObject({ ok: true, kicked: false });
    expect(await submitIntent(pg.db, noTasks, owner, c.job, { kind: "stop", requestId: randomUUID(), reason: "owner" })).toMatchObject({ ok: true });
    const stream = await readStream(pg.db, jobStream(c.job));
    const controls = stream.filter((e) => e.type === "control.requested").map((e) => e.payload as { kind: string; by: string });
    expect(controls.map((p) => [p.kind, p.by])).toEqual([
      ["steer", "user:member1"],
      ["stop", "user:owner1"],
    ]);
    expect(stream.find((e) => e.type === "job.claimed")?.source, "the person who filed the job").toBe("user:owner1");
  });
});
