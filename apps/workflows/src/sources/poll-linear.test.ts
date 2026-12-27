import { DEFAULT_SETTINGS, FACTORY_ACTOR, jobIdOf, linearActor, POLL_EVERY_MINUTES, RepoFullName, reportMoveId, type RunStatus, SandboxId, SnapshotId, type TaskStarter } from "@factory/core";
import { appendTurnLines, claimJob, createDatabase, loadTurnProgress, moveStage, readStream, recordTurnFact, schema, seedRepo, type TurnFact } from "@factory/db";
import type { ParsedLine } from "@factory/events";
import { migrate } from "@factory/db/migrate";
import { linearCommentId } from "@factory/sources";
import { linearClient, linearLink } from "@factory/sources/link";
import { describeDb, FakeLinear, type FakeLinearUser, freshDatabase } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import type { IngestSourceDeps } from "./ingest-source";
import { pollSources } from "./poll-sources";

const repo = RepoFullName.parse("acme/web");
const TICK_MS = POLL_EVERY_MINUTES * 60_000;

const recordingTasks = (): TaskStarter => ({
  start: async (_task, _args, key) => ({ runId: `trn-${key}` }),
  status: async (): Promise<RunStatus> => "running",
  cancel: async () => "canceled" as const,
});

const started: TurnFact[] = [
  { kind: "sandbox_reserved", name: "fx-poll", recipeHash: null, baseBranch: "main" },
  { kind: "sandbox_attached", name: "fx-poll", sandboxId: SandboxId.parse("sbx-poll"), snapshotId: SnapshotId.parse("snp-poll"), credential: "proxy" },
  { kind: "workspace_prepared", path: "/workspace/poll", baseSha: "e".repeat(40), mode: "clone" },
  { kind: "turn_started", runId: "trn-turn", sandboxId: SandboxId.parse("sbx-poll"), deadline: new Date(Date.now() + 3_600_000), credential: "proxy" },
];

describeDb("the sources poll catches what a missed Linear webhook left behind", () => {
  let world: Awaited<ReturnType<typeof setup>>;

  async function setup() {
    const database = await freshDatabase({ setup: migrate });
    const pg = createDatabase(database.url, 4);
    await seedRepo(pg.db, repo);
    const linear = new FakeLinear();
    const alice = linear.addUser("Alice Member");
    const guest = linear.addUser("Gus Guest", { guest: true });
    const deps = (organizationId: string): IngestSourceDeps => ({
      db: pg.db,
      tasks: async () => recordingTasks(),
      settings: { ...DEFAULT_SETTINGS, maxRunning: 1_000 },
      links: { linear: async () => linearLink(linearClient(linear.apiKey, { fetch: linear.fetch }), pg.db, { defaultRepo: repo, organizationId }) },
      log: () => {},
    });
    let tick = 0;
    const poll = (organizationId = linear.organization.id) => pollSources(deps(organizationId), { at: new Date(tick++ * TICK_MS).toISOString() });
    return { database, pg, linear, alice, guest, poll };
  }

  beforeAll(async () => {
    world = await setup();
  });
  afterAll(async () => {
    await world?.pg.end();
    await world?.database.drop();
  });

  const job = (issue: string) => jobIdOf({ source: "linear", issue });
  const claimedBy = async (issue: string) =>
    (await world.pg.db.select({ by: schema.events.source }).from(schema.events).where(and(eq(schema.events.job, job(issue)), eq(schema.events.type, "job.claimed")))).map((e) => e.by);
  const stream = async (issue: string, type: string) => (await readStream(world.pg.db, `job:${job(issue)}`)).filter((e) => e.type === type).map((e) => e.payload as Record<string, unknown>);

  function labeledUnheard(by: FakeLinearUser) {
    const issue = world.linear.seedIssue({ title: "As Linear has it", description: "now" });
    world.linear.label(issue.id, "factory", by, new Date(Date.now() - 60_000));
    return issue;
  }

  async function running(by: FakeLinearUser = world.alice) {
    const issue = world.linear.seedIssue({ labels: ["factory"], state: "In Progress" });
    const claimed = await claimJob(world.pg.db, { source: "linear", externalId: issue.id, task: "Fix it", repo, claimedBy: linearActor(by.id, by.name), harness: "claude", model: null }, 1_000);
    for (const fact of started) expect(await recordTurnFact(world.pg.db, await loadTurnProgress(world.pg.db, claimed.turn!), fact)).toBe("recorded");
    return { issue, job: claimed.job, turn: claimed.turn! };
  }

  async function waiting() {
    const r = await running();
    const report = { kind: "event", seq: 1, event: { type: "stage.reported", payload: { stage: "waiting", summary: "two fit", question: { text: "Which name?", options: ["max_items", "limit"] } } } } satisfies ParsedLine;
    const askedAt = await world.pg.db.transaction(async (tx) => {
      const [row] = await appendTurnLines(tx, { job: r.job, turn: r.turn }, [report]);
      await moveStage(tx, r.job, { stage: "waiting", at: row!.createdAt, eventId: reportMoveId(r.turn, 1) });
      return row!.createdAt;
    });
    await recordTurnFact(world.pg.db, await loadTurnProgress(world.pg.db, r.turn), { kind: "turn_ended", outcome: "done", lastSeq: 1, costUsd: null });
    return { ...r, askedAt };
  }

  test("a label whose webhook was missed is filed by the next poll, as the person who added it, once", async () => {
    const issue = labeledUnheard(world.alice);
    const historyReads = () => world.linear.calls.filter((c) => c.operation === "Labeling" && c.variables.id === issue.id).length;
    await world.poll();
    const filing = historyReads();
    await world.poll();
    expect(await claimedBy(issue.id)).toEqual([linearActor(world.alice.id, world.alice.name)]);
    expect(historyReads(), "a filed issue's history is not read again").toBe(filing);
  });

  test("a label by a guest is refused with one comment, and the next poll leaves it alone", async () => {
    const issue = labeledUnheard(world.guest);
    await world.poll();
    await world.poll();
    expect(world.linear.commentsOn(issue.id).map((c) => c.body)).toEqual([expect.stringContaining("may not file jobs with the factory")]);
    expect(world.linear.writesTo(linearCommentId(`refused:not_permitted:${issue.id}`)).map((w) => w.operation), "no second create and no edit").toEqual(["CommentCreate"]);
    expect(await claimedBy(issue.id)).toEqual([]);
  });

  test.each([
    ["removed label", (issue: string) => void world.linear.unlabel(issue, "factory", world.alice)],
    ["canceled issue", (issue: string) => void world.linear.move(issue, "Canceled", world.alice)],
    ["archived issue", (issue: string) => void (world.linear.issue(issue).archivedAt = new Date().toISOString())],
    ["deleted issue", (issue: string) => void (world.linear.issue(issue).deleted = true)],
  ])("a %s whose webhook was missed stops the job once, as the factory", async (_name, withdraw) => {
    const r = await running();
    withdraw(r.issue.id);
    await world.poll();
    await world.poll();
    expect(await stream(r.issue.id, "control.requested")).toEqual([expect.objectContaining({ kind: "stop", reason: "source", by: FACTORY_ACTOR })]);
  });

  test("a factory label inside a label group files nothing, and an issue already marked factory-failed is not picked up", async () => {
    const grouped = world.linear.seedIssue();
    world.linear.issue(grouped.id).labelIds.push(world.linear.labelNamed("factory", "Area").id);
    world.linear.issue(grouped.id).history.push({ createdAt: new Date(Date.now() - 60_000).toISOString(), addedLabelIds: world.linear.issue(grouped.id).labelIds, actorId: world.alice.id });
    const failed = labeledUnheard(world.alice);
    world.linear.label(failed.id, "factory-failed", world.alice);
    await world.poll();
    expect(await claimedBy(grouped.id)).toEqual([]);
    expect(await claimedBy(failed.id)).toEqual([]);
  });

  test("a key from another workspace sees every issue as gone, and stops no job", async () => {
    const r = await running();
    world.linear.issue(r.issue.id).deleted = true;
    await world.poll(crypto.randomUUID());
    expect(await stream(r.issue.id, "control.requested")).toEqual([]);
  });

  test("an issue with more labels than one read returns is not taken as unlabeled", async () => {
    const r = await running();
    const issue = world.linear.issue(r.issue.id);
    issue.labelIds = [...Array.from({ length: 20 }, (_, i) => world.linear.labelNamed(`area-${i}`).id), ...issue.labelIds];
    await world.poll();
    expect(await stream(r.issue.id, "control.requested")).toEqual([]);
  });

  test("a job whose issue is back in an unstarted state with the label is neither stopped nor filed again", async () => {
    const r = await running();
    world.linear.move(r.issue.id, "Todo", world.alice);
    await world.poll();
    expect(await stream(r.issue.id, "control.requested")).toEqual([]);
    expect(await claimedBy(r.issue.id)).toHaveLength(1);
  });

  test("a reply whose webhook was missed answers the open question; the factory's own question comment does not, though the key is the owner's", async () => {
    const w = await waiting();
    const after = (s: number) => new Date(w.askedAt.getTime() + s * 1_000);
    const question = world.linear.commentAs(w.issue.id, world.linear.viewer, "**Marshal Factory** has a question:\n\n1. max_items\n2. limit", after(1));
    world.linear.comments.delete(question.id);
    world.linear.comments.set(linearCommentId(`note:${w.job}:q`), { ...question, id: linearCommentId(`note:${w.job}:q`) });
    world.linear.commentAs(w.issue.id, world.linear.addUser("Linear Bot", { app: true }), "1", after(2));
    world.linear.commentAs(w.issue.id, world.linear.viewer, "2) it reads better", after(3));
    await world.poll();
    await world.poll();
    expect(await stream(w.issue.id, "answer.recorded")).toEqual([expect.objectContaining({ option: 1, text: "it reads better", by: linearActor(world.linear.viewer.id, world.linear.viewer.name) })]);
  });

  test("the earliest reply answers, though Linear lists the newest first over more than one page", async () => {
    const w = await waiting();
    const after = (s: number) => new Date(w.askedAt.getTime() + s * 1_000);
    world.linear.commentAs(w.issue.id, world.alice, "1", after(1));
    for (let i = 0; i < 100; i++) world.linear.commentAs(w.issue.id, world.alice, "2", after(2 + i));
    await world.poll();
    expect(await stream(w.issue.id, "answer.recorded")).toEqual([expect.objectContaining({ option: 0 })]);
  });
});
