import { BaseSnapshotBuildId, ProvisionHash, SandboxGroupId } from "@factory/core";
import { baseSnapshotStore, createDatabase, type Database, getBaseSnapshotBuild, schema } from "@factory/db";
import { eq, sql } from "drizzle-orm";
import { migrate } from "@factory/db/migrate";
import { describeDb, FAKE_DEFAULT_GROUP, FakeSandboxApi, freshDatabase, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { BASE_SCRIPT_PATH, baseProvision, buildBaseSnapshot, BUILDER_EGRESS, provision, ToolVersions } from "./base-snapshot";
import { BUILD_LEASE } from "./snapshot-build";
import { ExecFailed, SandboxClient } from "./client";

const VERSIONS = { node: "24.22.1", bun: "1.5.0", git: "2.39.5", claudeAgentAcp: "0.119.2", acpSdk: "2.15.0", codexAcp: "2.12.1", cursorAgent: "2026.11.22-e9042b2", grok: "1.0.92", chromeHeadlessShell: "159.0.8154.59", agentBrowser: "0.45.1", pstack: "0.9.188", docker: null, runnerUid: 1000 };
const SCRIPT = fileURLToPath(new URL("../provision/base.sh", import.meta.url));

test("base.sh parses, and its sha256 is the provision hash", () => {
  expect(spawnSync("bash", ["-n", SCRIPT]).status).toBe(0);
  const script = readFileSync(SCRIPT, "utf8");
  expect(baseProvision().hash).toBe(ProvisionHash.parse(createHash("sha256").update(script).digest("hex")));
  expect(provision(`${script}\n`).hash).not.toBe(baseProvision().hash);
});

test("ToolVersions refuses a verify line without codexAcp", () => {
  expect(ToolVersions.safeParse(VERSIONS).success).toBe(true);
  const { codexAcp: _, ...withoutCodex } = VERSIONS;
  expect(ToolVersions.safeParse(withoutCodex).success).toBe(false);
});

describeDb("buildBaseSnapshot", () => {
  let database: TestDatabase;
  let pg: Database;

  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 2);
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  const setup = () => {
    const api = new FakeSandboxApi();
    api.onExec = (command) => (command === `bash ${BASE_SCRIPT_PATH} verify` ? { stdout: `base: ok\n${JSON.stringify(VERSIONS)}\n` } : {});
    const deps = {
      sandboxes: new SandboxClient(api, { pollMs: 0 }),
      store: baseSnapshotStore(pg),
      groupId: SandboxGroupId.parse(FAKE_DEFAULT_GROUP),
      owner: `trn-${randomUUID()}`,
      provision: provision(`echo ${randomUUID()}\n`),
      log: () => {},
      lease: { ...BUILD_LEASE, pollMs: 10 },
    };
    return { api, deps };
  };
  const onlySandbox = (api: FakeSandboxApi) => {
    const [sandbox, ...rest] = api.sandboxes.values();
    expect(rest).toHaveLength(0);
    if (!sandbox) throw new Error("no sandbox was created");
    return sandbox;
  };

  test("a build goes building to ready, provisions under the builder egress, and terminates its builder", async () => {
    const { api, deps } = setup();
    const seenDuringInstall: unknown[] = [];
    const verify = api.onExec;
    api.onExec = async (command, sandbox) => {
      if (command.endsWith("install")) seenDuringInstall.push(await getBaseSnapshotBuild(pg.db, BaseSnapshotBuildId.parse(sandbox.name)));
      return verify(command, sandbox);
    };

    const result = await buildBaseSnapshot(deps);

    const sandbox = onlySandbox(api);
    expect(result).toMatchObject({ outcome: "built", sandboxId: sandbox.id, versions: VERSIONS });
    expect(seenDuringInstall).toMatchObject([{ status: "building", sandboxId: sandbox.id }]);
    expect(await getBaseSnapshotBuild(pg.db, result.snapshot.id)).toMatchObject({
      status: "ready",
      provisionHash: deps.provision.hash,
      sandboxId: sandbox.id,
      snapshotId: api.snapshotList[0]?.id,
    });
    expect(sandbox.name).toBe(result.snapshot.id);
    expect(sandbox.networkPolicy).toEqual({ type: "allow-list", rules: BUILDER_EGRESS.type === "allow-list" ? BUILDER_EGRESS.hosts.map((domain) => ({ domain })) : [] });
    expect(new TextDecoder().decode(sandbox.files.get(BASE_SCRIPT_PATH))).toBe(deps.provision.script);
    expect(sandbox.commands).toEqual([`mkdir -p /opt/factory`, `bash ${BASE_SCRIPT_PATH} install`, `bash ${BASE_SCRIPT_PATH} verify`]);
    expect(api.snapshotList[0]).toMatchObject({ sourceSandboxId: sandbox.id, ttlSeconds: 0 });
    expect(sandbox.status).toBe("terminated");
  });

  test("a failing install marks the build failed with the error, captures nothing, and still terminates the builder", async () => {
    const { api, deps } = setup();
    api.onExec = (command) => (command.endsWith("install") ? { exitCode: 1, stderr: "npm ERR! 404 No match found for version 9.9.9\n" } : {});

    const failure = await buildBaseSnapshot(deps).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ExecFailed);
    const sandbox = onlySandbox(api);
    expect(await getBaseSnapshotBuild(pg.db, BaseSnapshotBuildId.parse(sandbox.name))).toMatchObject({ status: "failed", sandboxId: sandbox.id, error: expect.stringContaining("npm ERR! 404") });
    expect(api.snapshotList).toHaveLength(0);
    expect(sandbox.status).toBe("terminated");
    expect(await deps.store.findReady(deps.provision.hash, deps.groupId)).toBeNull();
  });

  test("a crash right after create leaves a building row that holds the sandbox id", async () => {
    const { api, deps } = setup();
    api.stall("get");

    // The stalled get times out a minute later, long after this test; its rejection must not land on whatever test runs then.
    void buildBaseSnapshot(deps).catch(() => {});
    for (let i = 0; i < 200 && !api.calls.includes("get"); i++) await Bun.sleep(5);

    const sandbox = onlySandbox(api);
    expect(await getBaseSnapshotBuild(pg.db, BaseSnapshotBuildId.parse(sandbox.name))).toMatchObject({ status: "building", provisionHash: deps.provision.hash, sandboxId: sandbox.id, sandboxGroupId: sandbox.sandboxGroupId });
    expect(sandbox.status).toBe("running");
  });

  const leftBuilding = async (deps: ReturnType<typeof setup>["deps"], owner: string, heartbeatAgeMs: number) => {
    const id = BaseSnapshotBuildId.parse(`base_${randomUUID()}`);
    await pg.db.insert(schema.baseSnapshots).values({
      id,
      provisionHash: deps.provision.hash,
      sandboxGroupId: deps.groupId,
      leaseOwner: owner,
      heartbeatAt: sql`now() - make_interval(secs => ${heartbeatAgeMs / 1_000})`,
    });
    const orphan = await deps.sandboxes.create({ name: id, groupId: deps.groupId, source: { kind: "base-image" }, networkPolicy: BUILDER_EGRESS });
    return { id, orphan };
  };

  test("a build abandons a building row whose heartbeat went stale, terminates its builder, and builds", async () => {
    const { api, deps } = setup();
    const logged: string[] = [];
    const dead = await leftBuilding(deps, "trn-dead", BUILD_LEASE.staleMs + 1_000);

    const result = await buildBaseSnapshot({ ...deps, log: (msg) => logged.push(msg) });

    expect(result.outcome).toBe("built");
    expect(await getBaseSnapshotBuild(pg.db, dead.id)).toMatchObject({ status: "failed", error: expect.stringContaining("abandoned stale") });
    expect(api.sandboxes.get(dead.orphan.id)?.status).toBe("terminated");
    expect(logged.indexOf("abandoned stale")).toBeGreaterThanOrEqual(0);
    expect(logged.indexOf("abandoned stale")).toBeLessThan(logged.indexOf("snapshot build started"));
    expect((await deps.store.findReady(deps.provision.hash, deps.groupId))?.id).toBe(result.snapshot.id);
  });

  test("a retry of the same run adopts the row its dead attempt left at once, terminates the old builder, and builds", async () => {
    const { api, deps } = setup();
    const dead = await leftBuilding(deps, deps.owner, 1_000);

    const result = await buildBaseSnapshot(deps);

    expect(result).toMatchObject({ outcome: "built", snapshot: { id: dead.id } });
    expect(api.sandboxes.get(dead.orphan.id)?.status).toBe("terminated");
    expect(api.calls.filter((call) => call === "create")).toHaveLength(2);
  });

  test("a build waits on a fresh lease another run holds and returns its snapshot once ready", async () => {
    const { api, deps } = setup();
    const held = await leftBuilding(deps, "trn-other", 0);
    const waiting = buildBaseSnapshot(deps);
    await Bun.sleep(50);
    expect(await getBaseSnapshotBuild(pg.db, held.id), "a fresh lease is not abandoned").toMatchObject({ status: "building" });

    const captured = await deps.sandboxes.snapshot(held.orphan.id, { name: "factory-base-other", ttlSeconds: 0 });
    const ready = await deps.store.markReady({ id: held.id, owner: "trn-other" }, captured.id);

    expect(await waiting).toEqual({ outcome: "existing", snapshot: ready });
    expect(api.calls.filter((call) => call === "create")).toHaveLength(1);
  });

  test("a run that missed a build finishing between its ready lookup and its claim returns that snapshot instead of building again", async () => {
    const { api, deps } = setup();
    const first = await buildBaseSnapshot(deps);
    const creates = api.calls.filter((call) => call === "create").length;
    let lookups = 0;
    const store = { ...deps.store, findReady: (...args: Parameters<typeof deps.store.findReady>) => (lookups++ === 0 ? Promise.resolve(null) : deps.store.findReady(...args)) };

    const second = await buildBaseSnapshot({ ...deps, store, owner: "trn-late" });

    expect(second).toEqual({ outcome: "existing", snapshot: first.snapshot });
    expect(api.calls.filter((call) => call === "create")).toHaveLength(creates);
  });

  test("a lost lease aborts the build before the snapshot", async () => {
    const { api, deps } = setup();
    const logged: string[] = [];
    const verify = api.onExec;
    api.onExec = async (command, sandbox) => {
      if (command.endsWith("install")) {
        await Bun.sleep(30);
        await pg.db
          .update(schema.baseSnapshots)
          .set({ status: "failed", error: "abandoned stale: test", finishedAt: sql`now()` })
          .where(eq(schema.baseSnapshots.id, BaseSnapshotBuildId.parse(sandbox.name)));
        await Bun.sleep(30);
      }
      return verify(command, sandbox);
    };

    const failure = await buildBaseSnapshot({ ...deps, lease: { ...deps.lease, heartbeatMs: 10 }, log: (msg) => logged.push(msg) }).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain("lost its lease");
    expect(api.snapshotList).toHaveLength(0);
    expect(onlySandbox(api).status).toBe("terminated");
    expect(onlySandbox(api).commands).not.toContain(`bash ${BASE_SCRIPT_PATH} verify`);
    expect(logged.some((msg) => /^base_snapshot\.heartbeat hash=[0-9a-f]{64} at=\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(msg))).toBe(true);
  });

  test("three concurrent runs for one provision hash and group build once; the others wait and reuse it", async () => {
    const { api, deps } = setup();

    const results = await Promise.all(["trn-a", "trn-b", "trn-c"].map((owner) => buildBaseSnapshot({ ...deps, owner })));

    expect(results.map((result) => result.outcome).sort()).toEqual(["built", "existing", "existing"]);
    expect(results[1]?.snapshot).toEqual(results[0]?.snapshot);
    expect(results[2]?.snapshot).toEqual(results[0]?.snapshot);
    expect(api.calls.filter((call) => call === "create")).toHaveLength(1);
  });

  test("a ready snapshot for the same provision hash is returned without creating a sandbox", async () => {
    const { api, deps } = setup();
    const first = await buildBaseSnapshot(deps);
    const createsAfterFirst = api.calls.filter((call) => call === "create").length;

    const second = await buildBaseSnapshot(deps);

    expect(second).toEqual({ outcome: "existing", snapshot: first.snapshot });
    expect(api.calls.filter((call) => call === "create")).toHaveLength(createsAfterFirst);

    const changed = await buildBaseSnapshot({ ...deps, provision: provision(`${deps.provision.script}echo changed\n`) });
    expect(changed.outcome).toBe("built");
    expect(changed.snapshot.snapshotId).not.toBe(first.snapshot.snapshotId);
  });

  test("a ready snapshot in another sandbox group is not reused; a new one is built in the target group", async () => {
    const { api, deps } = setup();
    const first = await buildBaseSnapshot(deps);
    const target = SandboxGroupId.parse(api.addGroup());

    const second = await buildBaseSnapshot({ ...deps, groupId: target });

    expect(first.snapshot.sandboxGroupId).toBe(deps.groupId);
    expect(second.outcome).toBe("built");
    expect(second.snapshot).toMatchObject({ provisionHash: deps.provision.hash, sandboxGroupId: target });
    expect(api.snapshotList.find((snapshot) => snapshot.id === second.snapshot.snapshotId)?.sandboxGroupId).toBe(target);
    expect(await buildBaseSnapshot({ ...deps, groupId: target })).toEqual({ outcome: "existing", snapshot: second.snapshot });
    expect(await buildBaseSnapshot(deps)).toEqual({ outcome: "existing", snapshot: first.snapshot });
  });

  test("a ready row whose snapshot the sandbox host no longer has is retired as gone and replaced in the same call", async () => {
    const { api, deps } = setup();
    const first = await buildBaseSnapshot(deps);
    api.deleteSnapshot(first.snapshot.snapshotId);

    const second = await buildBaseSnapshot(deps);

    expect(second.outcome).toBe("built");
    expect(second.snapshot.snapshotId).not.toBe(first.snapshot.snapshotId);
    expect(await getBaseSnapshotBuild(pg.db, first.snapshot.id)).toMatchObject({ status: "gone", snapshotId: first.snapshot.snapshotId, retiredAt: expect.any(Date) });
    expect((await deps.store.findReady(deps.provision.hash, deps.groupId))?.id).toBe(second.snapshot.id);
  });

  test("a ready row whose snapshot the sandbox host reports failed is retired as gone and replaced", async () => {
    const { api, deps } = setup();
    const first = await buildBaseSnapshot(deps);
    const captured = api.snapshotList.find((snapshot) => snapshot.id === first.snapshot.snapshotId);
    if (!captured) throw new Error("the first build captured nothing");
    captured.status = "failed";

    const second = await buildBaseSnapshot(deps);

    expect(second.outcome).toBe("built");
    expect(await getBaseSnapshotBuild(pg.db, first.snapshot.id)).toMatchObject({ status: "gone" });
  });

  test("an API error while checking the ready snapshot leaves its row ready and fails the call without building", async () => {
    const { api, deps } = setup();
    const first = await buildBaseSnapshot(deps);
    const creates = api.calls.filter((call) => call === "create").length;
    api.failNext("snapshots.get", Object.assign(new Error("bad gateway"), { statusCode: 502 }));

    await expect(buildBaseSnapshot(deps)).rejects.toThrow("bad gateway");

    expect(await getBaseSnapshotBuild(pg.db, first.snapshot.id)).toMatchObject({ status: "ready", snapshotId: first.snapshot.snapshotId });
    expect(api.calls.filter((call) => call === "create")).toHaveLength(creates);
    expect(await buildBaseSnapshot(deps)).toEqual({ outcome: "existing", snapshot: first.snapshot });
  });
});
