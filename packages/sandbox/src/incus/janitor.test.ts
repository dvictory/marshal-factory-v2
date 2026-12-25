import { SandboxGroupId } from "@factory/core";
import { MockIncus } from "@factory/testing";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { SandboxClient } from "../client";
import { IncusSandboxes } from "./api";
import { incusConfig } from "./config";
import { KEY } from "./instances";
import { janitor } from "./janitor";
import { incusTransport } from "./transport";

const groupId = SandboxGroupId.parse("sbg-factory");
let incus: MockIncus;
let now: Date;
let api: IncusSandboxes;
let client: SandboxClient;
const logged: string[] = [];
beforeEach(() => {
  incus = new MockIncus();
  now = new Date();
  logged.length = 0;
  const config = incusConfig({ FACTORY_INCUS_URL: `unix://${incus.socketPath}` });
  api = new IncusSandboxes({ transport: incusTransport(config.endpoint), config, clock: () => now, timings: { pollMs: 5, busyRetryMs: 5 } });
  client = new SandboxClient(api, { pollMs: 5 });
});
afterEach(() => incus.stop());

const later = (seconds: number) => (now = new Date(now.getTime() + seconds * 1_000));
const start = () => janitor({ sandboxes: api, clock: () => now, log: (msg) => void logged.push(msg) });
const make = (over: { idleTimeoutSeconds?: number; timeoutSeconds?: number } = {}) =>
  client.create({ name: "job", groupId, source: { kind: "base-image" }, networkPolicy: { type: "allow-all" }, idleTimeoutSeconds: 900, timeoutSeconds: 86_400, ...over });

test("a sandbox idle past its timeout is stopped and keeps its disk; a used one runs on", async () => {
  const sweep = start();
  const idle = await make();
  later(800);
  const used = await make();
  await client.writeFile(idle.id, "/workspace/x", "kept");
  later(850);
  expect((await sweep()).suspended).toEqual([]);
  await client.exec(used.id, "true");
  later(51);
  expect(await sweep()).toEqual({ suspended: [idle.id], expired: [], snapshotsDeleted: [] });
  expect((await client.get(idle.id)).status).toBe("suspended");
  expect((await client.get(used.id)).status).toBe("running");
  expect(new TextDecoder().decode(await client.readFile(idle.id, "/workspace/x"))).toBe("kept");
});

test("a sandbox with a command in flight never counts as idle, and its use is recorded", async () => {
  const sweep = start();
  const { id } = await make();
  let finish = () => {};
  incus.onExec = () => ({ until: new Promise<void>((resolve) => (finish = resolve)) });
  const following = client.exec(id, "follow");
  while (!incus.requests.some((request) => request.path.endsWith("/websocket"))) await Bun.sleep(2);
  later(2_000);
  expect((await sweep()).suspended).toEqual([]);
  expect(incus.instances.get(id)?.config[KEY.activeAt]).toBe(now.toISOString());
  finish();
  await following;
  later(899);
  expect((await sweep()).suspended).toEqual([]);
  later(2);
  expect((await sweep()).suspended).toEqual([id]);
});

test("a janitor that just started waits one idle timeout first, since a driver runs unfollowed while the worker is down", async () => {
  const { id } = await make();
  later(10_000);
  const sweep = start();
  expect((await sweep()).suspended).toEqual([]);
  later(901);
  expect((await sweep()).suspended).toEqual([id]);
});

test("a sandbox past its lifetime ends whether it runs or not, and a snapshot past its expiry goes with it", async () => {
  const sweep = start();
  const { id } = await make({ timeoutSeconds: 60 });
  const kept = await client.snapshot(id, { name: "kept", ttlSeconds: 0 });
  const brief = await client.snapshot(id, { name: "brief", ttlSeconds: 30 });
  expect((await sweep()).snapshotsDeleted).toEqual([]);
  later(61);
  expect(await sweep()).toEqual({ suspended: [], expired: [id], snapshotsDeleted: [brief.id] });
  expect([...incus.instances.keys()]).toEqual([kept.id]);
});

test("one sandbox that cannot be ended does not keep the others", async () => {
  const sweep = start();
  const [first, second] = [await make({ timeoutSeconds: 60 }), await make({ timeoutSeconds: 60 })];
  incus.failNext("DELETE", first.id, 500, "zfs: dataset is on fire");
  later(61);
  expect((await sweep()).expired).toEqual([second.id]);
  expect(logged).toEqual(["could not terminate an expired sandbox"]);
  expect((await sweep()).expired).toEqual([first.id]);
});
