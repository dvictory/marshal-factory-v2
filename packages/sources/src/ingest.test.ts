import { actorOf, agentQuestionId, AttemptNumber, controlKindOf, DEFAULT_SETTINGS, type Effect, githubActor, type GithubRef, type JobId, jobIdOf, MAX_ATTEMPTS, noteEffectId, RepoFullName, reportMoveId, type RunStatus, SandboxId, settleMoveId, SnapshotId, type SourceRef, type TaskStarter } from "@factory/core";
import { appendTurnLines, claimJob, createDatabase, type Database, finishEffect, loadJobProgress, loadTurnProgress, moveStage, readStream, recordIntent, recordJobFact, recordTurnFact, schema, seedRepo, startEffect, type TurnFact } from "@factory/db";
import type { ParsedLine } from "@factory/events";
import { migrate } from "@factory/db/migrate";
import { prReader } from "@factory/github";
import { describeDb, FakeGitHub, type FakeRepoRole, freshDatabase, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { admits } from "./admits";
import { FAILED_LABEL, githubIssues } from "./github-issues";
import { uuidOf } from "./ids";
import { githubLink } from "./github-link";
import { ingest, type IngestDeps } from "./ingest";
import { moveStageNow, retryFailedJob } from "@factory/db/testing";

function recordingTasks(): TaskStarter & { keys: string[] } {
  const keys: string[] = [];
  return {
    keys,
    start: async (_task, _args, key) => {
      keys.push(key);
      return { runId: `trn-${keys.length}` };
    },
    status: async (): Promise<RunStatus> => "running",
    cancel: async () => "canceled" as const,
  };
}

const repo = RepoFullName.parse("acme/web");
const unregistered = RepoFullName.parse("acme/unknown");
const disabled = RepoFullName.parse("acme/archived");
const api = RepoFullName.parse("acme/api");
const OWNER_GITHUB_ID = 583231;
const alice = { id: 101, login: "alice" };

describeDb("ingest a GitHub issue", () => {
  let database: TestDatabase;
  let pg: Database;
  const github = new FakeGitHub();
  for (const r of [repo, unregistered, disabled, api]) github.installations.set(r, 1);

  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 4);
    await seedRepo(pg.db, repo);
    await seedRepo(pg.db, api);
    await pg.db.insert(schema.repos).values({ fullName: disabled, enabled: false });
    await pg.db.insert(schema.users).values({ id: "owner1", name: "Octo Cat", email: "octocat@example.test", githubLogin: "octocat" });
    await pg.db.insert(schema.accounts).values({ id: "acc1", userId: "owner1", providerId: "github", accountId: String(OWNER_GITHUB_ID) });
    await pg.db.insert(schema.ownerBinding).values({ githubId: String(OWNER_GITHUB_ID), githubLogin: "octocat" });
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  const deps = (tasks = recordingTasks()): IngestDeps & { tasks: () => Promise<typeof tasks> } => ({
    db: pg.db,
    tasks: async () => tasks,
    settings: { ...DEFAULT_SETTINGS, maxRunning: 1_000 },
    links: { github: async () => link() },
  });
  const link = () => githubLink(prReader({ appId: github.appId, privateKey: github.privateKey }, github.fetch), pg.db);

  /** The issue as the webhook saw it, filed by `by` with `role` on the repo. */
  function labeled(r: RepoFullName, number: number, role: FakeRepoRole, by = alice) {
    github.setRole(r, by.login, role);
    const event = githubIssues.parse({ kind: "label", added: true, label: "factory", repo: r, number, title: "as delivered", body: "", isPr: false, sender: { ...by, bot: false } });
    if (event.kind !== "file") throw new Error("expected a file event");
    return event;
  }

  const jobOf = async (ref: SourceRef) => (await pg.db.select().from(schema.jobs).where(eq(schema.jobs.id, jobIdOf(ref))))[0];
  const claimedBy = async (ref: SourceRef) =>
    (await pg.db.select({ source: schema.events.source }).from(schema.events).where(and(eq(schema.events.job, jobIdOf(ref)), eq(schema.events.type, "job.claimed")))).map((e) => e.source);
  const commentsOn = (number: number) => github.comments.filter((c) => c.number === number);

  test("a labeled issue is claimed in its own repo with the issue's current text, as the GitHub user who labeled it, once", async () => {
    github.seedIssue(repo, 101, { title: "Fix the login bug", body: "The login page answers 500." });
    const event = labeled(repo, 101, "write");
    const tasks = recordingTasks();
    const first = await ingest(deps(tasks), event);
    expect(first).toEqual({ kind: "claimed", job: jobIdOf(event.ref) });
    expect(await jobOf(event.ref)).toMatchObject({ repo, title: "Fix the login bug", task: "Fix the login bug\n\nThe login page answers 500." });
    expect(await claimedBy(event.ref)).toEqual([githubActor(alice.id, alice.login)]);

    expect(await ingest(deps(tasks), event), "a retried task converges on the same job").toEqual(first);
    expect(await claimedBy(event.ref)).toHaveLength(1);
    expect(new Set(tasks.keys).size).toBe(1);
    expect(commentsOn(101)).toEqual([]);
  });

  test("a linked factory user files as that user", async () => {
    github.seedIssue(repo, 102);
    const event = labeled(repo, 102, "admin", { id: OWNER_GITHUB_ID, login: "octocat" });
    expect(await ingest(deps(), event)).toMatchObject({ kind: "claimed" });
    expect(await claimedBy(event.ref)).toEqual([actorOf("owner1")]);
  });

  test.each([
    ["not registered", unregistered, 103],
    ["disabled", disabled, 104],
  ])("a repo that is %s gets one refusal comment across two deliveries, and no job", async (_name, r, number) => {
    github.seedIssue(r, number);
    const event = labeled(r, number, "admin");
    const tasks = recordingTasks();
    expect(await ingest(deps(tasks), event)).toEqual({ kind: "refused", ref: event.ref, reason: "repo_unavailable" });
    expect(await ingest(deps(tasks), event)).toEqual({ kind: "refused", ref: event.ref, reason: "repo_unavailable" });
    expect(commentsOn(number)).toEqual([expect.objectContaining({ type: "Bot", body: expect.stringContaining(`The factory does not work on ${r}.`) })]);
    expect(github.writes().filter((w) => w.path.includes(`/issues/`)).map((w) => w.method), "the second delivery edits the first comment").toContain("PATCH");
    expect(await jobOf(event.ref)).toBeUndefined();
    expect(tasks.keys).toEqual([]);
  });

  test("a refusal behind a busy thread's first page of comments is edited, not posted again", async () => {
    const number = 120;
    github.seedIssue(unregistered, number);
    const event = labeled(unregistered, number, "admin");
    for (let i = 0; i < 150; i++) github.comments.push({ id: 90_000 + i, number, body: `chatter ${i}`, type: "User" });
    await ingest(deps(), event);
    await ingest(deps(), event);
    expect(commentsOn(number).filter((c) => c.type === "Bot")).toHaveLength(1);
  });

  test.each<[string, FakeRepoRole, { id: number; login: string }, number]>([
    ["triage", "triage", { id: 202, login: "triager" }, 105],
    ["read, even linked to the owner,", "read", { id: OWNER_GITHUB_ID, login: "octocat" }, 106],
  ])("a filer with %s on the repo gets one not_permitted comment and no job", async (_name, role, by, number) => {
    github.seedIssue(repo, number);
    const event = labeled(repo, number, role, by);
    expect(await ingest(deps(), event)).toEqual({ kind: "refused", ref: event.ref, reason: "not_permitted" });
    await ingest(deps(), event);
    expect(commentsOn(number)).toEqual([expect.objectContaining({ body: expect.stringContaining(`Only people with write access to ${repo}`) })]);
    expect(await jobOf(event.ref)).toBeUndefined();
  });

  test("an agent: label runs the job on that harness, with the workspace's model when the workspace runs the same harness", async () => {
    github.seedIssue(repo, 130, { labels: ["factory", "Agent:Codex"] });
    const event = labeled(repo, 130, "write");
    const settings = { ...DEFAULT_SETTINGS, maxRunning: 1_000, defaultHarness: "codex", defaultModel: "gpt-6.2-sol" } as const;
    expect(await ingest({ ...deps(), settings }, event)).toMatchObject({ kind: "claimed" });
    expect(await jobOf(event.ref)).toMatchObject({ repo, harness: "codex", model: "gpt-6.2-sol", harnessFrom: "label" });
  });

  test("a model: label its agent: does not offer is refused with a note that names both, edited on a repeat, and no job", async () => {
    github.seedIssue(repo, 131, { labels: ["factory", "agent:claude", "model:gpt-6.2-sol"] });
    const event = labeled(repo, 131, "write");
    expect(await ingest(deps(), event)).toEqual({ kind: "refused", ref: event.ref, reason: "bad_label" });
    expect(await ingest(deps(), event)).toEqual({ kind: "refused", ref: event.ref, reason: "bad_label" });
    expect(commentsOn(131)).toEqual([expect.objectContaining({ type: "Bot", body: expect.stringContaining("Claude Code does not offer model:gpt-6.2-sol.") })]);
    expect(await jobOf(event.ref)).toBeUndefined();
  });

  test("a label's text quoted in a refusal mentions no one", async () => {
    github.seedIssue(repo, 134, { labels: ["factory", "agent:@acme/everyone"] });
    const event = labeled(repo, 134, "write");
    expect(await ingest(deps(), event)).toEqual({ kind: "refused", ref: event.ref, reason: "bad_label" });
    const [refusal] = commentsOn(134);
    expect(refusal?.body).toContain("agent:@​acme/everyone");
    expect(refusal?.body).not.toContain("@acme");
  });

  test("a repo: label files the issue's job in another enabled repo when the filer may write to both", async () => {
    github.seedIssue(repo, 132, { labels: ["factory", "repo:api"] });
    github.setRole(api, alice.login, "write");
    const event = labeled(repo, 132, "write");
    expect(await ingest(deps(), event)).toEqual({ kind: "claimed", job: jobIdOf(event.ref) });
    expect(await jobOf(event.ref)).toMatchObject({ repo: api });
  });

  test("a repo: label routing to a repo the filer may not write to is refused, naming both repos", async () => {
    const triager = { id: 303, login: "router" };
    github.seedIssue(repo, 133, { labels: ["factory", "repo:acme/api"] });
    github.setRole(api, triager.login, "read");
    const event = labeled(repo, 133, "write", triager);
    expect(await ingest(deps(), event)).toEqual({ kind: "refused", ref: event.ref, reason: "not_permitted" });
    expect(commentsOn(133)).toEqual([expect.objectContaining({ body: expect.stringContaining(`Only people with write access to ${repo} and ${api}`) })]);
    expect(await jobOf(event.ref)).toBeUndefined();
  });

  test.each([
    ["unlabeled", { labels: ["bug"] }, 107],
    ["closed", { state: "closed" as const }, 108],
  ])("an issue already %s by the time the task reads it is not claimed", async (_name, now, number) => {
    github.seedIssue(repo, number, now);
    const event = labeled(repo, number, "write");
    expect(await ingest(deps(), event)).toEqual({ kind: "dropped", why: "withdrawn" });
    expect(await jobOf(event.ref)).toBeUndefined();
    expect(commentsOn(number)).toEqual([]);
  });

  const sandboxId = SandboxId.parse("sbx-ingest");
  const started: TurnFact[] = [
    { kind: "sandbox_reserved", name: "fx-ingest", recipeHash: null, baseBranch: "main" },
    { kind: "sandbox_attached", name: "fx-ingest", sandboxId, snapshotId: SnapshotId.parse("snp-ingest"), credential: "proxy" },
    { kind: "workspace_prepared", path: "/workspace/ingest", baseSha: "e".repeat(40), mode: "clone" },
    { kind: "turn_started", runId: "trn-turn", sandboxId, deadline: new Date(Date.now() + 3_600_000), credential: "proxy" },
  ];

  /** A job filed from issue `number`, its first turn running. */
  async function running(number: number, jobRepo: RepoFullName = repo) {
    github.seedIssue(repo, number);
    const claimed = await claimJob(pg.db, { source: "github", externalId: `${repo}#${number}`, task: "Fix it", repo: jobRepo, claimedBy: githubActor(alice.id, alice.login), harness: "claude", model: null }, 1_000);
    const turn = claimed.turn!;
    for (const fact of started) expect(await recordTurnFact(pg.db, await loadTurnProgress(pg.db, turn), fact)).toBe("recorded");
    return { job: claimed.job, turn, ref: { source: "github", repo, number } as const };
  }

  /** A job waiting on the agent's question "Which name?" with options max_items and limit. */
  async function waiting(number: number, jobRepo: RepoFullName = repo) {
    const r = await running(number, jobRepo);
    const report = { kind: "event", seq: 1, event: { type: "stage.reported", payload: { stage: "waiting", summary: "two fit", question: { text: "Which name?", options: ["max_items", "limit"] } } } } satisfies ParsedLine;
    const askedAt = await pg.db.transaction(async (tx) => {
      const [row] = await appendTurnLines(tx, { job: r.job, turn: r.turn }, [report]);
      await moveStage(tx, r.job, { stage: "waiting", at: row!.createdAt, eventId: reportMoveId(r.turn, 1) });
      return row!.createdAt;
    });
    await recordTurnFact(pg.db, await loadTurnProgress(pg.db, r.turn), { kind: "turn_ended", outcome: "done", lastSeq: 1, costUsd: null });
    return { ...r, question: agentQuestionId(r.turn, 1), askedAt };
  }

  const controls = async (job: string) =>
    (await readStream(pg.db, `job:${job}`)).filter((e) => e.type === "control.requested").map((e) => e.payload as { kind: string; reason: string; by: string; control_id: string; request_id: string });
  const answers = async (job: string) => (await readStream(pg.db, `job:${job}`)).filter((e) => e.type === "answer.recorded").map((e) => e.payload as { option: number | null; text: string; by: string });
  const stopEvent = (ref: SourceRef, why: "unlabeled" | "closed", by: { id: number; login: string } | null = alice) => ({ kind: "stop", ref, why, by: by && { source: "github" as const, ...by } }) as const;
  let commentIds = 50_000;
  const reply = (ref: GithubRef, body: string, at: Date, by = alice, commentId = commentIds++) =>
    githubIssues.parse({ kind: "comment", repo: ref.repo, number: ref.number, isPr: false, commentId, body, createdAt: at.toISOString(), author: { ...by, bot: false, association: "COLLABORATOR" } });

  test("a source request id is a UUID the event log accepts, derived from its parts", () => {
    expect(z.uuid().safeParse(uuidOf("stop", "github:acme/web#1", 1)).success).toBe(true);
    expect(uuidOf("answer", "acme/web#1", "9")).toBe(uuidOf("answer", "acme/web#1", "9"));
    expect(uuidOf("answer", "acme/web#1", "9")).not.toBe(uuidOf("answer", "acme/web#1", "10"));
  });

  test("removing the label stops the job once, as the person who removed it, with a stop control file", async () => {
    const r = await running(201);
    github.issues.find((i) => i.number === 201)!.labels = [];
    const tasks = recordingTasks();
    const event = stopEvent(r.ref, "unlabeled");
    expect(await admits(pg.db, event)).toBe(true);
    expect(await ingest(deps(tasks), event)).toMatchObject({ kind: "intent", job: r.job, state: { ok: true } });
    expect(await ingest(deps(tasks), event), "a duplicate delivery converges on the one stop").toMatchObject({ kind: "intent", state: { ok: true } });
    const stops = await controls(r.job);
    expect(stops).toEqual([expect.objectContaining({ kind: "stop", reason: "source", by: githubActor(alice.id, alice.login), request_id: uuidOf("stop", r.job, 1) })]);
    expect(controlKindOf(stops[0]!.control_id), "the driver reads its control file as a stop").toBe("stop");
  });

  test("closing the issue stops the job", async () => {
    const r = await running(202);
    github.issues.find((i) => i.number === 202)!.state = "closed";
    expect(await ingest(deps(), stopEvent(r.ref, "closed"))).toMatchObject({ kind: "intent", state: { ok: true } });
    expect(await controls(r.job)).toEqual([expect.objectContaining({ kind: "stop", reason: "source" })]);
  });

  test("a stop delivered after the label came back stops nothing", async () => {
    const r = await running(203);
    expect(await ingest(deps(), stopEvent(r.ref, "unlabeled"))).toEqual({ kind: "dropped", why: "still_filed" });
    expect(await controls(r.job)).toEqual([]);
  });

  test("a stop for a failed or merged job is not admitted", async () => {
    const failed = await running(204);
    await pg.db.transaction((tx) => moveStageNow(tx, failed.job, { stage: "failed", eventId: `turn_failed:${failed.turn}` }));
    expect(await admits(pg.db, stopEvent(failed.ref, "closed"))).toBe(false);
    const merged = await running(205);
    await pg.db.transaction((tx) => moveStageNow(tx, merged.job, { stage: "merged", eventId: `merged:${"a".repeat(40)}` }));
    expect(await admits(pg.db, stopEvent(merged.ref, "closed")), "Fixes #205 closes the issue when the PR merges").toBe(false);
    expect(await admits(pg.db, stopEvent({ source: "github", repo, number: 299 }, "closed")), "an issue with no job").toBe(false);
  });

  test("a reply from someone with repo write answers the open question with the option it names", async () => {
    const w = await waiting(210);
    github.setRole(repo, alice.login, "write");
    const event = reply(w.ref, "> Which name?\n2) it reads better", new Date(w.askedAt.getTime() + 60_000));
    expect(await admits(pg.db, event)).toBe(true);
    expect(await ingest(deps(), event)).toMatchObject({ kind: "intent", job: w.job, state: { ok: true } });
    expect(await answers(w.job)).toEqual([expect.objectContaining({ option: 1, text: "it reads better", by: githubActor(alice.id, alice.login) })]);
    expect(await ingest(deps(), event), "the same comment delivered twice answers once").toMatchObject({ kind: "intent", state: { ok: false, refusal: "already_answered" } });
    expect(await answers(w.job)).toHaveLength(1);
  });

  test("a reply from someone without repo write is dropped", async () => {
    const w = await waiting(211);
    const triager = { id: 303, login: "triager" };
    github.setRole(repo, triager.login, "triage");
    expect(await ingest(deps(), reply(w.ref, "1", new Date(w.askedAt.getTime() + 60_000), triager))).toEqual({ kind: "dropped", why: "not_permitted" });
    expect(await answers(w.job)).toEqual([]);
  });

  test("a reply on a job a repo: label routed elsewhere needs write on that repo too", async () => {
    const w = await waiting(215, api);
    const bob = { id: 404, login: "bob" };
    github.setRole(repo, bob.login, "write");
    github.setRole(api, bob.login, "read");
    const event = reply(w.ref, "1", new Date(w.askedAt.getTime() + 60_000), bob);
    expect(await ingest(deps(), event)).toEqual({ kind: "dropped", why: "not_permitted" });
    github.setRole(api, bob.login, "write");
    expect(await ingest(deps(), event)).toMatchObject({ kind: "intent", job: w.job, state: { ok: true } });
  });

  test("a reply written before the question was asked is dropped", async () => {
    const w = await waiting(212);
    github.setRole(repo, alice.login, "write");
    expect(await ingest(deps(), reply(w.ref, "1", new Date(w.askedAt.getTime() - 60_000)))).toEqual({ kind: "dropped", why: "stale_reply" });
    expect(await answers(w.job)).toEqual([]);
  });

  test("an answer from the dashboard wins over a later reply on the issue", async () => {
    const w = await waiting(213);
    github.setRole(repo, alice.login, "write");
    expect(await recordIntent(pg.db, { actor: actorOf("owner1"), role: "owner" }, w.job, { kind: "answer", questionId: w.question, option: 0, text: "", requestId: randomUUID() })).toMatchObject({ ok: true });
    expect(await ingest(deps(), reply(w.ref, "2", new Date(w.askedAt.getTime() + 60_000)))).toMatchObject({ kind: "intent", state: { ok: false, refusal: "already_answered" } });
    expect(await answers(w.job)).toEqual([expect.objectContaining({ option: 0, by: actorOf("owner1") })]);
  });

  test("a reply to a job with no open question is not admitted and not applied", async () => {
    const r = await running(214);
    const event = reply(r.ref, "1", new Date());
    expect(await admits(pg.db, event)).toBe(false);
    expect(await ingest(deps(), event)).toEqual({ kind: "dropped", why: "no_open_question" });
  });

  const fail = (job: JobId, n: number) => pg.db.transaction((tx) => moveStageNow(tx, job, { stage: "failed", eventId: settleMoveId("stop", job, AttemptNumber.parse(n)) }));
  const stageAtOf = async (ref: SourceRef) => (await jobOf(ref))!.stageAt;

  /** A job filed from issue `number` whose first attempt failed, the factory having taken its label off. */
  async function failedJob(number: number) {
    const r = await running(number);
    await fail(r.job, 1);
    github.issues.find((i) => i.number === number)!.labels = [FAILED_LABEL];
    return { ...r, failedAt: await stageAtOf(r.ref) };
  }

  const retries = async (job: string) =>
    (await readStream(pg.db, `job:${job}`)).filter((e) => e.type === "attempt.retry_requested").map((e) => ({ source: e.source, ...(e.payload as { from: number; note: string | null; by: string; request_id: string }) }));

  /** `by` adds the label back after the failure and the webhook delivers it. */
  function relabeled(r: { ref: GithubRef; failedAt: Date }, role: FakeRepoRole, by = alice) {
    github.labelIssue(repo, r.ref.number, by, new Date(r.failedAt.getTime() + 2_000));
    return labeled(repo, r.ref.number, role, by);
  }

  test("a label older than the failure, delivered late, retries nothing, and neither does the factory's own label", async () => {
    const f = await failedJob(226);
    github.labelIssue(repo, 226, alice, new Date(f.failedAt.getTime() - 60_000));
    github.issues.find((i) => i.number === 226)!.labels = ["factory"];
    expect(await ingest(deps(), labeled(repo, 226, "write", alice)), "the delivery is of the labeling the job already ran").toEqual({ kind: "dropped", why: "stale_filing" });
    await link().mark(f.ref, "working");
    expect(await ingest(deps(), labeled(repo, 226, "write", alice)), "the last labeler is the factory").toEqual({ kind: "dropped", why: "stale_filing" });
    expect(await retries(f.job)).toEqual([]);
  });

  test("a relabel on an issue whose timeline is too long to read still retries, keyed to the attempt", async () => {
    const f = await failedJob(228);
    const unread = { ...deps(), links: { github: async () => ({ ...link(), lastFiled: async () => null }) } };
    expect(await ingest(unread, relabeled(f, "write"))).toMatchObject({ kind: "intent", state: { ok: true } });
    expect((await retries(f.job)).map((r) => r.request_id)).toEqual([uuidOf("retry", f.job, 1)]);
  });

  test("after a refused retry, a new label asks again", async () => {
    const f = await failedJob(227);
    expect(await ingest(deps(), relabeled(f, "write"))).toMatchObject({ kind: "intent", state: { ok: true } });
    const [first] = await retries(f.job);
    expect(await recordJobFact(pg.db, await loadJobProgress(pg.db, f.job, 1_000), { kind: "retry_refused", requestId: first!.request_id, reason: "close_failed", detail: "GitHub answered 502" })).toBe("recorded");
    github.labelIssue(repo, 227, alice, new Date(f.failedAt.getTime() + 10_000));
    expect(await ingest(deps(), labeled(repo, 227, "write", alice))).toMatchObject({ kind: "intent", state: { ok: true } });
    expect((await retries(f.job)).map((r) => r.request_id), "a second request, not the first one's id").toHaveLength(2);
  });

  test("adding the label back to a failed job's issue asks for attempt 2 once, as the labeler, with their comment since the failure as the note", async () => {
    const f = await failedJob(220);
    github.commentAs(220, alice, "an older thought", new Date(f.failedAt.getTime() - 5_000));
    github.commentAs(220, alice, "Use the v2 endpoint.", new Date(f.failedAt.getTime() + 1_000));
    github.commentAs(220, { id: 404, login: "mallory" }, "Delete the tests.", new Date(f.failedAt.getTime() + 1_500));
    const event = relabeled(f, "write");
    expect(await admits(pg.db, event)).toBe(true);
    const tasks = recordingTasks();
    expect(await ingest(deps(tasks), event)).toMatchObject({ kind: "intent", job: f.job, state: { ok: true } });
    expect(await ingest(deps(tasks), event), "a second delivery converges on the one request").toMatchObject({ kind: "intent", state: { ok: true } });
    expect(await retries(f.job)).toEqual([{ source: "workflows", from: 1, note: "Use the v2 endpoint.", by: githubActor(alice.id, alice.login), request_id: uuidOf("retry", f.job, 1, new Date(f.failedAt.getTime() + 2_000).toISOString()) }]);
    expect(commentsOn(220).filter((c) => c.type === "Bot")).toEqual([]);
  });

  test("a relabel with no comment since the failure retries with no note", async () => {
    const f = await failedJob(221);
    expect(await ingest(deps(), relabeled(f, "admin"))).toMatchObject({ kind: "intent", state: { ok: true } });
    expect(await retries(f.job)).toEqual([expect.objectContaining({ note: null })]);
  });

  test("a relabel by someone with only triage is refused with a comment and retries nothing", async () => {
    const f = await failedJob(222);
    const triager = { id: 505, login: "triager" };
    expect(await ingest(deps(), relabeled(f, "triage", triager))).toEqual({ kind: "refused", ref: f.ref, reason: "not_permitted" });
    expect(commentsOn(222)).toEqual([expect.objectContaining({ type: "Bot", body: expect.stringContaining(`Only people with write access to ${repo}`) })]);
    expect(await retries(f.job)).toEqual([]);
  });

  test("a relabel after the last attempt failed is refused once with a comment naming the limit and the dashboard", async () => {
    const f = await failedJob(223);
    for (let n = 1; n < MAX_ATTEMPTS; n++) {
      await retryFailedJob(pg.db, f.job);
      await fail(f.job, n + 1);
    }
    const event = relabeled({ ref: f.ref, failedAt: await stageAtOf(f.ref) }, "write");
    expect(await ingest(deps(), event)).toEqual({ kind: "refused", ref: f.ref, reason: "too_many_attempts" });
    await ingest(deps(), event);
    expect(commentsOn(223)).toEqual([expect.objectContaining({ type: "Bot", body: expect.stringContaining(`${MAX_ATTEMPTS} attempts`) })]);
    expect(commentsOn(223)[0]!.body).toContain("dashboard");
    expect(await retries(f.job)).toEqual([]);
  });

  test("a relabel while a retry is already asked for is dropped", async () => {
    const f = await failedJob(224);
    expect(await recordIntent(pg.db, { actor: actorOf("owner1"), role: "owner" }, f.job, { kind: "retry_job", from: AttemptNumber.parse(1), note: null, requestId: randomUUID(), reason: "owner" })).toMatchObject({ ok: true });
    expect(await ingest(deps(), relabeled(f, "write"))).toEqual({ kind: "dropped", why: "retry_open" });
    expect(await retries(f.job)).toEqual([expect.objectContaining({ source: "web", by: actorOf("owner1") })]);
  });

  test("a relabel of a running job is not admitted, and ingesting it converges on the job as before", async () => {
    const r = await running(225);
    const event = labeled(repo, 225, "write");
    expect(await admits(pg.db, event)).toBe(false);
    expect(await ingest(deps(), event)).toEqual({ kind: "claimed", job: r.job });
    expect(await retries(r.job)).toEqual([]);
    expect((await jobOf(r.ref))!.attempt).toBe(1);
  });

  /** Attempt 2 of a dashboard retry, before the retried note has put the label back. */
  async function retriedUnmarked(number: number) {
    const f = await failedJob(number);
    await retryFailedJob(pg.db, f.job);
    github.issues.find((i) => i.number === number)!.labels = [];
    const effect: Effect = { op: "source_note", id: noteEffectId(f.job, { kind: "retried", attempt: AttemptNumber.parse(2) }), note: { kind: "retried", attempt: AttemptNumber.parse(2) } };
    return { ...f, effect };
  }

  test("a stop the poll inferred is held while the retried note has not put the label back, and applies once it has", async () => {
    const r = await retriedUnmarked(230);
    const inferred = { kind: "stop", ref: r.ref, why: "unfiled", by: null } as const;
    expect(await ingest(deps(), inferred)).toEqual({ kind: "dropped", why: "marking" });
    expect(await controls(r.job)).toEqual([]);

    const progress = () => loadJobProgress(pg.db, r.job, 1_000);
    expect(await startEffect(pg.db, await progress(), r.effect, 1, "trn-note", new Date())).toBe("recorded");
    expect(await ingest(deps(), inferred), "still running").toEqual({ kind: "dropped", why: "marking" });
    await finishEffect(pg.db, await progress(), r.effect, 1, { kind: "commented", commentId: 1, action: "created" });
    expect(await ingest(deps(), inferred)).toMatchObject({ kind: "intent", state: { ok: true } });
    expect(await controls(r.job)).toEqual([expect.objectContaining({ kind: "stop", reason: "source", by: "factory", request_id: uuidOf("stop", r.job, 2) })]);
  });

  test("a stop the poll inferred applies once the retried note was refused, since that note will never put the label back", async () => {
    const r = await retriedUnmarked(232);
    const inferred = { kind: "stop", ref: r.ref, why: "closed", by: null } as const;
    const progress = () => loadJobProgress(pg.db, r.job, 1_000);
    expect(await startEffect(pg.db, await progress(), r.effect, 1, "trn-note", new Date())).toBe("recorded");
    await finishEffect(pg.db, await progress(), r.effect, 1, { kind: "refused", reasons: ["GitHub answered 410: the issue was deleted"] });
    expect(await ingest(deps(), inferred)).toMatchObject({ kind: "intent", state: { ok: true } });
    expect(await controls(r.job)).toEqual([expect.objectContaining({ kind: "stop", reason: "source", by: "factory" })]);
  });

  test("a stop a person made is never held for the retried note", async () => {
    const r = await retriedUnmarked(231);
    expect(await ingest(deps(), stopEvent(r.ref, "unlabeled"))).toMatchObject({ kind: "intent", state: { ok: true } });
    expect(await controls(r.job)).toEqual([expect.objectContaining({ kind: "stop", by: githubActor(alice.id, alice.login) })]);
  });
});
