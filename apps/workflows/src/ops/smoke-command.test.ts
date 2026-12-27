import { CommandId, RepoFullName, SandboxId, SnapshotId, type TaskStarter } from "@factory/core";
import { appendCommandOutput, claimJob, createDatabase, type Database, loadTurnProgress, recordTurnFact, schema, seedRepo, type TurnFact } from "@factory/db";
import { migrate } from "@factory/db/migrate";
import { describeDb, freshDatabase, NO_LIMIT, started, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { SmokeCommandInput, smokeCommand } from "./smoke-command";
import { SmokeTakeoverInput, smokeTakeover } from "./smoke-takeover";

const sandboxId = SandboxId.parse("sbx-smoke1");
const attached: TurnFact[] = [
  { kind: "sandbox_reserved", name: "fx-smoke", recipeHash: null, baseBranch: "main" },
  { kind: "sandbox_attached", name: "fx-smoke", sandboxId, snapshotId: SnapshotId.parse("snp-smoke1"), credential: "proxy" },
  { kind: "workspace_prepared", path: "/workspace/smoke", baseSha: "e".repeat(40), mode: "clone" },
  { kind: "turn_started", runId: "trn-turn", sandboxId, deadline: new Date(Date.now() + 3_600_000), credential: "proxy" },
  { kind: "turn_ended", outcome: "done", lastSeq: 0, costUsd: null },
];

describeDb("smokeCommand on Postgres", () => {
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

  test("runs a command as the bound owner, starts its run with the crash point before the reactor's kick, and shows its state and output", async () => {
    const c = started(await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Run a command", repo: RepoFullName.parse("acme/web"), claimedBy: "ops" }, NO_LIMIT));
    for (const fact of attached) expect(await recordTurnFact(pg.db, await loadTurnProgress(pg.db, c.turn), fact)).toBe("recorded");
    const quiet: TaskStarter = { start: async () => ({ runId: "trn-x" }), status: async () => "succeeded", cancel: async () => "canceled" };
    expect(await smokeTakeover(pg.db, quiet, SmokeTakeoverInput.parse({ job: c.job, action: "take_over" }))).toMatchObject({ ok: true });

    const starts: { task: string; args: unknown[]; key: string }[] = [];
    const tasks: TaskStarter = { ...quiet, start: async (task, args, key) => (starts.push({ task, args, key }), { runId: `trn-${starts.length}` }) };
    expect(() => SmokeCommandInput.parse({ job: c.job, action: "run", text: "ls", crashAt: "after-upload" }), "a crash point the task does not know").toThrow();
    const ran = await smokeCommand(pg.db, tasks, SmokeCommandInput.parse({ job: c.job, action: "run", text: "ls -la", crashAt: "after-output-commit@seq3" }));
    expect(ran).toMatchObject({ ok: true, kicked: true, command: { state: "requested", text: "ls -la", runId: null, ended: null, output: [] } });
    expect(starts.map((s) => [s.task, s.key])).toEqual([
      ["runCommand", `runCommand:${ran.id}:1`],
      ["advanceJob", expect.stringMatching(/^advanceJob:/)],
    ]);
    expect(starts[0]?.args).toEqual([{ job: c.job, attempt: 1, id: ran.id }, { crashAt: "after-output-commit@seq3" }]);

    await appendCommandOutput(pg.db, { job: c.job, attempt: c.attempt, id: CommandId.parse(ran.id) }, 0, [{ stream: "out", text: "total 0\n" }]);
    expect(await smokeCommand(pg.db, tasks, SmokeCommandInput.parse({ job: c.job, action: "show", id: ran.id }))).toMatchObject({
      command: { state: "requested", output: [{ stream: "out", text: "total 0\n" }] },
    });
  });
});
