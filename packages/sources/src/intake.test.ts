import { ActorId, actorOf, DEFAULT_REPO_POLICY, DEFAULT_SETTINGS, externalIdOf, type GithubRef, jobIdOf, RepoFullName, type RunStatus, type TaskStarter } from "@factory/core";
import { changeSettings, createDatabase, type Database, loadSettings, schema, seedRepo, setRepoPolicy } from "@factory/db";
import { migrate } from "@factory/db/migrate";
import { describeDb, freshDatabase, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { and, eq, inArray } from "drizzle-orm";
import { intake, type IntakeRequest } from "./intake";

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

const NO_CAP = { ...DEFAULT_SETTINGS, maxRunning: 1_000 };
const repo = RepoFullName.parse("acme/web");
const disabled = RepoFullName.parse("acme/archived");
const by = ActorId.parse("user:owner1");
const issue = (number: number): GithubRef => ({ source: "github", repo, number });
const fromIssue = (ref: GithubRef, overrides: Partial<IntakeRequest> = {}): IntakeRequest => ({ source: ref.source, externalId: externalIdOf(ref), task: "Fix the login bug", repo: ref.repo, by, ...overrides });

describeDb("intake", () => {
  let database: TestDatabase;
  let pg: Database;
  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 4);
    await seedRepo(pg.db, repo);
    await pg.db.insert(schema.repos).values({ fullName: disabled, enabled: false });
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  const jobRow = async (job: string) => (await pg.db.select().from(schema.jobs).where(eq(schema.jobs.id, job)))[0];
  const claimedBy = async (job: string) =>
    (await pg.db.select({ source: schema.events.source }).from(schema.events).where(and(eq(schema.events.job, job), eq(schema.events.type, "job.claimed")))).map((e) => e.source);

  test("a source job is claimed on the claude harness with no model, as the actor who filed it, and its first run starts", async () => {
    const tasks = recordingTasks();
    const ref = issue(1);
    const result = await intake({ db: pg.db, tasks: async () => tasks, settings: NO_CAP }, fromIssue(ref));
    if (result.kind !== "claimed") throw new Error(`refused: ${result.reason}`);
    expect(result.claimed.job).toBe(jobIdOf(ref));
    expect(await jobRow(result.claimed.job)).toMatchObject({ source: "github", repo, title: "Fix the login bug", harness: "claude", model: null, harnessFrom: "workspace" });
    expect(await claimedBy(result.claimed.job)).toEqual([by]);
    expect(tasks.keys).toEqual([`runTurn:${result.claimed.turn}:1`]);
  });

  test.each([
    ["not registered", RepoFullName.parse("acme/unknown")],
    ["disabled", disabled],
  ])("a repo that is %s is refused, and nothing is claimed or started", async (_, target) => {
    const tasks = recordingTasks();
    const ref: GithubRef = { source: "github", repo: target, number: 7 };
    expect(await intake({ db: pg.db, tasks: async () => tasks, settings: NO_CAP }, fromIssue(ref))).toEqual({ kind: "refused", reason: "repo_unavailable" });
    expect(await jobRow(jobIdOf(ref))).toBeUndefined();
    expect(await pg.db.select().from(schema.events).where(eq(schema.events.job, jobIdOf(ref)))).toEqual([]);
    expect(tasks.keys).toEqual([]);
  });

  test("the same request twice converges on one job and one run", async () => {
    const tasks = recordingTasks();
    const deps = { db: pg.db, tasks: async () => tasks, settings: NO_CAP };
    const ref = issue(2);
    const [first, second] = await Promise.all([intake(deps, fromIssue(ref)), intake(deps, fromIssue(ref))]);
    expect(second).toEqual(first);
    expect(await intake(deps, fromIssue(ref, { task: "a later edit of the issue" }))).toEqual(first);
    expect((await jobRow(jobIdOf(ref)))?.title).toBe("Fix the login bug");
    if (first.kind !== "claimed") throw new Error("refused");
    expect(new Set(tasks.keys)).toEqual(new Set([`runTurn:${first.claimed.turn}:1`]));
    const dispatched = await pg.db.select().from(schema.events).where(and(eq(schema.events.job, first.claimed.job), eq(schema.events.type, "turn.dispatched")));
    expect(dispatched).toHaveLength(1);
  });

  test("a dispatch that fails is logged, not thrown, and leaves the claimed turn pending for the reconcile cron", async () => {
    const logged: { msg: string; fields: Record<string, unknown> }[] = [];
    const ref = issue(3);
    const result = await intake(
      { db: pg.db, tasks: async () => Promise.reject(new Error("the queue is down")), settings: NO_CAP, log: (msg, fields) => logged.push({ msg, fields }) },
      fromIssue(ref),
    );
    if (result.kind !== "claimed" || !result.claimed.turn) throw new Error("expected a claimed turn");
    expect(logged).toEqual([{ msg: "the first run did not start; the reconcile cron dispatches it", fields: { job: jobIdOf(ref), error: "Error: the queue is down" } }]);
    const [turn] = await pg.db.select().from(schema.turns).where(eq(schema.turns.id, result.claimed.turn));
    expect(turn?.state).toBe("pending");
  });

  test("an issue that names no harness takes the workspace default harness and model from the settings row", async () => {
    await changeSettings(pg.db, { next: { ...DEFAULT_SETTINGS, defaultHarness: "codex", defaultModel: "gpt-6.2-sol", maxRunning: 50 }, by: actorOf("owner1"), requestId: crypto.randomUUID() });
    const ref = issue(4);
    const result = await intake({ db: pg.db, tasks: async () => recordingTasks(), settings: await loadSettings(pg.db) }, fromIssue(ref));
    if (result.kind !== "claimed") throw new Error(`refused: ${result.reason}`);
    expect(await jobRow(result.claimed.job)).toMatchObject({ harness: "codex", model: "gpt-6.2-sol" });

    const named = await intake({ db: pg.db, tasks: async () => recordingTasks(), settings: await loadSettings(pg.db) }, fromIssue(issue(5), { harness: "claude" }));
    if (named.kind !== "claimed") throw new Error("refused");
    expect(await jobRow(named.claimed.job), "a named harness keeps its own model, not the workspace's").toMatchObject({ harness: "claude", model: null });
  });

  test("a max running lowered on the settings row holds the next job back", async () => {
    const live = (await pg.db.select().from(schema.turns).where(inArray(schema.turns.state, ["pending", "running"]))).length;
    const at = { ...DEFAULT_SETTINGS, maxRunning: live + 1 };
    await changeSettings(pg.db, { next: at, by: actorOf("owner1"), requestId: crypto.randomUUID() });
    const deps = async () => ({ db: pg.db, tasks: async () => recordingTasks(), settings: await loadSettings(pg.db) });
    const first = await intake(await deps(), fromIssue(issue(6)));
    if (first.kind !== "claimed") throw new Error("refused");
    expect(first.claimed.turn).not.toBeNull();
    const held = await intake(await deps(), fromIssue(issue(7)));
    if (held.kind !== "claimed") throw new Error("refused");
    expect(held.claimed.turn, "the row's cap, not an env var, holds it at queued").toBeNull();
    expect((await jobRow(held.claimed.job))?.stage).toBe("queued");
  });

  test("a repo's default harness and model beat the workspace default, a picked harness beats both, and the job records which won", async () => {
    const withDefault = RepoFullName.parse("acme/grok-first");
    await seedRepo(pg.db, withDefault);
    await setRepoPolicy(pg.db, { repo: withDefault, next: { ...DEFAULT_REPO_POLICY, defaultHarness: "grok", defaultModel: "grok-4.6" }, by: actorOf("owner1"), requestId: crypto.randomUUID() });
    const deps = { db: pg.db, tasks: async () => recordingTasks(), settings: { ...NO_CAP, defaultHarness: "codex", defaultModel: "gpt-6.2-sol" } } as const;
    const fromRepo = await intake(deps, fromIssue({ source: "github", repo: withDefault, number: 8 }));
    if (fromRepo.kind !== "claimed") throw new Error(`refused: ${fromRepo.reason}`);
    expect(await jobRow(fromRepo.claimed.job)).toMatchObject({ harness: "grok", model: "grok-4.6", harnessFrom: "repo" });
    const named = await intake(deps, fromIssue({ source: "github", repo: withDefault, number: 9 }, { harness: "claude" }));
    if (named.kind !== "claimed") throw new Error(`refused: ${named.reason}`);
    expect(await jobRow(named.claimed.job)).toMatchObject({ harness: "claude", model: null, harnessFrom: "picked" });
    const inherited = await intake(deps, fromIssue(issue(10)));
    if (inherited.kind !== "claimed") throw new Error(`refused: ${inherited.reason}`);
    expect(await jobRow(inherited.claimed.job), "a repo with no default inherits the workspace's").toMatchObject({ harness: "codex", model: "gpt-6.2-sol", harnessFrom: "workspace" });
  });
});
