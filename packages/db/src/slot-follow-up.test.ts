import { controlIdOf, type ControlId, RepoFullName, SandboxId, SnapshotId, type TurnId } from "@factory/core";
import { describeDb, freshDatabase, NO_LIMIT, started, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { claimJob } from "./jobs";
import { loadJobProgress } from "./job-progress";
import { migrate } from "./migrate";
import { createDatabase, type Database } from "./pool";
import { seedRepo } from "./repos";
import { jobsWaitingForSlot, requestTurn, slotOf } from "./requests";
import { jobWakes } from "./schema";
import { loadTurnProgress, recordTurnFact, type TurnFact } from "./turns";

const repo = RepoFullName.parse("acme/web");
const sandboxId = SandboxId.parse("sbx-slots1");
const started_: TurnFact[] = [
  { kind: "sandbox_reserved", name: "fx-slots", recipeHash: null, baseBranch: "main" },
  { kind: "sandbox_attached", name: "fx-slots", sandboxId, snapshotId: SnapshotId.parse("snp-slots1"), credential: "proxy" },
  { kind: "workspace_prepared", path: "/workspace/slots", baseSha: "c".repeat(40), mode: "clone" },
  { kind: "turn_started", runId: "trn-1", sandboxId, deadline: new Date(Date.now() + 3_600_000), credential: "proxy" },
];

describeDb("follow-up turns and the slot queue", () => {
  let database: TestDatabase;
  let pg: Database;
  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 4);
    await seedRepo(pg.db, repo);
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  const claim = (max: number) => claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Slots", repo, claimedBy: "owner" }, max);
  const record = async (turn: TurnId, facts: TurnFact[]) => {
    for (const fact of facts) expect(await recordTurnFact(pg.db, await loadTurnProgress(pg.db, turn), fact)).toBe("recorded");
  };
  const steer = (control: ControlId) => ({ kind: "steer" as const, cause: { kind: "steer" as const, control }, prompt: "Use two spaces.", model: null, resume: "previous" as const });
  const slotWantedAt = async (job: string) => (await pg.db.select({ at: jobWakes.slotWantedAt }).from(jobWakes).where(eq(jobWakes.job, job)))[0]?.at ?? null;

  test("a follow-up turn refused for lack of a slot queues ahead of a new job, and leaves the queue once its turn is requested", async () => {
    const followUp = started(await claim(NO_LIMIT));
    await record(followUp.turn, [...started_, { kind: "turn_ended", outcome: "interrupted", lastSeq: 0, costUsd: null }]);
    const holder = started(await claim(NO_LIMIT));
    await record(holder.turn, started_);
    const fresh = await claim(1);
    expect(fresh.turn, "the new job waits for the holder's slot").toBeNull();

    const control = controlIdOf("steer", new Date(), `steer-${randomUUID()}`);
    const refused = await pg.db.transaction(async (tx) => requestTurn(tx, await loadJobProgress(pg.db, followUp.job, 1), steer(control), 1));
    expect(refused).toEqual({ kind: "no_slot" });
    expect(await slotWantedAt(followUp.job)).not.toBeNull();

    await record(holder.turn, [{ kind: "turn_ended", outcome: "done", lastSeq: 0, costUsd: null }]);
    expect(await jobsWaitingForSlot(pg.db, 1), "the freed slot goes to the job that already ran").toEqual([followUp.job]);
    expect(await slotOf(pg.db, fresh.job, 1)).toBe("full");
    expect(await slotOf(pg.db, followUp.job, 1)).toBe("free");

    const requested = await pg.db.transaction(async (tx) => requestTurn(tx, await loadJobProgress(pg.db, followUp.job, 1), steer(control), 1));
    expect(requested).toMatchObject({ kind: "requested", n: 2 });
    expect(await slotWantedAt(followUp.job)).toBeNull();
  }, 60_000);
});
