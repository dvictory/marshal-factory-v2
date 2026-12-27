import { baseBuildAgainKey, ProvisionHash, SandboxGroupId } from "@factory/core";
import { claimBaseSnapshotBuild, createDatabase, type Database, markBaseSnapshotFailed, schema } from "@factory/db";
import { migrate } from "@factory/db/migrate";
import { describeDb, freshDatabase, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, beforeEach, expect, mock, test } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import { redirect } from "next/navigation";
import * as services from "../../../services";

let signedIn: { id: string } | null = null;
let database: Database | undefined;
const started: { task: string; args: unknown[]; key: string }[] = [];
let startFails = false;

mock.module("../../../principal", () => ({
  requireCan: async () => signedIn ?? redirect("/sign-in"),
}));
mock.module("../../../services", () => ({
  ...services,
  db: () => {
    if (!database) throw new Error("the action reached the database");
    return database;
  },
  tasks: async () => ({
    start: async (task: string, args: unknown[], key: string) => {
      if (startFails) throw new Error("the queue is down");
      started.push({ task, args, key });
      return { runId: `trn-${started.length}` };
    },
  }),
}));

const { buildBaseSnapshotAgain } = await import("./base-snapshot-actions");

const redirectOf = async (pending: Promise<unknown>): Promise<string> => {
  const error = (await pending.then(
    () => null,
    (thrown: unknown) => thrown,
  )) as { digest?: string } | null;
  expect(error?.digest).toStartWith("NEXT_REDIRECT");
  return error!.digest!.split(";")[2]!;
};

describeDb("the dashboard's buildBaseSnapshotAgain action", () => {
  let pg: TestDatabase;
  const group = SandboxGroupId.parse("sbg-dc2crkm7bikc73899050");

  beforeAll(async () => {
    pg = await freshDatabase({ setup: migrate });
    database = createDatabase(pg.url, 1);
  });
  beforeEach(async () => {
    await database!.db.delete(schema.baseSnapshots);
    started.length = 0;
    startFails = false;
    signedIn = { id: "owner" };
  });
  afterAll(async () => {
    await database?.end();
    await pg?.drop();
  });

  const failBuilds = async (count: number) => {
    const hash = ProvisionHash.parse(randomBytes(32).toString("hex"));
    let last;
    for (let i = 0; i < count; i++) {
      const claim = await claimBaseSnapshotBuild(database!.db, hash, group, randomUUID());
      if (claim.kind !== "claimed") throw new Error(`expected a claim, got ${claim.kind}`);
      await markBaseSnapshotFailed(database!.db, claim.lease, "install exited 1");
      last = claim.lease.id;
    }
    return last!;
  };

  test("after three failed builds in a row it starts one build, keyed by the newest failure", async () => {
    const newest = await failBuilds(3);
    expect(await redirectOf(buildBaseSnapshotAgain())).toBe("/health?base=started");
    expect(started).toEqual([{ task: "buildBaseSnapshot", args: [], key: baseBuildAgainKey(newest) }]);
  });

  test("while reconcile still retries it starts nothing", async () => {
    await failBuilds(2);
    expect(await redirectOf(buildBaseSnapshotAgain())).toBe("/health");
    expect(started).toEqual([]);
  });

  test("a start that the queue refuses is reported on the page", async () => {
    await failBuilds(3);
    startFails = true;
    expect(await redirectOf(buildBaseSnapshotAgain())).toBe("/health?base=not_started");
  });

  test("a visitor who is not the owner is sent to sign in", async () => {
    await failBuilds(3);
    signedIn = null;
    expect(await redirectOf(buildBaseSnapshotAgain())).toBe("/sign-in");
    expect(started).toEqual([]);
  });
});
