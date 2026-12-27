import { SandboxGroupId, SandboxId, SnapshotId } from "@factory/core";
import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import type { SandboxApi, SandboxCreateInput, SandboxStatus } from "../api";
import { freeAddress } from "./address";
import type { IncusConfig, InstanceType } from "./config";
import { followExec } from "./exec";
import { devicesOf, Instance, isLive, KEY, type Sandbox, sandboxConfig, sandboxOf, type Snapshot, snapshotConfig, snapshotOf, statusIn, TEMPLATE_SNAPSHOT } from "./instances";
import { errorOf, IncusError, IncusRest, isBusy } from "./rest";
import type { IncusTransport } from "./transport";

/** Runs one caller at a time, across every process that shares the host's sandboxes. */
export type Exclusive = <T>(work: () => Promise<T>) => Promise<T>;

export interface IncusTimings {
  /** How long a create, a start or a snapshot copy is waited for before the caller polls instead. Below the client's 60 s call timeout. */
  operationMs: number;
  readyMs: number;
  pollMs: number;
  busyRetryMs: number;
}

export const INCUS_TIMINGS: IncusTimings = { operationMs: 45_000, readyMs: 60_000, pollMs: 250, busyRetryMs: 500 };

export interface IncusDeps {
  transport: IncusTransport;
  config: IncusConfig;
  exclusive?: Exclusive;
  clock?: () => Date;
  timings?: Partial<IncusTimings>;
}

const DEFAULT_IDLE_SECONDS = 15 * 60;
const DEFAULT_LIFETIME_SECONDS = 24 * 3_600;
/** At the cap a sandbox this long without a command makes room for a new one. Its next command starts it again. */
export const MAKE_ROOM_IDLE_MS = 5 * 60_000;
/** Writing the last use to Incus on every command would double the calls, and the idle timeout is counted in minutes. */
const ACTIVE_WRITE_MS = 30_000;
const STOP_TIMEOUT_SECONDS = 30;
const FLUSH_TIMEOUT_MS = 30_000;
const FILE_HEADERS = { "content-type": "application/octet-stream", "x-incus-type": "file", "x-incus-uid": "0", "x-incus-gid": "0", "x-incus-mode": "0600", "x-incus-write": "overwrite" };

/**
 * A VM's agent gives no exit code for a process a signal ended. A shell around it answers 128 plus the signal, as a container
 * does. An abort ends only that outer shell, so the command is set to end with it.
 */
const VM_SHELL = 'setpriv --pdeathsig KILL bash -c "$0"; exit "$?"';
const commandIn = (type: InstanceType, command: string) => ["bash", "-c", ...(type === "container" ? [] : [VM_SHELL]), command];

const NOT_RUNNING = /not running|is frozen|agent isn't currently running/i;
const ALREADY = /already (running|stopped|frozen)|is(n't| not) (running|frozen)/i;

const State = z.object({
  status: z.string(),
  processes: z.number().default(0),
  network: z.record(z.string(), z.object({ addresses: z.array(z.object({ address: z.string() })).nullish() })).nullish(),
});
const Bridge = z.object({ config: z.object({ "ipv4.address": z.string().optional() }) });
const Names = z.array(z.object({ name: z.string() }));
const Operations = z.record(z.string(), z.array(z.object({ resources: z.record(z.string(), z.array(z.string()).nullish()).nullish() })).nullish());

/** In-process turns, for a single process and for tests. The factory's own processes share a Postgres advisory lock. */
export function oneAtATime(): Exclusive {
  let last: Promise<unknown> = Promise.resolve();
  return (work) => {
    const mine = last.then(work, work);
    last = mine.catch(() => {});
    return mine;
  };
}

const newId = (prefix: "sbx" | "snp") => `${prefix}-${randomBytes(10).toString("hex")}`;
const missing = (what: string) => new IncusError(`${what} not found`, 404);

export class IncusSandboxes implements SandboxApi {
  private readonly rest: IncusRest;
  private readonly config: IncusConfig;
  private readonly exclusive: Exclusive;
  private readonly clock: () => Date;
  private readonly timings: IncusTimings;
  private bridge: Promise<string> | undefined;

  constructor(private readonly deps: IncusDeps) {
    this.timings = { ...INCUS_TIMINGS, ...deps.timings };
    this.config = deps.config;
    this.exclusive = deps.exclusive ?? oneAtATime();
    this.clock = deps.clock ?? (() => new Date());
    this.rest = new IncusRest(deps.transport, deps.config.project, this.timings.busyRetryMs);
  }

  async create(input: SandboxCreateInput) {
    this.requireGroup(input.sandboxGroupId);
    const source = await this.sourceOf(input.snapshotId);
    const id = SandboxId.parse(newId("sbx"));
    await this.exclusive(async () => {
      const instances = await this.instances();
      await this.makeRoom(instances);
      const now = this.clock();
      const address = input.networkPolicy.type === "deny-all" ? null : await this.freeAddress(instances);
      const { idleTimeoutSeconds = DEFAULT_IDLE_SECONDS, timeoutSeconds = DEFAULT_LIFETIME_SECONDS } = input;
      const started = await this.rest.start("POST", "instances", {
        name: id,
        type: this.config.instanceType,
        source,
        profiles: [],
        config: sandboxConfig(this.config, {
          group: this.config.groupId,
          name: input.name,
          policy: input.networkPolicy,
          env: input.env ?? {},
          idleSeconds: idleTimeoutSeconds,
          expiresAt: new Date(now.getTime() + timeoutSeconds * 1_000),
          address,
          now,
        }),
        devices: devicesOf(this.config, address),
        start: true,
      });
      try {
        await this.rest.waitAtMost(started.id, this.timings.operationMs);
      } catch (error) {
        // An instance whose first start failed stays behind stopped, and would hold its name and address.
        await this.remove(id).catch(() => {});
        throw error;
      }
    });
    return { id, name: input.name, sandboxGroupId: this.config.groupId, status: "creating" as const, networkPolicy: input.networkPolicy, createdAt: this.clock().toISOString() };
  }

  async get(sandboxId: string) {
    const sandbox = await this.sandbox(sandboxId);
    const status = statusIn(sandbox, this.clock());
    return { ...view(sandbox, this.clock()), status: status === "running" && !(await this.isReady(sandbox)) ? ("creating" as const) : status };
  }

  async list(input: { status?: SandboxStatus[]; name?: string; limit?: number; cursor?: string } = {}) {
    const now = this.clock();
    const matches = (await this.sandboxes())
      .map((sandbox) => view(sandbox, now))
      .filter((sandbox) => (!input.status || input.status.includes(sandbox.status)) && (input.name === undefined || sandbox.name === input.name))
      .sort((a, b) => (a.id < b.id ? -1 : 1));
    // Compared by order, so a cursor whose sandbox has ended since still marks its place.
    const { cursor } = input;
    return matches.filter((sandbox) => cursor === undefined || sandbox.id > cursor).slice(0, input.limit ?? 20).map((sandbox) => ({ sandbox, cursor: sandbox.id }));
  }

  async exec(sandboxId: string, command: string, _ownerId?: undefined, signal?: AbortSignal) {
    const sandbox = await this.awake(sandboxId);
    const start = () =>
      this.rest.start("POST", `instances/${sandbox.id}/exec`, { command: commandIn(this.config.instanceType, command), environment: sandbox.env, "wait-for-websocket": true, interactive: false });
    const operation = await this.resuming(sandbox, start);
    return followExec(this.rest, operation, signal);
  }

  async upload(sandboxId: string, path: string, data: string | Uint8Array): Promise<void> {
    const sandbox = await this.awake(sandboxId);
    await this.resuming(sandbox, () => this.file("POST", sandbox.id, path, { headers: FILE_HEADERS, body: data }));
  }

  async download(sandboxId: string, path: string) {
    const sandbox = await this.awake(sandboxId);
    const response = await this.resuming(sandbox, () => this.file("GET", sandbox.id, path));
    if (response.headers["x-incus-type"] !== "file") throw new IncusError(`${path} is not a file`, 400);
    return { data: new Uint8Array(response.body), size: response.body.byteLength };
  }

  async terminate(sandboxId: string): Promise<void> {
    await this.remove((await this.sandbox(sandboxId)).id);
  }

  async listGroups() {
    const { groupId, maxSandboxes } = this.config;
    return [{ sandboxGroup: { id: groupId, isDefault: true, concurrencyLimit: maxSandboxes }, cursor: groupId }];
  }

  readonly snapshots = {
    /**
     * A template is its own stopped instance, so it outlives the sandbox it was taken from. On ZFS both steps are clones.
     * The copy may outlast this call, and `get` then finishes the template.
     */
    create: async (input: { sandboxId: string; name: string; ttlSeconds: number }) => {
      const source = await this.sandbox(input.sandboxId);
      const id = SnapshotId.parse(newId("snp"));
      const began = Date.now();
      await this.flushDisk(source);
      await this.rest.run("POST", `instances/${source.id}/snapshots`, { name: id, stateful: false });
      const copying = await this.rest.start("POST", "instances", {
        name: id,
        source: { type: "copy", source: `${source.id}/${id}` },
        profiles: [],
        config: snapshotConfig({ group: source.groupId, name: input.name, expiresAt: input.ttlSeconds > 0 ? new Date(this.clock().getTime() + input.ttlSeconds * 1_000) : null }),
        devices: devicesOf(this.config, null),
        start: false,
      });
      const copied = await this.rest.waitAtMost(copying.id, Math.max(0, this.timings.operationMs - (Date.now() - began)));
      if (!copied) return { id, sandboxGroupId: source.groupId, status: "creating" as const, sizeBytes: null };
      await this.rest.run("DELETE", `instances/${source.id}/snapshots/${id}`).catch(() => {});
      return this.snapshots.get({ sandboxGroupId: source.groupId, snapshotId: id });
    },
    get: async (input: { sandboxGroupId: string; snapshotId: string }) => {
      const snapshot = await this.snapshot(input);
      const status = snapshot.incusStatus === "Error" ? ("failed" as const) : (await this.finishTemplate(snapshot.id)) ? ("available" as const) : ("creating" as const);
      return { id: snapshot.id, sandboxGroupId: snapshot.groupId, status, sizeBytes: null };
    },
    delete: async (input: { sandboxGroupId: string; snapshotId: string }): Promise<void> => {
      try {
        const snapshot = await this.snapshotOfAnyType(input);
        await this.rest.run("DELETE", `instances/${snapshot.id}`);
      } catch (error) {
        if (!(error instanceof IncusError) || error.statusCode !== 404) throw error;
      }
    },
  };

  /** Every sandbox of this factory, with what the janitor and the egress gateway read. */
  async sandboxes(): Promise<Sandbox[]> {
    return (await this.instances()).flatMap((instance) => sandboxOf(instance) ?? []);
  }

  async expiredSnapshots(now: Date): Promise<Snapshot[]> {
    return (await this.instances()).flatMap((instance) => snapshotOf(instance) ?? []).filter((snapshot) => snapshot.expiresAt !== null && snapshot.expiresAt <= now);
  }

  /** Sandboxes with a command or another operation in flight right now. */
  async occupied(): Promise<Set<string>> {
    const operations = await this.rest.get("operations", Operations, { recursion: "1" });
    const resources = Object.values(operations).flatMap((list) => list ?? []).flatMap((operation) => operation.resources?.instances ?? []);
    return new Set(resources.flatMap((url) => /\/instances\/([^/?]+)/.exec(url)?.[1] ?? []));
  }

  async markActive(id: SandboxId): Promise<void> {
    await this.rest.patch(`instances/${id}`, { config: { [KEY.activeAt]: this.clock().toISOString() } });
  }

  /**
   * Stops a sandbox that nothing has used since `idleSince`, and frees its memory. Its disk stays, and its next command
   * starts it again. Running processes end here, so this looks once more, under the lock, right before it stops anything.
   */
  suspendIdle(id: SandboxId, idleSince: Date): Promise<boolean> {
    return this.exclusive(() => this.suspend(id, idleSince));
  }

  private async suspend(id: SandboxId, idleSince: Date): Promise<boolean> {
    const [sandbox, occupied] = await Promise.all([this.sandbox(id), this.occupied()]);
    if (!isLive(sandbox, this.clock()) || sandbox.activeAt > idleSince || occupied.has(id)) return false;
    await this.rest.patch(`instances/${id}`, { config: { [KEY.suspendedAt]: this.clock().toISOString() } });
    await this.changeState(id, { action: "stop", force: true, timeout: STOP_TIMEOUT_SECONDS });
    return true;
  }

  /** Called under the lock, so the count cannot change between here and the start it makes room for. */
  private async makeRoom(instances: readonly Instance[]): Promise<void> {
    const now = this.clock();
    const live = instances.flatMap((instance) => sandboxOf(instance) ?? []).filter((sandbox) => isLive(sandbox, now));
    const { maxSandboxes } = this.config;
    if (live.length < maxSandboxes) return;
    const idleSince = new Date(now.getTime() - MAKE_ROOM_IDLE_MS);
    let excess = live.length - maxSandboxes + 1;
    for (const sandbox of live.filter((candidate) => candidate.activeAt <= idleSince).sort((a, b) => a.activeAt.getTime() - b.activeAt.getTime())) {
      if (await this.suspend(sandbox.id, idleSince)) excess--;
      if (excess === 0) return;
    }
    throw new IncusError(`all ${maxSandboxes} live sandboxes are in use (FACTORY_MAX_SANDBOXES)`, 429);
  }

  private async resume(id: SandboxId): Promise<void> {
    await this.exclusive(async () => {
      const instances = await this.instances();
      const sandbox = instances.flatMap((instance) => sandboxOf(instance) ?? []).find((candidate) => candidate.id === id);
      if (!sandbox) throw missing(`sandbox ${id}`);
      if (sandbox.incusStatus === "Running") return;
      if (sandbox.incusStatus === "Frozen") return this.changeState(id, { action: "unfreeze" });
      if (!isLive(sandbox, this.clock())) await this.makeRoom(instances);
      await this.rest.patch(`instances/${id}`, { config: { [KEY.suspendedAt]: "", [KEY.activeAt]: this.clock().toISOString() } });
      await this.changeState(id, { action: "start" });
    });
    const until = Date.now() + this.timings.readyMs;
    for (;;) {
      const sandbox = await this.sandbox(id);
      if (sandbox.incusStatus === "Running" && (await this.isReady(sandbox))) return;
      if (Date.now() > until) throw new IncusError(`sandbox ${id} did not come back in ${this.timings.readyMs} ms`, 503);
      await sleep(this.timings.pollMs);
    }
  }

  /** Runs `work`, and once more after a start when the sandbox turns out to be stopped or stopped in between. */
  private async resuming<T>(sandbox: Sandbox, work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (!(error instanceof IncusError) || !NOT_RUNNING.test(error.message)) throw error;
      await this.resume(sandbox.id);
      return work();
    }
  }

  /**
   * A snapshot holds what a VM has written to its disk, and files its kernel still keeps in memory come back empty in every
   * clone. A container's files are the host's own, so ZFS snapshots them whole.
   */
  private async flushDisk(sandbox: Sandbox): Promise<void> {
    if (this.config.instanceType === "container" || sandbox.incusStatus !== "Running") return;
    const failed = (why: string, cause?: unknown) => new IncusError(`sandbox ${sandbox.id} could not write its files to disk before the snapshot: ${why}`, 500, { cause });
    const timeout = AbortSignal.timeout(FLUSH_TIMEOUT_MS);
    let exitCode: number | null = null;
    try {
      for await (const event of await this.exec(sandbox.id, "sync", undefined, timeout)) if (event.type === "exit") exitCode = event.exit_code;
    } catch (error) {
      throw failed((error as Error).message, error);
    }
    if (exitCode !== 0) throw failed(`sync exited ${exitCode}`);
  }

  private async awake(sandboxId: string): Promise<Sandbox> {
    const sandbox = await this.sandbox(sandboxId);
    if (statusIn(sandbox, this.clock()) === "errored") throw Object.assign(new IncusError(`sandbox ${sandbox.id} is in Incus state ${sandbox.incusStatus}`, 409), { sandboxStatus: "errored" });
    if (sandbox.incusStatus !== "Running") await this.resume(sandbox.id);
    else if (this.clock().getTime() - sandbox.activeAt.getTime() > ACTIVE_WRITE_MS) await this.markActive(sandbox.id);
    return sandbox;
  }

  private async changeState(id: SandboxId, state: { action: "start" | "stop" | "unfreeze"; force?: boolean; timeout?: number }): Promise<void> {
    try {
      await this.rest.run("PUT", `instances/${id}/state`, state);
    } catch (error) {
      if (!(error instanceof IncusError) || !ALREADY.test(error.message)) throw error;
    }
  }

  private async remove(id: SandboxId): Promise<void> {
    await this.changeState(id, { action: "stop", force: true, timeout: STOP_TIMEOUT_SECONDS });
    await this.rest.run("DELETE", `instances/${id}`);
  }

  /** Up, its agent or init answering, and holding the address its egress policy is looked up by. */
  private async isReady(sandbox: Sandbox): Promise<boolean> {
    const state = await this.rest.get(`instances/${sandbox.id}/state`, State);
    if (state.processes <= 0) return false;
    if (sandbox.address === null) return true;
    return Object.values(state.network ?? {}).some((device) => device.addresses?.some((entry) => entry.address === sandbox.address));
  }

  /** True once the template holds the snapshot sandboxes clone. The copy's own end is seen by Incus no longer holding the instance busy. */
  private async finishTemplate(id: SnapshotId): Promise<boolean> {
    const held = await this.rest.get(`instances/${id}/snapshots`, Names, { recursion: "1" });
    if (held.some((snapshot) => snapshot.name.split("/").at(-1) === TEMPLATE_SNAPSHOT)) return true;
    if ((await this.occupied()).has(id)) return false;
    try {
      await this.rest.run("POST", `instances/${id}/snapshots`, { name: TEMPLATE_SNAPSHOT, stateful: false });
      return true;
    } catch (error) {
      if (isBusy(error) || (error instanceof IncusError && /already exists/i.test(error.message))) return false;
      throw error;
    }
  }

  private async sourceOf(snapshotId: string | undefined): Promise<Record<string, string>> {
    if (snapshotId !== undefined) {
      const snapshot = await this.snapshot({ sandboxGroupId: this.config.groupId, snapshotId });
      return { type: "copy", source: `${snapshot.id}/${TEMPLATE_SNAPSHOT}` };
    }
    const { imageAlias } = this.config;
    try {
      await this.rest.get(`images/aliases/${imageAlias}`, z.unknown());
    } catch (error) {
      if (!(error instanceof IncusError) || error.statusCode !== 404) throw error;
      // Not a 404 here: that status means the sandbox or snapshot asked for is gone, and a missing image is a setup step left out.
      throw new IncusError(`Incus has no image ${imageAlias}; build it with packages/sandbox/provision/build-incus-image.sh`, 412, { cause: error });
    }
    return { type: "image", alias: imageAlias };
  }

  /** The bridge's own address and subnet, such as `10.77.0.1/22`. The egress gateway listens on it. */
  bridgeAddress(): Promise<string> {
    this.bridge ??= this.config.bridgeAddress === null ? this.askBridge() : Promise.resolve(this.config.bridgeAddress);
    this.bridge.catch(() => (this.bridge = undefined));
    return this.bridge;
  }

  private async askBridge(): Promise<string> {
    const { network } = this.config;
    const address = (await this.rest.get(`networks/${network}`, Bridge)).config["ipv4.address"];
    if (!address) throw new IncusError(`Incus shows no ipv4.address for ${network}; a restricted certificate cannot read it, so set FACTORY_INCUS_BRIDGE_ADDRESS`, 412);
    return address;
  }

  private async freeAddress(instances: readonly Instance[]): Promise<string> {
    return freeAddress(await this.bridgeAddress(), new Set(instances.flatMap((instance) => sandboxOf(instance)?.address ?? [])));
  }

  private instances(): Promise<Instance[]> {
    return this.rest.get("instances", z.array(Instance) as z.ZodType<Instance[]>, { recursion: "1" });
  }

  private async sandbox(sandboxId: string): Promise<Sandbox> {
    const id = SandboxId.parse(sandboxId);
    const sandbox = sandboxOf(await this.rest.get(`instances/${id}`, Instance as z.ZodType<Instance>));
    if (!sandbox) throw missing(`sandbox ${id}`);
    return sandbox;
  }

  private async snapshot(ref: { sandboxGroupId: string; snapshotId: string }): Promise<Snapshot> {
    const snapshot = await this.snapshotOfAnyType(ref);
    // A container's disk does not boot as a VM, so after a change of FACTORY_INCUS_INSTANCE_TYPE the old snapshots count as gone and are rebuilt.
    if (snapshot.instanceType !== this.config.instanceType) throw missing(`a ${this.config.instanceType} snapshot ${snapshot.id}`);
    return snapshot;
  }

  private async snapshotOfAnyType({ sandboxGroupId, snapshotId }: { sandboxGroupId: string; snapshotId: string }): Promise<Snapshot> {
    const id = SnapshotId.parse(snapshotId);
    const snapshot = snapshotOf(await this.rest.get(`instances/${id}`, Instance as z.ZodType<Instance>));
    if (!snapshot || snapshot.groupId !== SandboxGroupId.parse(sandboxGroupId)) throw missing(`snapshot ${id}`);
    return snapshot;
  }

  private requireGroup(groupId: string): void {
    if (SandboxGroupId.parse(groupId) !== this.config.groupId) throw missing(`sandbox group ${groupId}`);
  }

  private async file(method: "GET" | "POST", id: SandboxId, path: string, { headers, body }: { headers?: Record<string, string>; body?: string | Uint8Array } = {}) {
    if (!path.startsWith("/")) throw new IncusError(`a sandbox file needs an absolute path, not ${JSON.stringify(path.slice(0, 200))}`, 400);
    const response = await this.rest.raw({ method, path: this.rest.path(`instances/${id}/files`, { path }), ...(headers ? { headers } : {}), ...(body === undefined ? {} : { body }) });
    if (response.status >= 400) throw errorOf(response, `${method} ${path} in ${id}`);
    return response;
  }
}

const view = (sandbox: Sandbox, now: Date) => ({
  id: sandbox.id,
  name: sandbox.name,
  sandboxGroupId: sandbox.groupId,
  status: statusIn(sandbox, now),
  networkPolicy: sandbox.policy,
  createdAt: sandbox.createdAt.toISOString(),
});
