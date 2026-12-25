import { SandboxGroupId, SandboxId, SnapshotId } from "@factory/core";
import { type MockExec, MockIncus } from "@factory/testing";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { ExecFailed, SandboxClient } from "../client";
import { hasEnded, statusOf } from "../api";
import { IncusSandboxes, type IncusTimings, MAKE_ROOM_IDLE_MS, oneAtATime } from "./api";
import { incusConfig } from "./config";
import { KEY } from "./instances";
import { incusTransport } from "./transport";

let incus: MockIncus;
let now: Date;
beforeEach(() => {
  incus = new MockIncus();
  now = new Date();
});
afterEach(() => incus.stop());

const groupId = SandboxGroupId.parse("sbg-factory");
const later = (ms: number) => (now = new Date(now.getTime() + ms));

function setup(env: Record<string, string> = {}, timings: Partial<IncusTimings> = {}) {
  const config = incusConfig({ FACTORY_INCUS_URL: `unix://${incus.socketPath}`, ...env });
  const api = new IncusSandboxes({ transport: incusTransport(config.endpoint), config, clock: () => now, timings: { pollMs: 5, busyRetryMs: 5, ...timings } });
  return { api, client: new SandboxClient(api, { pollMs: 5 }) };
}
const spec = (name = "job") => ({ name, groupId, source: { kind: "base-image" as const }, networkPolicy: { type: "allow-list" as const, hosts: ["github.com"] } });
const instance = (id: string) => incus.instances.get(id)!;
const failure = (pending: Promise<unknown>) => pending.then(
  () => { throw new Error("expected a failure"); },
  (error: unknown) => error,
);

describe("create", () => {
  test("clones the base image into an sbx- container with its limits, its address and its policy", async () => {
    const { client } = setup({ FACTORY_SANDBOX_MEMORY: "6GiB", FACTORY_SANDBOX_CPUS: "3", FACTORY_SANDBOX_DISK: "30GiB" });
    const created = await client.create({ ...spec(), env: { IS_SANDBOX: "1" }, idleTimeoutSeconds: 900, timeoutSeconds: 3_600 });

    expect(created.id).toMatch(/^sbx-[0-9a-f]{20}$/);
    expect(created).toMatchObject({ name: "job", groupId, status: "creating", networkPolicy: { type: "allow-list", hosts: ["github.com"] } });
    const made = instance(created.id);
    expect(made).toMatchObject({ type: "container", status: "Running", source: { type: "image", alias: "factory-base" } });
    expect(made.config).toMatchObject({ "limits.memory": "6GiB", "limits.cpu": "3", "boot.autostart": "false", [KEY.kind]: "sandbox", [KEY.expiresAt]: new Date(now.getTime() + 3_600_000).toISOString() });
    expect(made.devices.root).toEqual({ type: "disk", path: "/", pool: "factory", size: "30GiB" });
    expect(made.devices.eth0).toMatchObject({ network: "factorybr0", "security.ipv4_filtering": "true", "security.mac_filtering": "true", "security.port_isolation": "true" });
    expect(made.devices.eth0?.["ipv4.address"]).toMatch(/^10\.77\.[0-3]\.\d+$/);
    expect(await client.waitUntilRunning(created.id)).toMatchObject({ status: "running" });
  });

  test("the instance type toggle makes KVM virtual machines from their own image", async () => {
    const { client } = setup({ FACTORY_INCUS_INSTANCE_TYPE: "virtual-machine" });
    const { id } = await client.create(spec());
    expect(instance(id)).toMatchObject({ type: "virtual-machine", source: { alias: "factory-base-vm" } });
    expect(instance(id).config, "Incus refuses limits.processes on a VM").not.toHaveProperty("limits.processes");

    instance(id).processes = -1;
    expect((await client.get(id)).status, "a VM whose agent does not answer yet cannot run a command").toBe("creating");
    instance(id).processes = 40;
    expect((await client.get(id)).status).toBe("running");
  });

  test("a client whose certificate is restricted cannot read the bridge, so it is told the subnet, or says what to set", async () => {
    incus.restricted = true;
    expect(await failure(setup().client.create(spec()))).toMatchObject({ message: expect.stringContaining("set FACTORY_INCUS_BRIDGE_ADDRESS") });
    const { id } = await setup({ FACTORY_INCUS_BRIDGE_ADDRESS: "10.88.0.1/24" }).client.create(spec());
    expect(instance(id).devices.eth0?.["ipv4.address"]).toMatch(/^10\.88\.0\.\d+$/);
  });

  test("a sandbox without its address yet is still creating", async () => {
    const { client } = setup();
    const { id } = await client.create(spec());
    instance(id).hasAddress = false;
    expect((await client.get(id)).status).toBe("creating");
  });

  test("a deny-all sandbox has no network device at all", async () => {
    const { client } = setup();
    const { id } = await client.create({ ...spec(), networkPolicy: { type: "deny-all" } });
    expect(instance(id).devices.eth0).toEqual({ type: "none" });
    expect((await client.get(id)).status).toBe("running");
  });

  test("a missing base image names the build script, and does not read as a sandbox that is gone", async () => {
    const { client } = setup();
    incus.images.clear();
    const error = await failure(client.create(spec()));
    expect(String(error)).toContain("build-incus-image.sh");
    expect(statusOf(error)).toBe(412);
    expect(hasEnded(error)).toBe(false);
  });

  test("an instance whose first start failed is removed, so its name and address are free again", async () => {
    const { client } = setup();
    incus.beforeOperation = (method, path, body) => {
      if (method !== "POST" || path !== "/1.0/instances") return;
      const { name } = body as { name: string };
      incus.instances.set(name, { name, type: "container", status: "Stopped", created_at: now.toISOString(), config: {}, devices: {}, snapshots: new Map(), files: new Map(), source: {}, processes: 0, hasAddress: false });
      throw new Error("Failed to start device");
    };
    await expect(client.create(spec())).rejects.toThrow("Failed to start device");
    expect(incus.instances.size).toBe(0);
  });

  test("a create that outlasts the call answers creating, and the sandbox then comes up", async () => {
    const { api, client } = setup({}, { operationMs: 1 });
    let finish = () => {};
    const held = new Promise<void>((resolve) => (finish = resolve));
    incus.beforeOperation = () => held;
    const created = await client.create(spec());
    expect(created.status).toBe("creating");
    expect(await api.sandboxes()).toEqual([]);
    finish();
    await Bun.sleep(20);
    expect((await client.waitUntilRunning(created.id)).status).toBe("running");
  });
});

describe("id prefixes", () => {
  test("every sandbox call refuses an id that is not sbx-, before anything is sent", async () => {
    const { api } = setup();
    const sent = incus.requests.length;
    for (const id of ["snp-abc", "sbg-abc", "job", "sbx-", "sbx-ABC", "sbx-a/../../networks", "sbx-a?project=default"]) {
      for (const call of [() => api.get(id), () => api.exec(id, "true"), () => api.upload(id, "/x", ""), () => api.download(id, "/x"), () => api.terminate(id), () => api.snapshots.create({ sandboxId: id, name: "s", ttlSeconds: 0 })]) {
        await expect(call(), id).rejects.toThrow("expected sbx-");
      }
    }
    expect(incus.requests.length).toBe(sent);
  });

  test("every snapshot call refuses an id that is not snp-, and every group one that is not sbg-", async () => {
    const { api } = setup();
    const sent = incus.requests.length;
    for (const snapshotId of ["sbx-abc", "snp-", "snp-a/snapshots/base"]) {
      await expect(api.snapshots.get({ sandboxGroupId: groupId, snapshotId })).rejects.toThrow("expected snp-");
      await expect(api.snapshots.delete({ sandboxGroupId: groupId, snapshotId })).rejects.toThrow("expected snp-");
      await expect(api.create({ name: "x", sandboxGroupId: groupId, networkPolicy: { type: "deny-all" }, snapshotId })).rejects.toThrow("expected snp-");
    }
    await expect(api.create({ name: "x", sandboxGroupId: "tea-1", networkPolicy: { type: "deny-all" } })).rejects.toThrow("expected sbg-");
    expect(() => incusConfig({ FACTORY_SANDBOX_GROUP_ID: "factory" })).toThrow("expected sbg-");
    expect(incus.requests.length).toBe(sent);
  });

  test("an instance the factory did not make is invisible, whatever its name", async () => {
    const { api, client } = setup();
    const { id } = await client.create(spec());
    incus.instances.set("sbx-stranger", { ...instance(id), name: "sbx-stranger", config: {} });
    incus.instances.set("postgres", { ...instance(id), name: "postgres" });
    expect((await client.listAll()).map((sandbox) => sandbox.id)).toEqual([id]);
    await expect(api.terminate("sbx-stranger")).rejects.toMatchObject({ statusCode: 404 });
    expect(incus.instances.has("sbx-stranger")).toBe(true);
  });

  test("ids of all three kinds parse as the factory's own", async () => {
    const { client } = setup();
    const { id } = await client.create(spec());
    const snapshot = await client.snapshot(id, { name: "s", ttlSeconds: 0 });
    expect(SandboxId.safeParse(id).success && SnapshotId.safeParse(snapshot.id).success && SandboxGroupId.safeParse((await client.groups())[0]?.id).success).toBe(true);
  });

  test("another group's sandboxes and snapshots are not found", async () => {
    const { api, client } = setup();
    const { id } = await client.create(spec());
    const snapshot = await client.snapshot(id, { name: "s", ttlSeconds: 0 });
    await expect(client.create({ ...spec(), groupId: SandboxGroupId.parse("sbg-other") })).rejects.toMatchObject({ statusCode: 404 });
    expect(await client.getSnapshot(SandboxGroupId.parse("sbg-other"), snapshot.id)).toBeNull();
    await api.snapshots.delete({ sandboxGroupId: "sbg-other", snapshotId: snapshot.id });
    expect(incus.instances.has(snapshot.id)).toBe(true);
  });
});

describe("exec", () => {
  const stdinEnded = async () => {
    while (incus.stdinEnds.length === 0) await Bun.sleep(1);
  };
  const running = async (exec: (command: string) => MockExec | Promise<MockExec>) => {
    const { api, client } = setup();
    const { id } = await client.create({ ...spec(), env: { FACTORY: "1" } });
    incus.onExec = exec;
    return { api, client, id };
  };

  test("runs bash with the sandbox's env, closes stdin, and returns both streams with the exit code", async () => {
    let seen: Record<string, string> = {};
    const { client, id } = await running(() => ({ stdout: ["one\n", "two\n"], stderr: ["warn\n"], exitCode: 3, until: stdinEnded() }));
    const inner = incus.onExec;
    incus.onExec = (command, made, environment) => ((seen = environment), inner(command, made, environment));
    expect(await client.exec(id, "make test")).toEqual({ exitCode: 3, stdout: "one\ntwo\n", stderr: "warn\n" });
    expect(seen).toEqual({ FACTORY: "1" });
    expect(incus.stdinEnds).toHaveLength(1);
    const sent = JSON.parse(incus.requests.find((request) => request.path.endsWith("/exec"))!.body.toString());
    expect(sent).toMatchObject({ command: ["bash", "-c", "make test"], interactive: false, "wait-for-websocket": true });
    expect(await failure(client.execOrThrow(id, "make test"))).toBeInstanceOf(ExecFailed);
  });

  test("a VM's command runs under a shell that reports its end by a signal", async () => {
    const { client } = setup({ FACTORY_INCUS_INSTANCE_TYPE: "virtual-machine" });
    const { id } = await client.create(spec());
    await client.exec(id, "make test");
    const sent = JSON.parse(incus.requests.findLast((request) => request.path.endsWith("/exec"))!.body.toString());
    expect(sent.command).toEqual(["bash", "-c", 'setpriv --pdeathsig KILL bash -c "$0"; exit "$?"', "make test"]);
  });

  test("a character split over two frames arrives whole, and large output arrives complete", async () => {
    const euro = Buffer.from("€");
    const block = "x".repeat(200_000);
    const { client, id } = await running(() => ({ stdout: [euro.subarray(0, 1), euro.subarray(1), ...Array.from({ length: 60 }, () => block)] }));
    let length = 0;
    let first = "";
    await client.execStream(id, "cat", { onData: (_stream, data) => ((length += data.length), (first ||= data)) });
    expect(first.startsWith("€")).toBe(true);
    expect(length).toBe(1 + 60 * block.length);
  });

  test("an abort ends the attached command and the stream", async () => {
    const { client, id } = await running(() => ({ stdout: ["started\n"], until: new Promise(() => {}) }));
    const stop = new AbortController();
    const error = await failure(client.execStream(id, "sleep infinity", { signal: stop.signal, onData: () => stop.abort() }));
    expect((error as Error).name).toBe("AbortError");
    while (incus.killedExecs.length === 0) await Bun.sleep(5);
    expect(incus.killedExecs).toEqual(["sleep infinity"]);
  });

  test("a timeout is reported as the client's own, and an already aborted signal starts no stream", async () => {
    const { client, id } = await running(() => ({ until: new Promise(() => {}) }));
    await expect(client.exec(id, "sleep infinity", { timeoutMs: 60 })).rejects.toThrow("timed out after 60 ms");
    await expect(client.exec(id, "sleep infinity", { signal: AbortSignal.abort() })).rejects.toThrow("aborted");
  });

  test("a command Incus lost track of fails instead of passing as exit 0", async () => {
    const { client, id } = await running(() => ({ exitCode: -1 }));
    await expect(client.exec(id, "true")).rejects.toThrow("without an exit code");
  });

  test("a stopped sandbox is started for its next command, and counts as used from then on", async () => {
    const { client, id } = await running(() => ({ stdout: ["back\n"] }));
    instance(id).status = "Stopped";
    instance(id).config[KEY.suspendedAt] = now.toISOString();
    expect((await client.get(id)).status).toBe("suspended");
    later(60_000);
    expect(await client.execOrThrow(id, "echo back")).toBe("back\n");
    expect(instance(id).status).toBe("Running");
    expect(instance(id).config).toMatchObject({ [KEY.suspendedAt]: "", [KEY.activeAt]: now.toISOString() });
  });

  test("a sandbox stopped between the look and the exec is started once more", async () => {
    const { client, id } = await running(() => ({}));
    incus.failNext("POST", "/exec", 400, "Instance is not running");
    expect((await client.exec(id, "true")).exitCode).toBe(0);
  });

  test("a command in a sandbox that is gone reads as gone", async () => {
    const { client, id } = await running(() => ({}));
    await client.terminate(id);
    expect(hasEnded(await failure(client.exec(id, "true")))).toBe(true);
  });
});

describe("files", () => {
  test("an upload is root's alone, and comes back byte for byte", async () => {
    const { client } = setup();
    const { id } = await client.create(spec());
    const bytes = new Uint8Array([0, 255, 10, 13, 128]);
    await client.writeFile(id, "/opt/factory/a b?&.bin", bytes);
    expect(await client.readFile(id, "/opt/factory/a b?&.bin")).toEqual(bytes);
    const { headers } = incus.requests.find((request) => request.method === "POST" && request.path.endsWith("/files"))!;
    expect([headers.get("x-incus-uid"), headers.get("x-incus-gid"), headers.get("x-incus-mode"), headers.get("x-incus-type")]).toEqual(["0", "0", "0600", "file"]);
    await client.writeFile(id, "/empty", "");
    expect(await client.readFile(id, "/empty")).toHaveLength(0);
  });

  test("a missing file is a 404, a directory and a relative path are refused", async () => {
    const { client } = setup();
    const { id } = await client.create(spec());
    await expect(client.readFile(id, "/nope")).rejects.toMatchObject({ statusCode: 404 });
    await expect(client.readFile(id, "/opt/")).rejects.toThrow("is not a file");
    await expect(client.writeFile(id, "opt/x", "")).rejects.toThrow("absolute path");
  });
});

describe("snapshots", () => {
  test("a snapshot is a stopped snp- template that sandboxes clone, and it outlives its source", async () => {
    const { client } = setup();
    const source = await client.create({ ...spec("builder"), env: { SECRET: "s" }, timeoutSeconds: 60 });
    const snapshot = await client.snapshot(source.id, { name: "warm", ttlSeconds: 0 });

    expect(snapshot).toMatchObject({ groupId, status: "available" });
    const template = instance(snapshot.id);
    expect(template.status).toBe("Stopped");
    expect(template.config).toMatchObject({ [KEY.kind]: "snapshot", [KEY.env]: "", [KEY.expiresAt]: "" });
    expect(template.devices.eth0, "a template must not keep its source's address").toEqual({ type: "none" });
    expect([...instance(source.id).snapshots.keys()], "the source keeps no leftover").toEqual([]);

    await client.terminate(source.id);
    const clone = await client.create({ ...spec("job"), source: { kind: "snapshot", snapshotId: snapshot.id } });
    expect(instance(clone.id).source).toEqual({ type: "copy", source: `${snapshot.id}/base` });
    expect(instance(clone.id).config).toMatchObject({ [KEY.kind]: "sandbox", [KEY.name]: "job", [KEY.env]: "{}" });
    expect(instance(clone.id).devices.eth0?.type).toBe("nic");
  });

  test("a VM writes its files to disk before its snapshot, or clones would find them empty", async () => {
    const { client } = setup({ FACTORY_INCUS_INSTANCE_TYPE: "virtual-machine" });
    const { id } = await client.create(spec());
    const order: string[] = [];
    incus.onExec = (command) => (order.push(command), {});
    incus.beforeOperation = (_method, path) => void (path === `/1.0/instances/${id}/snapshots` && order.push("snapshot"));
    await client.snapshot(id, { name: "warm", ttlSeconds: 0 });
    expect(order.slice(0, 2)).toEqual(["sync", "snapshot"]);
  });

  test("a VM that cannot write its files to disk gets no snapshot", async () => {
    const { client } = setup({ FACTORY_INCUS_INSTANCE_TYPE: "virtual-machine" });
    const { id } = await client.create(spec());
    incus.onExec = () => ({ exitCode: 1 });
    expect(await failure(client.snapshot(id, { name: "warm", ttlSeconds: 0 }))).toMatchObject({ message: expect.stringContaining("sync exited 1") });
    expect([...incus.instances.keys()]).toEqual([id]);
    expect([...instance(id).snapshots.keys()]).toEqual([]);
  });

  test("a container's snapshot runs nothing in it, because its files are already the host's", async () => {
    const { client } = setup();
    const { id } = await client.create(spec());
    const commands: string[] = [];
    incus.onExec = (command) => (commands.push(command), {});
    await client.snapshot(id, { name: "warm", ttlSeconds: 0 });
    expect(commands).toEqual([]);
  });

  test("a template is no sandbox: it is not listed, not counted and cannot be terminated as one", async () => {
    const { client } = setup({ FACTORY_MAX_SANDBOXES: "2" });
    const { id } = await client.create(spec());
    await client.snapshot(id, { name: "a", ttlSeconds: 0 });
    await client.snapshot(id, { name: "b", ttlSeconds: 0 });
    expect(await client.listAll()).toHaveLength(1);
    await client.create(spec("second"));
  });

  test("a copy that outlasts the call reads as creating until its base snapshot is taken", async () => {
    const { api, client } = setup({}, { operationMs: 1 });
    const { id } = await client.create(spec());
    let finish = () => {};
    const held = new Promise<void>((resolve) => (finish = resolve));
    incus.beforeOperation = (_method, path) => (path === "/1.0/instances" ? held : undefined);
    const creating = await api.snapshots.create({ sandboxId: id, name: "slow", ttlSeconds: 0 });
    expect(creating.status).toBe("creating");
    finish();
    await Bun.sleep(20);
    expect(await client.getSnapshot(groupId, SnapshotId.parse(creating.id))).toMatchObject({ status: "available" });
  });

  test("deleting twice succeeds, and creating from a deleted snapshot is a 404", async () => {
    const { client } = setup();
    const { id } = await client.create(spec());
    const snapshot = await client.snapshot(id, { name: "s", ttlSeconds: 0 });
    await client.deleteSnapshot(groupId, snapshot.id);
    await client.deleteSnapshot(groupId, snapshot.id);
    expect(await client.getSnapshot(groupId, snapshot.id)).toBeNull();
    await expect(client.create({ ...spec(), source: { kind: "snapshot", snapshotId: snapshot.id } })).rejects.toMatchObject({ statusCode: 404 });
  });

  test("a container's snapshot is gone to a factory switched to VMs, which can still delete it", async () => {
    const containers = setup();
    const { id } = await containers.client.create(spec());
    const snapshot = await containers.client.snapshot(id, { name: "s", ttlSeconds: 0 });
    const vms = setup({ FACTORY_INCUS_INSTANCE_TYPE: "virtual-machine" });
    expect(await vms.client.getSnapshot(groupId, snapshot.id)).toBeNull();
    await vms.client.deleteSnapshot(groupId, snapshot.id);
    expect(incus.instances.has(snapshot.id)).toBe(false);
  });
});

describe("the hard cap on live sandboxes", () => {
  test("defaults to 12, and the group reports it as its limit", async () => {
    expect((await setup().client.groups())[0]).toMatchObject({ id: groupId, isDefault: true, concurrencyLimit: 12 });
    expect((await setup({ FACTORY_MAX_SANDBOXES: "3" }).client.groups())[0]?.concurrencyLimit).toBe(3);
  });

  test("a create at the cap is refused with a 429 while every sandbox is in use", async () => {
    const { api, client } = setup({ FACTORY_MAX_SANDBOXES: "2" });
    await client.create(spec("a"));
    const second = await client.create(spec("b"));
    await expect(api.create({ name: "c", sandboxGroupId: groupId, networkPolicy: { type: "deny-all" } })).rejects.toMatchObject({ statusCode: 429 });
    expect(incus.instances.size).toBe(2);
    await client.terminate(second.id);
    await client.create(spec("c"));
  });

  test("concurrent creates from two processes never pass the cap", async () => {
    const config = incusConfig({ FACTORY_INCUS_URL: `unix://${incus.socketPath}`, FACTORY_MAX_SANDBOXES: "3" });
    const exclusive = oneAtATime();
    const processes = [1, 2].map(() => new IncusSandboxes({ transport: incusTransport(config.endpoint), config, exclusive }));
    incus.beforeOperation = () => Bun.sleep(5);
    const results = await Promise.allSettled(Array.from({ length: 8 }, (_, i) => processes[i % 2]!.create({ name: `j${i}`, sandboxGroupId: groupId, networkPolicy: { type: "allow-all" } })));
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(3);
    expect(incus.peakRunning).toBe(3);
    const addresses = [...incus.instances.values()].map((made) => made.devices.eth0?.["ipv4.address"]);
    expect(new Set(addresses).size).toBe(3);
  });

  test("the sandbox idle the longest makes room; one with a command running does not", async () => {
    const { client } = setup({ FACTORY_MAX_SANDBOXES: "2" });
    const busy = await client.create(spec("busy"));
    later(1_000);
    const idle = await client.create(spec("idle"));
    let finish = () => {};
    incus.onExec = () => ({ stdout: ["on\n"], until: new Promise<void>((resolve) => (finish = resolve)) });
    const following = client.exec(busy.id, "follow");
    while (!incus.requests.some((request) => request.path.endsWith("/websocket"))) await Bun.sleep(2);
    later(MAKE_ROOM_IDLE_MS + 1);

    await client.create(spec("new"));
    expect(instance(busy.id).status).toBe("Running");
    expect(instance(idle.id)).toMatchObject({ status: "Stopped", config: { [KEY.suspendedAt]: now.toISOString() } });
    finish();
    await following;
  });

  test("starting a stopped sandbox counts against the cap too", async () => {
    const { client } = setup({ FACTORY_MAX_SANDBOXES: "1" });
    const first = await client.create(spec("first"));
    later(MAKE_ROOM_IDLE_MS + 1);
    const second = await client.create(spec("second"));
    expect(instance(first.id).status).toBe("Stopped");
    const api = new SandboxClient(setup({ FACTORY_MAX_SANDBOXES: "1" }).api, { pollMs: 0 });
    await expect(api.exec(first.id, "true")).rejects.toMatchObject({ statusCode: 429 });
    later(MAKE_ROOM_IDLE_MS + 1);
    expect((await api.exec(first.id, "true")).exitCode).toBe(0);
    expect([instance(first.id).status, instance(second.id).status]).toEqual(["Running", "Stopped"]);
    expect(incus.peakRunning).toBe(1);
  });
});

test("list filters by status and name, and pages by cursor even past a sandbox that ended", async () => {
  const { api, client } = setup();
  const ids = (await Promise.all(["a", "a", "b"].map((name) => client.create(spec(name))))).map((sandbox) => sandbox.id).sort();
  expect(await client.listFirstPage({ name: "a", status: ["running"] })).toHaveLength(2);
  expect(await client.listFirstPage({ status: ["terminated"] })).toEqual([]);
  const [first] = await api.list({ limit: 1 });
  await client.terminate(ids[0]!);
  expect((await api.list({ limit: 5, cursor: first!.cursor })).map((entry) => entry.sandbox.id)).toEqual(ids.slice(1));
});

test("terminate stops and deletes a running sandbox, waits out a busy instance, and is quiet about one that is gone", async () => {
  const { client } = setup();
  const { id } = await client.create(spec());
  incus.failNext("DELETE", id, 400, "Instance is busy running a \"stop\" operation");
  await client.terminate(id);
  expect(incus.instances.size).toBe(0);
  await client.terminate(id);
});

test("terminate repeats a delete that failed because a related sandbox was deleted at the same moment", async () => {
  const { client } = setup();
  const { id } = await client.create(spec());
  incus.failNext("DELETE", id, 500, "Error deleting storage volume: Failed to run: zfs get clones factory/virtual-machines/x@deleted-1: cannot open: dataset does not exist");
  await client.terminate(id);
  expect(incus.instances.size).toBe(0);
});

test("a daemon that is down reads as a passing outage, not as sandboxes that are gone", async () => {
  const config = incusConfig({ FACTORY_INCUS_URL: "unix:///nonexistent/incus.socket" });
  const error = await failure(new IncusSandboxes({ transport: incusTransport(config.endpoint), config }).get("sbx-abc"));
  expect(statusOf(error)).toBe(503);
  expect(hasEnded(error)).toBe(false);
});
