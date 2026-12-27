import { DEFAULT_SETTINGS, githubActor, JOB_LIMITS, type JobId, RepoFullName, SandboxId, SnapshotId, type TaskStarter } from "@factory/core";
import { claimJob, createDatabase, type Database, loadTurnProgress, readStream, recordTurnFact, schema, seedRepo, type TurnFact } from "@factory/db";
import { migrate } from "@factory/db/migrate";
import { prReader } from "@factory/github";
import { githubIssues } from "@factory/sources";
import { githubLink, ingest } from "@factory/sources/link";
import { describeDb, FakeGitHub, freshDatabase, NO_LIMIT, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { advanceJob } from "./advance-job";
import { noJobCrash } from "./crash";
import type { JobDeps } from "./deps";
import { sourceLinks } from "../sources/links";

const repo = RepoFullName.parse("acme/web");
const alice = { id: 101, login: "alice" };
const sandboxId = SandboxId.parse("sbx-relabel");

describeDb("retrying a failed job from its GitHub issue", () => {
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
  github.setRole(repo, alice.login, "write");
  const reader = () => prReader({ appId: github.appId, privateKey: github.privateKey }, github.fetch);
  const tasks: TaskStarter = { start: async (_task, _args, key) => ({ runId: `trn-${key}` }), status: async () => "running", cancel: async () => "canceled" };

  const deps = (): JobDeps => ({
    db: pg.db,
    runId: "trn-relabel",
    tasks,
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
  const run = (job: JobId) => advanceJob(deps(), { job });
  const jobRow = async (job: string) => (await pg.db.select().from(schema.jobs).where(eq(schema.jobs.id, job)))[0]!;

  const failedTurn: TurnFact[] = [
    { kind: "sandbox_reserved", name: "fx-relabel", recipeHash: null, baseBranch: "main" },
    { kind: "sandbox_attached", name: "fx-relabel", sandboxId, snapshotId: SnapshotId.parse("snp-relabel"), credential: "proxy" },
    { kind: "workspace_prepared", path: "/workspace/relabel", baseSha: "e".repeat(40), mode: "clone" },
    { kind: "turn_started", runId: "trn-turn", sandboxId, deadline: new Date(Date.now() + 3_600_000), credential: "proxy" },
    { kind: "turn_ended", outcome: "failed_agent", lastSeq: 0, costUsd: null },
  ];

  test("adding the label back starts attempt 2 on its own branch, asked for by the relabeler, with their comment as the note", async () => {
    const issue = github.seedIssue(repo, 520);
    const claimed = await claimJob(pg.db, { source: "github", externalId: `${repo}#520`, task: "Fix the login bug", repo, claimedBy: githubActor(alice.id, alice.login), harness: "claude", model: null }, NO_LIMIT);
    for (const fact of failedTurn) expect(await recordTurnFact(pg.db, await loadTurnProgress(pg.db, claimed.turn!), fact)).toBe("recorded");
    await run(claimed.job);
    const failed = await jobRow(claimed.job);
    expect(failed).toMatchObject({ stage: "failed", attempt: 1 });
    issue.labels = [];

    github.commentAs(520, alice, "Use the v2 endpoint.", new Date(failed.stageAt.getTime() + 1_000));
    github.labelIssue(repo, 520, alice, new Date(failed.stageAt.getTime() + 2_000));
    const relabel = githubIssues.parse({ kind: "label", added: true, label: "factory", repo, number: 520, title: issue.title, body: issue.body ?? "", isPr: false, sender: { ...alice, bot: false } });
    const links = { github: async () => githubLink(reader(), pg.db) };
    expect(await ingest({ db: pg.db, tasks: async () => tasks, settings: { ...DEFAULT_SETTINGS, maxRunning: NO_LIMIT }, links }, relabel)).toMatchObject({ kind: "intent", state: { ok: true } });

    await run(claimed.job);
    const row = await jobRow(claimed.job);
    expect(row).toMatchObject({ attempt: 2, retry: null });
    expect(row.stage).not.toBe("failed");
    const [opened, requested] = await readStream(pg.db, `attempt:${claimed.job}#2`);
    expect(opened?.payload).toMatchObject({ retry: { of: 1, by: githubActor(alice.id, alice.login), note: "Use the v2 endpoint." } });
    expect((requested?.payload as { prompt: string }).prompt).toContain(`branch factory/${row.key}-a2`);
  });
});
