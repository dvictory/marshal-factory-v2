import { SandboxGroupId, SnapshotId } from "@factory/core";
import { FAKE_DEFAULT_GROUP, FakeSandboxApi } from "@factory/testing";
import { expect, test } from "bun:test";
import { CallTimedOut, ExecFailed, factoryGroupIn, SandboxClient } from "./client";

const setup = () => {
  const api = new FakeSandboxApi();
  return { api, client: new SandboxClient(api, { pollMs: 0 }) };
};
const groupId = SandboxGroupId.parse(FAKE_DEFAULT_GROUP);
const rateLimited = () => Object.assign(new Error("slow down"), { statusCode: 429 });

test("create sends the allow-list as rules and the source snapshot, and parses the sandbox", async () => {
  const { api, client } = setup();
  const source = await client.create({ groupId, name: "src", source: { kind: "base-image" }, networkPolicy: { type: "allow-all" } });
  const snapshot = await client.snapshot(source.id, { name: "snap", ttlSeconds: 0 });

  const restored = await client.create({
    groupId,
    name: "restored",
    source: { kind: "snapshot", snapshotId: snapshot.id },
    networkPolicy: { type: "allow-list", hosts: ["api.anthropic.com"] },
    env: { IS_SANDBOX: "1" },
  });

  expect(restored).toMatchObject({ name: "restored", groupId: source.groupId, networkPolicy: { type: "allow-list", hosts: ["api.anthropic.com"] } });
  const stored = api.sandboxes.get(restored.id);
  expect(stored?.snapshotId).toBe(snapshot.id);
  expect(stored?.networkPolicy).toEqual({ type: "allow-list", rules: [{ domain: "api.anthropic.com" }] });
  expect(stored?.env).toEqual({ IS_SANDBOX: "1" });
  expect(api.sandboxes.get(source.id)?.snapshotId).toBeNull();
});

test("create leaves out an empty env", async () => {
  const { api, client } = setup();
  const sent: object[] = [];
  const create = api.create.bind(api);
  api.create = (input) => (sent.push(input), create(input));
  await client.create({ groupId, name: "no-env", source: { kind: "base-image" }, networkPolicy: { type: "allow-all" }, env: {} });
  await client.create({ groupId, name: "env", source: { kind: "base-image" }, networkPolicy: { type: "allow-all" }, env: { IS_SANDBOX: "1" } });
  expect(sent.map((input) => "env" in input)).toEqual([false, true]);
});

test("a sandbox lands in the group create names, and a snapshot restores only inside its own group", async () => {
  const { api, client } = setup();
  const other = SandboxGroupId.parse(api.addGroup());
  const source = await client.create({ groupId: other, name: "src", source: { kind: "base-image" }, networkPolicy: { type: "allow-all" } });
  const snapshot = await client.snapshot(source.id, { name: "snap", ttlSeconds: 0 });

  expect(source.groupId).toBe(other);
  expect(snapshot.groupId).toBe(other);
  await expect(client.create({ groupId, name: "x", source: { kind: "snapshot", snapshotId: snapshot.id }, networkPolicy: { type: "deny-all" } })).rejects.toMatchObject({ statusCode: 404 });
});

test("defaultGroupId is the default group, and none being default is an error", async () => {
  const { api, client } = setup();
  api.addGroup();
  expect(await client.defaultGroupId()).toBe(groupId);

  for (const group of api.groups) group.isDefault = false;
  await expect(client.defaultGroupId()).rejects.toThrow("none of the 2 sandbox groups is the default");
});

test("a missing concurrencyLimit reads as none, a malformed one as unreadable, and the default group still resolves", async () => {
  const { api, client } = setup();
  const odd = [{ concurrencyLimit: 0 }, { concurrencyLimit: "many" }, { concurrencyLimit: 2.5 }, { concurrencyLimit: -3 }, { concurrencyLimit: null }, {}];
  const list = api.listGroups.bind(api);
  api.listGroups = async () => [
    ...(await list()),
    ...odd.map((extra, i) => ({ sandboxGroup: { id: `sbg-odd${i}`, isDefault: false, ...extra }, cursor: `sbg-odd${i}` })),
  ] as Awaited<ReturnType<typeof list>>;

  expect(await client.defaultGroupId()).toBe(groupId);
  expect((await client.groups()).map((group) => group.concurrencyLimit)).toEqual([10, "unreadable", "unreadable", "unreadable", "unreadable", "none", "none"]);
});

test("factoryGroupIn picks the configured group, or the default group, and null when neither is there", () => {
  const other = SandboxGroupId.parse("sbg-other");
  const groups = [
    { id: groupId, isDefault: true, concurrencyLimit: 10 },
    { id: other, isDefault: false, concurrencyLimit: 4 },
  ];
  expect(factoryGroupIn(groups, "default")?.id).toBe(groupId);
  expect(factoryGroupIn(groups, other)?.id).toBe(other);
  expect(factoryGroupIn(groups, SandboxGroupId.parse("sbg-gone"))).toBeNull();
  expect(factoryGroupIn([{ ...groups[1]! }], "default")).toBeNull();
});

test("getSnapshot is null only for a 404; other errors surface", async () => {
  const { api, client } = setup();
  const { id } = await client.create({ groupId, name: "x", source: { kind: "base-image" }, networkPolicy: { type: "allow-all" } });
  const snapshot = await client.snapshot(id, { name: "snap", ttlSeconds: 0 });
  expect(await client.getSnapshot(groupId, snapshot.id)).toMatchObject({ id: snapshot.id, groupId, status: "available" });

  api.failNext("snapshots.get", Object.assign(new Error("invalid snapshot ID"), { statusCode: 400 }));
  await expect(client.getSnapshot(groupId, snapshot.id)).rejects.toThrow("invalid snapshot ID");

  api.deleteSnapshot(snapshot.id);
  expect(await client.getSnapshot(groupId, snapshot.id)).toBeNull();
});

test("a response that breaks the contract is refused at the boundary", async () => {
  const { api, client } = setup();
  api.create = async () => ({ id: "not-a-sandbox", sandboxGroupId: "sbg-x", status: "running", networkPolicy: { type: "allow-all" } }) as never;
  await expect(client.create({ groupId, name: "x", source: { kind: "base-image" }, networkPolicy: { type: "allow-all" } })).rejects.toThrow("expected sbx-");
});

test("exec buffers both streams with the exit code, and execOrThrow throws ExecFailed with the output", async () => {
  const { api, client } = setup();
  const { id } = await client.create({ groupId, name: "x", source: { kind: "base-image" }, networkPolicy: { type: "deny-all" } });
  api.onExec = (command) => (command === "false" ? { exitCode: 3, stderr: "boom\n" } : { stdout: "out\n", stderr: "warn\n" });

  expect(await client.exec(id, "true")).toEqual({ exitCode: 0, stdout: "out\n", stderr: "warn\n" });
  expect(await client.execOrThrow(id, "true")).toBe("out\n");
  const failure = await client.execOrThrow(id, "false").catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(ExecFailed);
  expect((failure as ExecFailed).result.exitCode).toBe(3);
  expect((failure as ExecFailed).message).toContain("boom");
  api.onExec = () => ({ exitCode: 1 });
  const secret = await client.execOrThrow(id, "token=ghs_secret; false").catch((error: unknown) => error);
  expect((secret as Error).message, "the command text stays out of the error").not.toContain("ghs_secret");
});

test("a call that never answers fails as a timeout instead of hanging its caller", async () => {
  const api = new FakeSandboxApi();
  const client = new SandboxClient(api, { pollMs: 0, callTimeoutMs: 50, transferTimeoutMs: 50 });
  const { id } = await client.create({ groupId, name: "x", source: { kind: "base-image" }, networkPolicy: { type: "allow-all" } });
  api.get = () => new Promise(() => {});
  api.download = () => new Promise(() => {});
  await expect(client.get(id)).rejects.toBeInstanceOf(CallTimedOut);
  await expect(client.readFile(id, "/x")).rejects.toBeInstanceOf(CallTimedOut);
});

test("execStream hands over chunks in order and resolves with the exit code", async () => {
  const { api, client } = setup();
  const { id } = await client.create({ groupId, name: "x", source: { kind: "base-image" }, networkPolicy: { type: "deny-all" } });
  api.onExec = () => ({ stdout: "a", stderr: "b", exitCode: 7 });
  const seen: string[] = [];
  expect(await client.execStream(id, "x", { onData: (stream, data) => seen.push(`${stream}:${data}`) })).toBe(7);
  expect(seen).toEqual(["stdout:a", "stderr:b"]);
});

test("rate limits are retried and other client errors are not", async () => {
  const { api, client } = setup();
  const { id } = await client.create({ groupId, name: "x", source: { kind: "base-image" }, networkPolicy: { type: "allow-all" } });
  api.failNext("get", rateLimited(), rateLimited());
  expect((await client.get(id)).status).toBe("running");

  api.failNext("get", Object.assign(new Error("bad request"), { statusCode: 400 }));
  await expect(client.get(id)).rejects.toThrow("bad request");
  expect(api.calls.filter((call) => call === "get")).toHaveLength(4);
});

test("terminate succeeds for a sandbox that is already gone, and surfaces other failures", async () => {
  const { api, client } = setup();
  const { id } = await client.create({ groupId, name: "x", source: { kind: "base-image" }, networkPolicy: { type: "allow-all" } });
  await client.terminate(id);
  expect(api.sandboxes.get(id)?.status).toBe("terminated");

  api.failNext("terminate", Object.assign(new Error("gone"), { statusCode: 404 }));
  await client.terminate(id);
  api.failNext("terminate", Object.assign(new Error("server"), { statusCode: 500 }));
  await expect(client.terminate(id)).rejects.toThrow("server");
});

test("waitUntilRunning fails fast on a sandbox that errored", async () => {
  const { api, client } = setup();
  const { id } = await client.create({ groupId, name: "x", source: { kind: "base-image" }, networkPolicy: { type: "allow-all" } });
  const stored = api.sandboxes.get(id);
  if (stored) stored.status = "errored";
  await expect(client.waitUntilRunning(id)).rejects.toThrow(`sandbox ${id} is errored`);
});

test("files round-trip, and snapshot resolves only once the capture is available", async () => {
  const { api, client } = setup();
  const { id } = await client.create({ groupId, name: "x", source: { kind: "base-image" }, networkPolicy: { type: "allow-all" } });
  await client.writeFile(id, "/opt/factory/a.txt", "hi");
  expect(new TextDecoder().decode(await client.readFile(id, "/opt/factory/a.txt"))).toBe("hi");

  const snapshot = await client.snapshot(id, { name: "base", ttlSeconds: 0 });
  expect(snapshot.status).toBe("available");
  expect(SnapshotId.safeParse(snapshot.id).success).toBe(true);
  expect(api.calls).toContain("snapshots.get");
  expect(api.snapshotList[0]).toMatchObject({ sourceSandboxId: id, name: "base", ttlSeconds: 0 });
});

test("list filters by status and name", async () => {
  const { client } = setup();
  const kept = await client.create({ groupId, name: "keep", source: { kind: "base-image" }, networkPolicy: { type: "allow-all" } });
  const gone = await client.create({ groupId, name: "gone", source: { kind: "base-image" }, networkPolicy: { type: "allow-all" } });
  await client.terminate(gone.id);
  expect((await client.listFirstPage({ status: ["running"] })).map((sandbox) => sandbox.id)).toEqual([kept.id]);
  expect((await client.listFirstPage({ name: "gone" })).map((sandbox) => sandbox.id)).toEqual([gone.id]);
});

test("listAll pages through every sandbox past the first page and reads when each was created", async () => {
  const { api, client } = setup();
  for (let i = 0; i < 230; i++) await client.create({ groupId, name: `fx-${i}`, source: { kind: "base-image" }, networkPolicy: { type: "allow-all" } });
  const all = await client.listAll({ status: ["running"] });
  expect(all.map((s) => s.name)).toEqual(Array.from({ length: 230 }, (_, i) => `fx-${i}`));
  expect(all.every((s) => s.createdAt instanceof Date)).toBe(true);
  expect(await client.listFirstPage()).toHaveLength(100);
  expect(api.calls.filter((c) => c === "list")).toHaveLength(4);
});

test("a sandbox record whose createdAt is missing or malformed still parses, with no age", async () => {
  const { api, client } = setup();
  const created = await client.create({ groupId, name: "fx-age", source: { kind: "base-image" }, networkPolicy: { type: "allow-all" } });
  const get = api.get.bind(api);
  for (const createdAt of ["not a date", null, undefined]) {
    api.get = async (id) => ({ ...(await get(id)), createdAt }) as never;
    expect((await client.get(created.id)).createdAt).toBeNull();
  }
});
