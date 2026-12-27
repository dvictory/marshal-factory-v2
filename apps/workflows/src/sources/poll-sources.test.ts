import { AS_FACTORY, DEFAULT_SETTINGS, FACTORY_ACTOR, githubActor, type GithubRef, jobIdOf, POLL_EVERY_MINUTES, RepoFullName, reportMoveId, type RunStatus, SandboxId, SnapshotId, type TaskStarter } from "@factory/core";
import { appendTurnLines, claimJob, createDatabase, loadTurnProgress, moveStage, readStream, recordIntent, recordTurnFact, schema, seedRepo, type TurnFact } from "@factory/db";
import type { ParsedLine } from "@factory/events";
import { migrate } from "@factory/db/migrate";
import { moveStageNow } from "@factory/db/testing";
import { prReader } from "@factory/github";
import { githubIssues } from "@factory/sources";
import { githubLink, ingest, POLL, type PollBudget } from "@factory/sources/link";
import { describeDb, FakeGitHub, freshDatabase } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { IngestSourceDeps } from "./ingest-source";
import { pollSources } from "./poll-sources";

const repo = RepoFullName.parse("acme/web");
const alice = { id: 101, login: "alice" };
const triager = { id: 202, login: "triager" };
const TICK_MS = POLL_EVERY_MINUTES * 60_000;

const recordingTasks = (): TaskStarter => ({
  start: async (_task, _args, key) => ({ runId: `trn-${key}` }),
  status: async (): Promise<RunStatus> => "running",
  cancel: async () => "canceled" as const,
});

async function setup() {
  const database = await freshDatabase({ setup: migrate });
  const pg = createDatabase(database.url, 4);
  await seedRepo(pg.db, repo);
  const github = new FakeGitHub();
  github.installations.set(repo, 1);
  github.setRole(repo, alice.login, "write");
  github.setRole(repo, triager.login, "triage");
  const logs: { msg: string; fields: Record<string, unknown> }[] = [];
  const deps = (budget: PollBudget = POLL): IngestSourceDeps => ({
    db: pg.db,
    tasks: async () => recordingTasks(),
    settings: { ...DEFAULT_SETTINGS, maxRunning: 1_000 },
    links: { github: async () => link(budget) },
    log: (msg, fields) => void logs.push({ msg, fields }),
  });
  const link = (budget: PollBudget = POLL) => githubLink(prReader({ appId: github.appId, privateKey: github.privateKey }, github.fetch), pg.db, budget);
  let tick = 0;
  const poll = (budget?: PollBudget) => pollSources(deps(budget), { at: new Date(tick++ * TICK_MS).toISOString() });
  return { database, pg, github, logs, link, deps, poll };
}

describeDb("the sources poll catches what a missed webhook left behind", () => {
  let world: Awaited<ReturnType<typeof setup>>;
  beforeAll(async () => {
    world = await setup();
  });
  afterAll(async () => {
    await world?.pg.end();
    await world?.database.drop();
  });

  const ref = (number: number): GithubRef => ({ source: "github", repo, number });
  const jobOf = async (number: number) => (await world.pg.db.select().from(schema.jobs).where(eq(schema.jobs.id, jobIdOf(ref(number)))))[0];
  const claimedBy = async (number: number) =>
    (await world.pg.db.select({ source: schema.events.source }).from(schema.events).where(and(eq(schema.events.job, jobIdOf(ref(number))), eq(schema.events.type, "job.claimed")))).map((e) => e.source);
  const stream = async (job: string, type: string) => (await readStream(world.pg.db, `job:${job}`)).filter((e) => e.type === type).map((e) => e.payload as Record<string, unknown>);
  const commentsOn = (number: number) => world.github.comments.filter((c) => c.number === number);
  const issue = (number: number) => world.github.issues.find((i) => i.number === number)!;

  /** An issue someone labeled while the webhook was down. */
  function labeledUnheard(number: number, by: { id: number; login: string }, at = new Date(Date.now() - 60_000)) {
    world.github.seedIssue(repo, number, { labels: [], title: `Issue ${number}`, body: "As GitHub has it now." });
    world.github.labelIssue(repo, number, by, at);
  }

  const started: TurnFact[] = [
    { kind: "sandbox_reserved", name: "fx-poll", recipeHash: null, baseBranch: "main" },
    { kind: "sandbox_attached", name: "fx-poll", sandboxId: SandboxId.parse("sbx-poll"), snapshotId: SnapshotId.parse("snp-poll"), credential: "proxy" },
    { kind: "workspace_prepared", path: "/workspace/poll", baseSha: "e".repeat(40), mode: "clone" },
    { kind: "turn_started", runId: "trn-turn", sandboxId: SandboxId.parse("sbx-poll"), deadline: new Date(Date.now() + 3_600_000), credential: "proxy" },
  ];

  async function running(number: number) {
    world.github.seedIssue(repo, number);
    const claimed = await claimJob(world.pg.db, { source: "github", externalId: `${repo}#${number}`, task: "Fix it", repo, claimedBy: githubActor(alice.id, alice.login), harness: "claude", model: null }, 1_000);
    for (const fact of started) expect(await recordTurnFact(world.pg.db, await loadTurnProgress(world.pg.db, claimed.turn!), fact)).toBe("recorded");
    return { job: claimed.job, turn: claimed.turn! };
  }

  async function waiting(number: number) {
    const r = await running(number);
    const report = { kind: "event", seq: 1, event: { type: "stage.reported", payload: { stage: "waiting", summary: "two fit", question: { text: "Which name?", options: ["max_items", "limit"] } } } } satisfies ParsedLine;
    const askedAt = await world.pg.db.transaction(async (tx) => {
      const [row] = await appendTurnLines(tx, { job: r.job, turn: r.turn }, [report]);
      await moveStage(tx, r.job, { stage: "waiting", at: row!.createdAt, eventId: reportMoveId(r.turn, 1) });
      return row!.createdAt;
    });
    await recordTurnFact(world.pg.db, await loadTurnProgress(world.pg.db, r.turn), { kind: "turn_ended", outcome: "done", lastSeq: 1, costUsd: null });
    return { ...r, askedAt };
  }

  test("a label whose webhook was missed is claimed by the next poll, as the person who added it, once", async () => {
    labeledUnheard(1, alice);
    await world.poll();
    expect(await jobOf(1)).toMatchObject({ title: "Issue 1", task: "Issue 1\n\nAs GitHub has it now." });
    expect(await claimedBy(1)).toEqual([githubActor(alice.id, alice.login)]);
    await world.poll();
    expect(await claimedBy(1)).toHaveLength(1);
    expect(world.github.calls.filter((c) => c.path.includes("/issues/1/timeline?")), "a thread with a job is not looked at again").toHaveLength(1);
  });

  test("a label by someone without repo write is refused with one comment, and a later label by a writer files it", async () => {
    labeledUnheard(2, triager);
    await world.poll();
    await world.poll();
    expect(commentsOn(2)).toEqual([expect.objectContaining({ type: "Bot", body: expect.stringContaining(`Only people with write access to ${repo}`) })]);
    expect(world.github.writes().filter((w) => w.path.includes("/issues/")).map((w) => w.method), "the second poll leaves the refusal alone").not.toContain("PATCH");
    expect(await jobOf(2)).toBeUndefined();

    world.github.labelIssue(repo, 2, alice, new Date(Date.now() + 60_000));
    await world.poll();
    expect(await claimedBy(2)).toEqual([githubActor(alice.id, alice.login)]);
  });

  test("a pull request carrying the label is ignored", async () => {
    world.github.seedIssue(repo, 3, { labels: [], pr: true });
    world.github.labelIssue(repo, 3, alice);
    await world.poll();
    expect(await jobOf(3)).toBeUndefined();
    expect(world.github.calls.filter((c) => c.path.includes("/issues/3/"))).toEqual([]);
  });

  test.each([
    ["removed label", 10, () => void (issue(10).labels = [])],
    ["closed issue", 11, () => void (issue(11).state = "closed")],
  ])("a %s whose webhook was missed stops the job once, as the factory", async (_name, number, withdraw) => {
    const r = await running(number);
    withdraw();
    await world.poll();
    await world.poll();
    expect(await stream(r.job, "control.requested")).toEqual([expect.objectContaining({ kind: "stop", reason: "source", by: FACTORY_ACTOR })]);
  });

  test("an open, labeled issue's job is not stopped", async () => {
    const r = await running(12);
    await world.poll();
    expect(await stream(r.job, "control.requested")).toEqual([]);
  });

  test("a reply whose webhook was missed answers the open question; the factory's notes and outsiders' comments do not", async () => {
    const w = await waiting(20);
    const after = (s: number) => new Date(w.askedAt.getTime() + s * 1_000);
    world.github.comments.push({ id: 9_001, number: 20, body: "The agent asks: Which name?\n\n<!-- factory:question -->", type: "Bot", createdAt: after(1), updatedAt: after(1) });
    world.github.commentAs(20, { id: 303, login: "drive-by", association: "NONE" }, "1", after(2));
    world.github.commentAs(20, alice, "2) it reads better", after(3));
    await world.poll();
    expect(await stream(w.job, "answer.recorded")).toEqual([expect.objectContaining({ option: 1, text: "it reads better", by: githubActor(alice.id, alice.login) })]);
  });

  test("issues refused on every tick cannot starve the read of a missed reply", async () => {
    const w = await waiting(60);
    world.github.commentAs(60, alice, "1", new Date(w.askedAt.getTime() + 1_000));
    const asking = (await world.pg.db.select({ id: schema.jobs.id }).from(schema.jobs).where(eq(schema.jobs.stage, "waiting"))).length;
    // Enough refused issues to spend the whole budget on labeler reads if answers had no share of their own.
    for (let i = 0; i < 3 * asking + 3; i++) labeledUnheard(61 + i, triager);
    await world.poll({ maxGets: 1 + 3 * asking, maxNewClaims: 100 });
    expect(await stream(w.job, "answer.recorded")).toEqual([expect.objectContaining({ option: 0, by: githubActor(alice.id, alice.login) })]);
  });

  test("the webhook and the poll for the same event converge on one job, one stop and one answer", async () => {
    const deps = world.deps();
    labeledUnheard(30, alice);
    const label = githubIssues.parse({ kind: "label", added: true, label: "factory", repo, number: 30, title: "Issue 30", body: "", isPr: false, sender: { ...alice, bot: false } });
    expect(await ingest(deps, label)).toMatchObject({ kind: "claimed" });

    const stopped = await running(31);
    issue(31).state = "closed";
    expect(await ingest(deps, { kind: "stop", ref: ref(31), why: "closed", by: { source: "github", ...alice } })).toMatchObject({ kind: "intent", state: { ok: true } });

    const w = await waiting(32);
    const reply = world.github.commentAs(32, alice, "1", new Date(w.askedAt.getTime() + 60_000));
    const answer = githubIssues.parse({ kind: "comment", repo, number: 32, isPr: false, commentId: reply.id, body: "1", createdAt: reply.createdAt!.toISOString(), author: { ...alice, bot: false, association: "COLLABORATOR" } });
    expect(await ingest(deps, answer)).toMatchObject({ kind: "intent", state: { ok: true } });

    await world.poll();
    expect(await claimedBy(30)).toHaveLength(1);
    expect(await stream(stopped.job, "control.requested")).toEqual([expect.objectContaining({ by: githubActor(alice.id, alice.login) })]);
    expect(await stream(w.job, "answer.recorded")).toHaveLength(1);
  });

  /** A job whose first attempt failed, its issue labeled by alice before the failure and the label then taken off. */
  async function failed(number: number) {
    const r = await running(number);
    world.github.labelIssue(repo, number, alice, new Date(Date.now() - 3_600_000));
    await world.pg.db.transaction((tx) => moveStageNow(tx, r.job, { stage: "failed", eventId: `turn_failed:${r.turn}` }));
    const failedAt = (await jobOf(number))!.stageAt;
    issue(number).labels = [];
    return { ...r, failedAt };
  }
  const retries = (job: string) => stream(job, "attempt.retry_requested");

  test("a person's label added back after the failure retries the job once, as that person", async () => {
    const f = await failed(70);
    world.github.labelIssue(repo, 70, alice, new Date(f.failedAt.getTime() + 1_000));
    await world.poll();
    await world.poll();
    expect(await retries(f.job)).toEqual([expect.objectContaining({ from: 1, by: githubActor(alice.id, alice.login) })]);
  });

  test("the label the factory adds back itself, or one older than the failure, retries nothing", async () => {
    const byFactory = await failed(71);
    await world.link().mark(ref(71), "working");
    expect(issue(71).labels).toContain("factory");
    const older = await failed(72);
    issue(72).labels = ["factory"];
    await world.poll();
    expect(await retries(byFactory.job)).toEqual([]);
    expect(await retries(older.job)).toEqual([]);
  });

  test("a label added back while the stop is still landing retries the job once it has failed", async () => {
    const r = await running(74);
    world.github.labelIssue(repo, 74, alice, new Date(Date.now() - 3_600_000));
    expect(await recordIntent(world.pg.db, AS_FACTORY, r.job, { kind: "stop", requestId: randomUUID(), reason: "source" })).toMatchObject({ ok: true });
    const stopAt = (await jobOf(74))!.stopRequestedAt!;
    world.github.labelIssue(repo, 74, alice, new Date(stopAt.getTime() + 1));
    await Bun.sleep(5);
    await world.pg.db.transaction((tx) => moveStageNow(tx, r.job, { stage: "failed", eventId: `stop:${r.job}#1` }));
    expect((await jobOf(74))!.stageAt.getTime(), "the label predates the failure").toBeGreaterThan(stopAt.getTime() + 1);
    await world.poll();
    expect(await retries(r.job)).toEqual([expect.objectContaining({ from: 1, by: githubActor(alice.id, alice.login) })]);
  });

  test("a retry delivered by the webhook and then found by the poll is asked for once", async () => {
    const f = await failed(73);
    world.github.labelIssue(repo, 73, alice, new Date(f.failedAt.getTime() + 1_000));
    const label = githubIssues.parse({ kind: "label", added: true, label: "factory", repo, number: 73, title: "Issue 73", body: "", isPr: false, sender: { ...alice, bot: false } });
    expect(await ingest(world.deps(), label)).toMatchObject({ kind: "intent", state: { ok: true } });
    await world.poll();
    expect(await retries(f.job)).toHaveLength(1);
  });

  test("a source whose link cannot be built, such as a Linear key that will not unseal, holds up neither the GitHub poll nor a GitHub event", async () => {
    labeledUnheard(42, alice);
    const linear = async () => Promise.reject(new Error("the stored Linear key does not unseal"));
    const deps = { ...world.deps(), links: { linear, github: async () => world.link() } };
    const summary = await pollSources(deps, { at: new Date(998 * TICK_MS).toISOString() });
    expect(summary.failed).toBe(1);
    expect(await claimedBy(42)).toHaveLength(1);
    expect(world.logs).toContainEqual(expect.objectContaining({ msg: "poll source failed", fields: { source: "linear", error: "the stored Linear key does not unseal" } }));
    const f = await failed(43);
    world.github.labelIssue(repo, 43, alice, new Date(f.failedAt.getTime() + 1_000));
    const label = githubIssues.parse({ kind: "label", added: true, label: "factory", repo, number: 43, title: "Issue 43", body: "", isPr: false, sender: { ...alice, bot: false } });
    expect(await ingest(deps, label)).toMatchObject({ kind: "intent", state: { ok: true } });
  });

  test("one event that fails does not stop the rest of the tick", async () => {
    labeledUnheard(40, alice);
    labeledUnheard(41, alice);
    const github = world.link();
    const failing = { ...github, current: (r: GithubRef) => (r.number === 40 ? Promise.reject(new Error("GitHub answered 502")) : github.current(r)) };
    const summary = await pollSources({ ...world.deps(), links: { github: async () => failing } }, { at: new Date(999 * TICK_MS).toISOString() });
    expect(summary.failed).toBe(1);
    expect(await jobOf(40)).toBeUndefined();
    expect(await claimedBy(41)).toHaveLength(1);
    expect(world.logs).toContainEqual(expect.objectContaining({ msg: "poll event failed", fields: expect.objectContaining({ error: "GitHub answered 502" }) }));
  });
});

describeDb("the sources poll under its read budget", () => {
  let world: Awaited<ReturnType<typeof setup>>;
  beforeAll(async () => {
    world = await setup();
  });
  afterAll(async () => {
    await world?.pg.end();
    await world?.database.drop();
  });

  test("a tick cut short by the budget logs it, and later ticks reach the rest even when the first stays unresolved", async () => {
    for (const number of [1, 2, 3]) {
      world.github.seedIssue(repo, number, { labels: [] });
      world.github.labelIssue(repo, number, triager, new Date(Date.now() - 60_000));
    }
    const refused = () => [1, 2, 3].filter((n) => world.github.comments.some((c) => c.number === n && c.type === "Bot"));
    const budget = { maxGets: 2, maxNewClaims: 10 };
    await world.poll(budget);
    expect(refused(), "one list read and one labeler read").toHaveLength(1);
    expect(world.logs).toContainEqual(expect.objectContaining({ msg: "poll cut short by its budget", fields: expect.objectContaining({ gets: 2, unread: expect.objectContaining({ labelers: 2 }) }) }));
    await world.poll(budget);
    await world.poll(budget);
    expect(refused()).toEqual([1, 2, 3]);
  });

  test("a tick files at most maxNewClaims new issues", async () => {
    for (const number of [11, 12, 13]) {
      world.github.seedIssue(repo, number, { labels: [] });
      world.github.labelIssue(repo, number, alice, new Date(Date.now() - 60_000));
    }
    await world.poll({ maxGets: 60, maxNewClaims: 2 });
    expect(await world.pg.db.select({ id: schema.jobs.id }).from(schema.jobs)).toHaveLength(2);
  });
});
