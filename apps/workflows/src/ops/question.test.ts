import { agentQuestionId, RepoFullName, reportMoveId, SandboxId, SnapshotId, type TaskStarter } from "@factory/core";
import { appendTurnLines, claimJob, createDatabase, type Database, loadTurnProgress, moveStage, recordTurnFact, schema, seedRepo, type TurnFact } from "@factory/db";
import { migrate } from "@factory/db/migrate";
import type { ParsedLine } from "@factory/events";
import { describeDb, freshDatabase, NO_LIMIT, started, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { AnswerInput, ControlOpsInput, JobStateInput, jobState, smokeAnswer, smokeControl } from "./question";

const sandboxId = SandboxId.parse("sbx-opsq1");

describeDb("jobState and smokeAnswer on Postgres", () => {
  let database: TestDatabase;
  let pg: Database;

  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 4);
    await seedRepo(pg.db, RepoFullName.parse("acme/web"));
    await pg.db.insert(schema.users).values({ id: "owner1", name: "Octo Cat", email: "octocat@example.test", githubLogin: "octocat" });
    await pg.db.insert(schema.accounts).values({ id: "acc1", userId: "owner1", providerId: "github", accountId: "583231" });
    await pg.db.insert(schema.ownerBinding).values({ githubId: "583231", githubLogin: "octocat" });
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  async function waitingJob() {
    const c = started(await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Rename the key", repo: RepoFullName.parse("acme/web"), claimedBy: "ops" }, NO_LIMIT));
    for (const fact of [
      { kind: "sandbox_reserved", name: "fx-opsq", recipeHash: null, baseBranch: "main" },
      { kind: "sandbox_attached", name: "fx-opsq", sandboxId, snapshotId: SnapshotId.parse("snp-opsq1"), credential: "proxy" },
      { kind: "workspace_prepared", path: "/workspace/opsq", baseSha: "d".repeat(40), mode: "clone" },
      { kind: "turn_started", runId: "trn-1", sandboxId, deadline: new Date(Date.now() + 60_000), credential: "proxy" },
    ] satisfies TurnFact[]) {
      await recordTurnFact(pg.db, await loadTurnProgress(pg.db, c.turn), fact);
    }
    const lines: ParsedLine[] = [
      { kind: "event", seq: 1, event: { type: "session.ready", payload: { harness: "claude", harness_version: "1", session_id: "ses-1", resumed: false, mode: "m" } } },
      { kind: "event", seq: 2, event: { type: "stage.reported", payload: { stage: "waiting", summary: "two names fit", question: { text: "Which name?", options: ["max_items", "limit"] } } } },
    ];
    await pg.db.transaction(async (tx) => {
      const report = (await appendTurnLines(tx, { job: c.job, turn: c.turn }, lines)).at(-1)!;
      await moveStage(tx, c.job, { stage: "waiting", at: report.createdAt, eventId: reportMoveId(c.turn, report.seq) });
    });
    await recordTurnFact(pg.db, await loadTurnProgress(pg.db, c.turn), { kind: "turn_ended", outcome: "done", lastSeq: 2, costUsd: null });
    return { ...c, question: agentQuestionId(c.turn, 2) };
  }

  test("jobState by turn shows the open question, the turns and the pr state", async () => {
    const w = await waitingJob();
    const state = await jobState(pg.db, JobStateInput.parse({ turn: w.turn }), NO_LIMIT);
    expect(state).toMatchObject({
      job: w.job,
      stage: "waiting",
      question: { id: w.question, source: "agent", text: "Which name?", options: ["max_items", "limit"], turn: w.turn },
      pr: { turn: w.turn, state: "none", number: null },
      turns: [{ id: w.turn, n: 1, state: "done", sandboxId, resumed: false, prompt: expect.stringContaining("Rename the key") }],
    });
    expect(() => JobStateInput.parse({ job: w.job, turn: w.turn }), "a job and a turn at once is refused").toThrow();
  });

  test("smokeAnswer records once, kicks the job, and returns the refusals of submitIntent", async () => {
    const w = await waitingJob();
    const kicks: string[] = [];
    const tasks: TaskStarter = { start: async (task, _args, key) => (kicks.push(`${task}:${key}`), { runId: "run-1" }), status: async () => "succeeded", cancel: async () => "canceled" as const };
    const answer = (fields: Record<string, unknown>) => smokeAnswer(pg.db, tasks, AnswerInput.parse({ turn: w.turn, questionId: w.question, ...fields }));

    expect(await answer({ option: 2 })).toMatchObject({ ok: false, refusal: "not_an_option" });
    const first = await answer({ option: 1, text: "  keep it short  " });
    expect(first).toMatchObject({ ok: true, job: w.job, intent: `answer:${w.job}:${w.question}`, kicked: true });
    expect(kicks).toEqual([expect.stringContaining("advanceJob")]);
    const tab = randomUUID();
    expect(await answer({ text: "the other one", requestId: tab })).toEqual({
      job: w.job,
      questionId: w.question,
      requestId: tab,
      ok: false,
      refusal: "already_answered",
      answer: { questionId: w.question, option: 1, text: "keep it short", by: "user:owner1" },
    });
    expect(() => AnswerInput.parse({ job: w.job, questionId: w.question })).toThrow("Pick an option or write an answer.");
  });

  test("smokeControl records a stop once through the job page's path, and jobState shows it with the slot count and the run id", async () => {
    const c = started(await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Add a README", repo: RepoFullName.parse("acme/web"), claimedBy: "ops" }, NO_LIMIT));
    const kicks: string[] = [];
    const tasks: TaskStarter = { start: async (task, _args, key) => (kicks.push(`${task}:${key}`), { runId: "run-1" }), status: async () => "succeeded", cancel: async () => "canceled" as const };
    const stop = (fields: Record<string, unknown> = {}) => smokeControl(pg.db, tasks, ControlOpsInput.parse({ job: c.job, action: "stop", ...fields }));
    const first = await stop();
    expect(first).toMatchObject({ ok: true, job: c.job, action: "stop", intent: `control-stop:${c.job}`, kicked: true });
    expect(await stop(), "a second stop returns the first").toMatchObject({ ok: true, intent: first.ok ? first.intent : "" });
    expect(await smokeControl(pg.db, tasks, ControlOpsInput.parse({ turn: c.turn, action: "message", text: "go on" }))).toMatchObject({ ok: false, refusal: "already_stopped" });
    expect(() => ControlOpsInput.parse({ job: c.job, turn: c.turn, action: "stop" })).toThrow();

    const state = await jobState(pg.db, JobStateInput.parse({ job: c.job }), 3);
    expect(state.controls).toEqual([expect.objectContaining({ kind: "stop", reason: "owner", delivered: null, applied: null, settled: null })]);
    expect(state.stopRequestedAt).toBe(state.controls[0]!.recordedAt);
    expect(state.slots).toMatchObject({ max: 3 });
    expect(state.turns[0]).toMatchObject({ id: c.turn, runId: null, generation: null });
  });
});
