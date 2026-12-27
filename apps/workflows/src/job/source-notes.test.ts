import { actorOf, attemptBranch, AttemptNumber, DEFAULT_SETTINGS, githubActor, JOB_LIMITS, type JobId, RepoFullName, reportMoveId, SandboxId, SnapshotId, TurnId } from "@factory/core";
import { appendTurnLines, claimJob, createDatabase, type Database, loadPrHandoff, loadTurnProgress, moveStage, readStream, recordIntent, recordPrResult, recordTurnFact, schema, seedRepo, type TurnFact } from "@factory/db";
import { migrate } from "@factory/db/migrate";
import type { ParsedLine } from "@factory/events";
import { prReader } from "@factory/github";
import { admits, githubIssues } from "@factory/sources";
import { githubLink, ingest } from "@factory/sources/link";
import { describeDb, FakeGitHub, freshDatabase, NO_LIMIT, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { advanceJob } from "./advance-job";
import { noJobCrash } from "./crash";
import type { JobDeps } from "./deps";
import { sourceLinks } from "../sources/links";

const repo = RepoFullName.parse("acme/web");
const OWNER = { actor: actorOf("owner"), role: "owner" } as const;
const ALICE = { actor: githubActor(101, "alice"), role: "member" } as const;
const sandboxId = SandboxId.parse("sbx-notes");

class Crashed extends Error {}

describeDb("notes on a job's GitHub issue", () => {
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

  const github = new FakeGitHub();
  github.seedRepo(repo, { "README.md": "hi\n" });
  github.rules = { required: ["test"] };
  /** Statuses the next label adds on an issue answer instead of applying, by issue number. */
  const labelFailures = new Map<number, number[]>();
  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const add = (init.method ?? "GET") === "POST" ? new URL(url).pathname.match(/\/issues\/(\d+)\/labels$/) : null;
    const status = add ? labelFailures.get(Number(add[1]))?.shift() : undefined;
    return status ? Response.json({ message: "Server Error" }, { status }) : github.fetch(url, init);
  };
  const reader = () => prReader({ appId: github.appId, privateKey: github.privateKey }, fetch);

  const deps = (): JobDeps => ({
    db: pg.db,
    runId: "trn-notes",
    tasks: { start: async (_task, _args, key) => ({ runId: `trn-${key}` }), status: async () => "running", cancel: async () => "canceled" },
    maxRunning: NO_LIMIT,
    keptSandboxMs: JOB_LIMITS.keptSandboxMs,
    llmSettleMs: 0,
    sandboxes: { terminate: async () => {} },
    deliverControl: async () => {},
    stopCommand: async () => {},
    followTurn: async () => {},
    publicUrl: async () => "https://factory.test",
    prReader: async () => reader(),
    links: sourceLinks(pg.db, { github: async () => reader(), linear: async () => null }),
    crash: noJobCrash,
    clock: () => new Date(),
    sleep: async () => {},
    log: () => {},
  });
  const run = (job: JobId, over: Partial<JobDeps> = {}) => advanceJob({ ...deps(), ...over }, { job });

  const started: TurnFact[] = [
    { kind: "sandbox_reserved", name: "fx-notes", recipeHash: null, baseBranch: "main" },
    { kind: "sandbox_attached", name: "fx-notes", sandboxId, snapshotId: SnapshotId.parse("snp-notes"), credential: "proxy" },
    { kind: "workspace_prepared", path: "/workspace/notes", baseSha: "e".repeat(40), mode: "clone" },
    { kind: "turn_started", runId: "trn-turn", sandboxId, deadline: new Date(Date.now() + 3_600_000), credential: "proxy" },
  ];

  async function record(turn: TurnId, facts: TurnFact[]) {
    for (const fact of facts) expect(await recordTurnFact(pg.db, await loadTurnProgress(pg.db, turn), fact)).toBe("recorded");
  }

  /** A job filed from issue `number`, its first turn running. */
  async function filed(number: number) {
    github.seedIssue(repo, number);
    const claimed = await claimJob(pg.db, { source: "github", externalId: `${repo}#${number}`, task: "Fix the login bug", repo, claimedBy: ALICE.actor, harness: "claude", model: null }, NO_LIMIT);
    const turn = claimed.turn!;
    await record(turn, started);
    return { job: claimed.job, turn };
  }

  async function waiting(number: number) {
    const f = await filed(number);
    const report = { kind: "event", seq: 1, event: { type: "stage.reported", payload: { stage: "waiting", summary: "two fit", question: { text: "Which name, @alice?", options: ["max_items", "limit"] } } } } satisfies ParsedLine;
    await pg.db.transaction(async (tx) => {
      const [row] = await appendTurnLines(tx, { job: f.job, turn: f.turn }, [report]);
      await moveStage(tx, f.job, { stage: "waiting", at: row!.createdAt, eventId: reportMoveId(f.turn, 1) });
    });
    await record(f.turn, [{ kind: "turn_ended", outcome: "done", lastSeq: 1, costUsd: null }]);
    return f;
  }

  const notesOn = (number: number) => github.comments.filter((c) => c.number === number && c.type === "Bot").map((c) => c.body);
  const notesRecorded = async (job: string) => (await readStream(pg.db, `job:${job}`)).filter((e) => e.type === "effect.finished").length;
  const issueOf = (number: number) => github.issues.find((i) => i.repo === repo && i.number === number)!;
  const issueWrites = (number: number) => github.writes().filter((call) => call.path.startsWith(`/repos/${repo}/issues/${number}`));
  const jobRow = async (job: JobId) => (await pg.db.select().from(schema.jobs).where(eq(schema.jobs.id, job)))[0]!;
  const stage = async (job: JobId) => (await jobRow(job)).stage;
  const stopsOf = async (job: JobId) =>
    (await readStream(pg.db, `job:${job}`)).flatMap((e) => (e.type === "control.requested" && (e.payload as { kind: string }).kind === "stop" ? [(e.payload as { reason: string }).reason] : []));
  const retry = (job: JobId) => recordIntent(pg.db, OWNER, job, { kind: "retry_job", from: AttemptNumber.parse(1), note: null, requestId: randomUUID(), reason: "owner" });
  const later = () => new Date(Date.now() + 10 * 60_000);

  const HEAD = "d".repeat(40);
  /** A job filed from issue `number` whose PR `pr` is open and green. */
  async function atPr(number: number, pr: number) {
    const f = await filed(number);
    await record(f.turn, [
      { kind: "turn_ended", outcome: "done", lastSeq: 0, costUsd: null },
      { kind: "pr_dispatched", requestSeq: null, runId: `trn-pr-${pr}`, generation: 1 },
    ]);
    const handoff = await loadPrHandoff(pg.db, { job: f.job, attempt: AttemptNumber.parse(1), turn: f.turn, requestSeq: null });
    await recordPrResult(pg.db, handoff, { kind: "opened", number: pr, url: `https://github.com/${repo}/pull/${pr}`, headSha: HEAD }, `trn-pr-${pr}`);
    github.refs.set(`${repo}#factory/pr-${pr}`, HEAD);
    github.pulls.push({ repo, number: pr, head: `factory/pr-${pr}`, base: "main", title: "Fix the login bug", body: "", state: "open", merged: null, draft: false, mergeable: true, author: github.bot.name });
    github.checkRuns.set(HEAD, [{ id: 3, name: "test", status: "completed", conclusion: "success", app: "github-actions" }]);
    return f;
  }

  test("the claim note is posted once across two reactor runs and links the job page", async () => {
    const f = await filed(501);
    await run(f.job);
    await run(f.job);
    expect(notesOn(501)).toEqual([expect.stringContaining(`is working on this issue. Follow the job at https://factory.test/jobs/${encodeURIComponent(f.job)}.`)]);
    expect(notesOn(501)[0]).toContain(`<!-- factory:note:${f.job}:claimed -->`);
    expect(await notesRecorded(f.job)).toBe(1);
  });

  test("a question is posted once with its numbered options, and its mention cannot notify", async () => {
    const w = await waiting(502);
    await run(w.job);
    await run(w.job);
    const [, question, ...rest] = notesOn(502);
    expect(rest).toEqual([]);
    expect(question).toContain("1. max_items\n2. limit");
    expect(question).toContain("Reply with an option number, or write your answer.");
    expect(question).toContain("@​alice");
  });

  test("a failed job gets one failure note saying why, and its issue trades factory for factory-failed and stays open", async () => {
    const f = await filed(503);
    await record(f.turn, [{ kind: "turn_ended", outcome: "failed_agent", lastSeq: 0, costUsd: null }]);
    await run(f.job);
    await run(f.job);
    expect(notesOn(503)).toEqual([expect.stringContaining("is working on this issue"), expect.stringContaining("could not finish this issue because a turn failed: the agent failed.")]);
    expect(notesOn(503)[1]).toContain("Add the `factory` label again to retry it");
    expect(issueOf(503)).toMatchObject({ labels: ["factory-failed"], state: "open" });
    expect(github.repoLabels.get(repo), "the label is created with its color and meaning").toContainEqual({ name: "factory-failed", color: "d73a4a", description: expect.stringContaining("failed") });
  });

  test("a job stopped from its issue gets no note and its labels are left as the person set them", async () => {
    const f = await filed(504);
    expect(await recordIntent(pg.db, ALICE, f.job, { kind: "stop", requestId: randomUUID(), reason: "source" })).toMatchObject({ ok: true });
    await record(f.turn, [{ kind: "turn_ended", outcome: "cancelled", lastSeq: 0, costUsd: null }]);
    await run(f.job);
    await run(f.job);
    expect(await stage(f.job)).toBe("failed");
    expect(notesOn(504)).toEqual([expect.stringContaining("is working on this issue")]);
    expect(issueWrites(504).filter((call) => !call.path.endsWith("/comments")), "no label or state write").toEqual([]);
  });

  test("a job stopped from the dashboard says so on its issue and removes factory once, and the bot's own unlabel stops nothing", async () => {
    const f = await filed(507);
    expect(await recordIntent(pg.db, OWNER, f.job, { kind: "stop", requestId: randomUUID(), reason: "owner" })).toMatchObject({ ok: true });
    await record(f.turn, [{ kind: "turn_ended", outcome: "cancelled", lastSeq: 0, costUsd: null }]);
    await run(f.job);
    await run(f.job, { clock: later });
    expect(await stage(f.job)).toBe("failed");
    expect(notesOn(507)).toEqual([expect.stringContaining("is working on this issue"), expect.stringContaining("stopped working on this issue: the job was stopped at https://factory.test/jobs/")]);
    expect(issueOf(507)).toMatchObject({ labels: [], state: "open" });
    expect(issueWrites(507).filter((call) => call.method === "DELETE"), "factory removed once").toEqual([{ method: "DELETE", path: `/repos/${repo}/issues/507/labels/factory` }]);

    const unlabeled = githubIssues.parse({ kind: "label", added: false, label: "factory", repo, number: 507, title: "Fix the login bug", body: "", isPr: false, sender: { id: 9000001, login: github.bot.name, bot: true } });
    expect(unlabeled).toEqual({ kind: "ignore", why: "bot" });
    expect(await admits(pg.db, unlabeled)).toBe(false);
    const polled = { kind: "stop", ref: { source: "github", repo, number: 507 }, why: "unfiled", by: null } as const;
    expect(await admits(pg.db, polled), "a poll that sees the issue unfiled starts no task for a failed job").toBe(false);
    const ingestDeps = { db: pg.db, tasks: async () => deps().tasks, settings: { ...DEFAULT_SETTINGS, maxRunning: NO_LIMIT }, links: { github: async () => githubLink(reader(), pg.db) } };
    expect(await ingest(ingestDeps, unlabeled)).toEqual({ kind: "dropped", why: "ignored" });
    await ingest(ingestDeps, polled);
    expect(await stopsOf(f.job), "one stop, the owner's").toEqual(["owner"]);
  });

  test("a retry from the dashboard says so on the issue, puts factory back and removes factory-failed, on the attempt's own branch", async () => {
    const f = await filed(508);
    await record(f.turn, [{ kind: "turn_ended", outcome: "failed_agent", lastSeq: 0, costUsd: null }]);
    await run(f.job);
    expect(issueOf(508).labels).toEqual(["factory-failed"]);
    expect(await retry(f.job)).toMatchObject({ ok: true });
    await run(f.job);
    await run(f.job);
    expect(await jobRow(f.job)).toMatchObject({ attempt: 2 });
    expect(notesOn(508)).toEqual([expect.stringContaining("is working on this issue"), expect.stringContaining("could not finish this issue"), expect.stringContaining("is trying this issue again: attempt 2, on a new branch.")]);
    expect(notesOn(508)[2]).toContain(`<!-- factory:note:${f.job}:attempt:2 -->`);
    expect(issueOf(508)).toMatchObject({ labels: ["factory"], state: "open" });
    const requested = (await readStream(pg.db, `attempt:${f.job}#2`)).find((e) => e.type === "turn.requested");
    expect((requested?.payload as { prompt: string }).prompt).toContain(`branch ${attemptBranch((await jobRow(f.job)).key, 2)}`);
    expect(attemptBranch((await jobRow(f.job)).key, 2)).toMatch(/^factory\/.+-a2$/);
  });

  test("a human merge says so with the PR's URL and closes the issue as completed, and a pull request note not yet started never follows it", async () => {
    const f = await atPr(509, 1);
    github.mergePull(1, "jan");
    await run(f.job);
    await run(f.job, { clock: later });
    expect(await stage(f.job)).toBe("merged");
    expect(notesOn(509)).toEqual([expect.stringContaining("is working on this issue"), expect.stringContaining("merged https://github.com/acme/web/pull/1 for this issue.")]);
    expect(issueOf(509)).toMatchObject({ state: "closed", stateReason: "completed", labels: ["factory"] });
  });

  test("the factory's own merge says so with the PR's URL and closes the issue as completed", async () => {
    const f = await atPr(510, 2);
    await run(f.job);
    expect(await recordIntent(pg.db, OWNER, f.job, { kind: "approve_merge", headSha: HEAD, requestId: randomUUID() })).toMatchObject({ ok: true });
    await run(f.job);
    await run(f.job, { clock: later });
    expect(github.merges.map((m) => m.number)).toContain(2);
    expect(await stage(f.job)).toBe("merged");
    expect(notesOn(510).at(-1)).toContain("merged https://github.com/acme/web/pull/2 for this issue.");
    expect(issueOf(510)).toMatchObject({ state: "closed", stateReason: "completed" });
  });

  test("a merge whose issue someone already closed leaves it closed and writes no state", async () => {
    const f = await atPr(511, 3);
    github.mergePull(3, "jan");
    Object.assign(issueOf(511), { state: "closed", stateReason: "not_planned" });
    await run(f.job);
    await run(f.job, { clock: later });
    expect(notesOn(511).at(-1)).toContain("merged https://github.com/acme/web/pull/3 for this issue.");
    expect(issueOf(511)).toMatchObject({ state: "closed", stateReason: "not_planned" });
    expect(issueWrites(511).filter((call) => call.method === "PATCH" && call.path.endsWith("/issues/511")), "no state write").toEqual([]);
  });

  test("a crash between the failure note and its mark converges on a rerun: one note, the labels moved", async () => {
    const f = await filed(512);
    await run(f.job);
    await record(f.turn, [{ kind: "turn_ended", outcome: "failed_agent", lastSeq: 0, costUsd: null }]);
    const crash = (point: string) => (point === "after-source-note" ? Promise.reject(new Crashed(point)) : undefined);
    await expect(run(f.job, { crash })).rejects.toBeInstanceOf(Crashed);
    expect(notesOn(512)).toHaveLength(2);
    expect(issueOf(512).labels, "the mark had not run").toEqual(["factory"]);
    await run(f.job);
    expect(notesOn(512), "the replay edited its note").toHaveLength(2);
    expect(issueOf(512)).toMatchObject({ labels: ["factory-failed"], state: "open" });
    expect(await notesRecorded(f.job)).toBe(2);
  });

  test("a retry note whose mark fails holds the next attempt's failure note until it lands, and the issue ends failed", async () => {
    const f = await filed(513);
    await record(f.turn, [{ kind: "turn_ended", outcome: "failed_agent", lastSeq: 0, costUsd: null }]);
    await run(f.job);
    expect(await retry(f.job)).toMatchObject({ ok: true });
    labelFailures.set(513, [502]);
    await run(f.job);
    expect(await jobRow(f.job)).toMatchObject({ attempt: 2 });
    expect(issueOf(513).labels, "the retry's label add failed").toEqual(["factory-failed"]);

    const requested = (await readStream(pg.db, `attempt:${f.job}#2`)).find((e) => e.type === "turn.requested");
    const turn2 = TurnId.parse((requested?.payload as { turn_id: string }).turn_id);
    await record(turn2, [{ kind: "turn_ended", outcome: "failed_agent", lastSeq: 0, costUsd: null }]);
    await run(f.job);
    expect(await jobRow(f.job)).toMatchObject({ attempt: 2, stage: "failed" });
    expect(notesOn(513), "the second failure waits behind the retry note").toHaveLength(3);

    await run(f.job, { clock: later });
    expect(notesOn(513)).toEqual([
      expect.stringContaining("is working on this issue"),
      expect.stringContaining("could not finish this issue"),
      expect.stringContaining("is trying this issue again: attempt 2"),
      expect.stringContaining("could not finish this issue"),
    ]);
    expect(issueOf(513)).toMatchObject({ labels: ["factory-failed"], state: "open" });
  });

  test("notes still go out while a person has taken the job over", async () => {
    const w = await waiting(505);
    expect(await recordIntent(pg.db, OWNER, w.job, { kind: "take_over", displaces: null, requestId: randomUUID() })).toMatchObject({ ok: true });
    await run(w.job);
    expect(notesOn(505)).toEqual([expect.stringContaining("is working on this issue"), expect.stringContaining("has a question")]);
  });

  test("a note written just before a crash is found past 100 older comments and edited, not posted again", async () => {
    const f = await filed(506);
    const old = new Date(Date.now() - 3_600_000);
    for (let i = 0; i < 120; i++) github.comments.push({ id: 90_000 + i, number: 506, body: `chatter ${i}`, type: "User", updatedAt: old });
    const crash = (point: string) => (point === "after-source-note" ? Promise.reject(new Crashed(point)) : undefined);
    await expect(run(f.job, { crash })).rejects.toBeInstanceOf(Crashed);
    expect(notesOn(506)).toHaveLength(1);
    await run(f.job);
    expect(notesOn(506), "the replay edited its note").toHaveLength(1);
    expect(await notesRecorded(f.job)).toBe(1);
  });
});
