import { actorOf, DEFAULT_SETTINGS, jobPath, MESSAGE_TEXT_MAX, principalOf, RepoFullName, type RunStatus, type TaskStarter } from "@factory/core";
import { changeSettings, claimJob, createDatabase, deleteConnection, readStream, type Database, saveConnection, schema, sealingKeysFrom, seedRepo } from "@factory/db";
import { migrate } from "@factory/db/migrate";
import { describeDb, freshDatabase, NO_LIMIT, started, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, beforeEach, expect, mock, test } from "bun:test";
import { eq } from "drizzle-orm";
import { randomBytes, randomUUID } from "node:crypto";
import { composeReview, type Draft } from "../components/job/review/message";
import * as services from "../services";

const keys = sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: randomBytes(32).toString("base64") });
let database: Database | undefined;
let serverKey: string | null = "sk-ant-server";

const idle: TaskStarter = { start: async () => ({ runId: "trn-1" }), status: async (): Promise<RunStatus> => "running", cancel: async () => "canceled" as const };

mock.module("../principal", () => ({ requirePrincipal: async () => principalOf({ id: "owner1", githubLogin: "octocat" }, "owner") }));
mock.module("../services", () => ({
  ...services,
  db: () => {
    if (!database) throw new Error("the action reached the database");
    return database;
  },
  tasks: async () => idle,
  serverKey: () => serverKey,
}));

const demo = RepoFullName.parse("ski043/marshal-factory-demo");

const { controlJob, createJob } = await import("./actions");
const { connectedHarnesses } = await import("./start-job");

const jobForm = (harness: string, model = "", repo: string = demo) => {
  const form = new FormData();
  form.set("submissionId", randomUUID());
  form.set("repo", repo);
  form.set("task", "Create hello.txt");
  form.set("harness", harness);
  form.set("model", model);
  return form;
};

const outcomeOf = async (pending: Promise<unknown>) => {
  try {
    return { state: await pending };
  } catch (thrown) {
    const digest = (thrown as { digest?: string }).digest ?? "";
    if (!digest.startsWith("NEXT_REDIRECT")) throw thrown;
    return { redirect: digest.split(";")[2] };
  }
};

describeDb("the New job form's createJob action", () => {
  let pg: TestDatabase;

  beforeAll(async () => {
    pg = await freshDatabase({ setup: migrate });
    database = createDatabase(pg.url, 2);
    await seedRepo(database.db, demo);
  });
  beforeEach(async () => {
    await database!.db.delete(schema.connections);
    await database!.db.delete(schema.jobs);
  });
  afterAll(async () => {
    await database?.end();
    await pg?.drop();
  });

  const jobs = async () => database!.db.select({ harness: schema.jobs.harness, model: schema.jobs.model }).from(schema.jobs);

  test("createJob refuses a repository that is not registered, one that is disabled, and a form without one", async () => {
    const disabled = RepoFullName.parse("acme/archived");
    await database!.db.insert(schema.repos).values({ fullName: disabled, enabled: false });
    expect(await outcomeOf(createJob({ error: null }, jobForm("claude", "", "acme/unknown")))).toEqual({ state: { error: "acme/unknown is not a registered, enabled repository. Pick one from the list." } });
    expect(await outcomeOf(createJob({ error: null }, jobForm("claude", "", disabled)))).toEqual({ state: { error: "acme/archived is not a registered, enabled repository. Pick one from the list." } });
    const noRepo = jobForm("claude");
    noRepo.delete("repo");
    expect(await outcomeOf(createJob({ error: null }, noRepo))).toEqual({ state: { error: "Pick a repository." } });
    expect(await jobs(), "nothing was claimed").toEqual([]);

    expect(await outcomeOf(createJob({ error: null }, jobForm("claude")))).toMatchObject({ redirect: expect.stringMatching(/^\/jobs\//) });
    expect(await database!.db.select({ repo: schema.jobs.repo }).from(schema.jobs)).toEqual([{ repo: demo }]);
  });

  test("createJob says so when the form's job was pruned, instead of blaming the repository", async () => {
    const form = jobForm("claude");
    const first = await outcomeOf(createJob({ error: null }, form));
    const [row] = await database!.db.select().from(schema.jobs);
    expect(first.redirect).toBe(jobPath(row!.id));
    await database!.db.insert(schema.prunedJobs).values({ id: row!.id, source: row!.source, repo: demo, title: row!.title, harness: row!.harness, stage: "failed", attempts: 1, claimedAt: row!.claimedAt, finishedAt: new Date(), archivedAt: new Date(), awake: [] });
    await database!.db.delete(schema.jobs).where(eq(schema.jobs.id, row!.id));
    expect(await outcomeOf(createJob({ error: null }, form))).toEqual({ state: { error: "This form already started a job, and that job's history has since been deleted. Reload the page to file a new job." } });
  });

  test("createJob refuses a model the harness does not list, and a harness with no connection", async () => {
    await saveConnection(database!.db, keys, "codex", { method: "api_key", apiKey: "sk-test-p4-5-000000000000" }, actorOf("owner1"));
    expect(await outcomeOf(createJob({ error: null }, jobForm("codex", "grok-4.6")))).toEqual({ state: { error: "That harness does not offer this model. Pick one from the list." } });
    expect(await outcomeOf(createJob({ error: null }, jobForm("grok")))).toEqual({ state: { error: "Grok Build is not connected. Connect it under Settings, Harnesses first." } });
    expect(await outcomeOf(createJob({ error: null }, jobForm("gemini")))).toEqual({ state: { error: "Pick a harness." } });
    expect(await jobs(), "nothing was claimed").toEqual([]);

    expect(await outcomeOf(createJob({ error: null }, jobForm("codex", "gpt-6.2-sol")))).toMatchObject({ redirect: expect.stringMatching(/^\/jobs\//) });
    expect(await outcomeOf(createJob({ error: null }, jobForm("claude")))).toMatchObject({ redirect: expect.stringMatching(/^\/jobs\//) });
    expect((await jobs()).sort((a, b) => a.harness.localeCompare(b.harness))).toEqual([
      { harness: "claude", model: null },
      { harness: "codex", model: "gpt-6.2-sol" },
    ]);
  });

  test("without a server key, createJob takes a Claude job only once Claude is connected", async () => {
    await deleteConnection(database!.db, "claude");
    serverKey = null;
    try {
      expect(await outcomeOf(createJob({ error: null }, jobForm("claude")))).toEqual({ state: { error: "Claude Code is not connected. Connect it under Settings, Harnesses first." } });
      expect(await connectedHarnesses(database!.db)).not.toContain("claude");
      expect(await jobs(), "nothing was claimed").toEqual([]);
      await saveConnection(database!.db, keys, "claude", { method: "api_key", apiKey: "sk-ant-api03-test-000000000000" }, actorOf("owner1"));
      expect(await connectedHarnesses(database!.db)).toContain("claude");
      expect(await outcomeOf(createJob({ error: null }, jobForm("claude")))).toMatchObject({ redirect: expect.stringMatching(/^\/jobs\//) });
    } finally {
      serverKey = "sk-ant-server";
      await deleteConnection(database!.db, "claude");
    }
  });

  test("a form that names no harness files the job on the workspace default harness and model", async () => {
    await changeSettings(database!.db, { next: { ...DEFAULT_SETTINGS, defaultHarness: "codex", defaultModel: "gpt-6.2-sol" }, by: actorOf("owner1"), requestId: randomUUID() });
    const form = jobForm("");
    form.delete("harness");
    expect(await outcomeOf(createJob({ error: null }, form))).toMatchObject({ redirect: expect.stringMatching(/^\/jobs\//) });
    expect(await jobs()).toEqual([{ harness: "codex", model: "gpt-6.2-sol" }]);
  });
});

describeDb("the job page's controlJob action", () => {
  let pg: TestDatabase;

  beforeAll(async () => {
    pg = await freshDatabase({ setup: migrate });
    database = createDatabase(pg.url, 2);
    await seedRepo(database.db, demo);
  });
  afterAll(async () => {
    await database?.end();
    await pg?.drop();
  });

  test("a review near the limit counted with LF is accepted when the form posts it with CRLF, and recorded with LF", async () => {
    const claimed = started(await claimJob(database!.db, { source: "dashboard", externalId: randomUUID(), task: "Create hello.txt", repo: demo, claimedBy: "owner" }, NO_LIMIT));
    const drafts: Draft[] = Array.from({ length: 100 }, (_, i) => ({ id: `d${i}`, anchor: { path: "src/app.ts", side: "new", line: i + 1 }, code: `line ${i + 1}`, body: "Rename this.\nThen test it." }));
    const { text, left } = composeReview("Tighten the retry.\nKeep the API.", drafts);
    expect(left, "the message is cut to fit, so it sits near the limit").toBeGreaterThan(0);
    const posted = text.replace(/\n/g, "\r\n");
    expect(posted.length, "CRLF alone would push it over").toBeGreaterThan(MESSAGE_TEXT_MAX);

    const form = new FormData();
    form.set("job", claimed.job);
    form.set("action", "message");
    form.set("requestId", randomUUID());
    form.set("text", posted);
    expect(await controlJob({ kind: "idle" }, form)).toMatchObject({ kind: "recorded" });

    const steers = (await readStream(database!.db, `job:${claimed.job}`)).filter((e) => e.type === "control.requested");
    expect(steers.map((e) => (e.payload as { text: string }).text)).toEqual([text]);
  });
});
