// Adapted from render-examples/software-factory (MIT, © 2026 Render Services, Inc.), app/sandbox/client.ts@21ce196
import { type GroupLimit, SandboxGroupId, SandboxId, SnapshotId } from "@factory/core";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { SANDBOX_STATUSES, type SandboxApi, type SandboxCreateInput, type SandboxPolicyInput, type SandboxStatus, statusOf } from "./api";

export type NetworkPolicy = { type: "allow-all" } | { type: "deny-all" } | { type: "allow-list"; hosts: readonly string[] };

export type SandboxSource = { kind: "base-image" } | { kind: "snapshot"; snapshotId: SnapshotId };

export interface CreateSandbox {
  /** At most 64 characters, and not starting with `sbx-`. */
  name: string;
  groupId: SandboxGroupId;
  source: SandboxSource;
  networkPolicy: NetworkPolicy;
  env?: Record<string, string>;
  idleTimeoutSeconds?: number;
  timeoutSeconds?: number;
}

const ApiPolicy = z
  .discriminatedUnion("type", [
    z.object({ type: z.literal("allow-all") }),
    z.object({ type: z.literal("deny-all") }),
    z.object({ type: z.literal("allow-list"), rules: z.array(z.object({ domain: z.string() })) }),
  ])
  .transform((policy): NetworkPolicy => (policy.type === "allow-list" ? { type: "allow-list", hosts: policy.rules.map((rule) => rule.domain) } : { type: policy.type }));

const SandboxRecord = z
  .object({
    id: SandboxId,
    name: z.string().nullish(),
    sandboxGroupId: SandboxGroupId,
    status: z.enum(SANDBOX_STATUSES),
    networkPolicy: ApiPolicy,
    createdAt: z.iso.datetime({ offset: true }).nullish().catch(null),
  })
  .transform((s) => ({
    id: s.id,
    name: s.name ?? null,
    groupId: s.sandboxGroupId,
    status: s.status,
    networkPolicy: s.networkPolicy,
    createdAt: s.createdAt ? new Date(s.createdAt) : null,
  }));
export type SandboxInfo = z.output<typeof SandboxRecord>;

const SandboxList = z.array(z.object({ sandbox: SandboxRecord, cursor: z.string() }));
const LIST_PAGE = 100;

const Limit = z.number().int().positive();
const limitOf = (value: unknown): GroupLimit => (value === undefined || value === null ? "none" : (Limit.safeParse(value).data ?? "unreadable"));

const SandboxGroupRecord = z
  .object({ id: SandboxGroupId, isDefault: z.boolean(), concurrencyLimit: z.unknown().optional() })
  .transform((g) => ({ id: g.id, isDefault: g.isDefault, concurrencyLimit: limitOf(g.concurrencyLimit) }));
const GroupList = z.array(z.object({ sandboxGroup: SandboxGroupRecord }));
export type SandboxGroup = z.output<typeof SandboxGroupRecord>;

export const factoryGroupIn = (groups: readonly SandboxGroup[], wanted: SandboxGroupId | "default"): SandboxGroup | null =>
  groups.find((group) => (wanted === "default" ? group.isDefault : group.id === wanted)) ?? null;

const SnapshotRecord = z
  .object({
    id: SnapshotId,
    sandboxGroupId: SandboxGroupId,
    status: z.enum(["creating", "available", "failed"]),
    sizeBytes: z.number().nullish(),
  })
  .transform((s) => ({ id: s.id, groupId: s.sandboxGroupId, status: s.status, sizeBytes: s.sizeBytes ?? null }));
export type SnapshotInfo = z.output<typeof SnapshotRecord>;

const ExecEvent = z.discriminatedUnion("type", [
  z.object({ type: z.literal("output"), stream: z.enum(["stdout", "stderr"]), data: z.string() }),
  z.object({ type: z.literal("exit"), exit_code: z.number().int() }),
]);

const Download = z.object({ data: z.instanceof(Uint8Array) });

export interface SandboxTimings {
  pollMs: number;
  bootTimeoutMs: number;
  snapshotTimeoutMs: number;
  execTimeoutMs: number;
  callTimeoutMs: number;
  transferTimeoutMs: number;
}

const DEFAULT_TIMINGS: SandboxTimings = {
  pollMs: 1_000,
  bootTimeoutMs: 5 * 60_000,
  snapshotTimeoutMs: 20 * 60_000,
  execTimeoutMs: 10 * 60_000,
  callTimeoutMs: 60_000,
  transferTimeoutMs: 3 * 60_000,
};

const OUTPUT_TAIL_CHARS = 256 * 1024;
const RATE_LIMITED = [429];
const TRANSIENT = [429, 503];

export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface ExecOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export type ExecStreamOptions = ExecOptions & { onData: (stream: "stdout" | "stderr", data: string) => void };

export class ExecFailed extends Error {
  constructor(
    readonly sandboxId: SandboxId,
    readonly result: ExecResult,
  ) {
    const output = (result.stderr || result.stdout).trim().slice(-2_000);
    super(`an exec exited ${result.exitCode} in ${sandboxId}${output ? `: ${output}` : ""}`);
    this.name = "ExecFailed";
  }
}

export class CallTimedOut extends Error {
  override readonly name = "CallTimedOut";
}

export class SandboxClient {
  readonly timings: SandboxTimings;

  constructor(
    private readonly api: SandboxApi,
    timings: Partial<SandboxTimings> = {},
  ) {
    this.timings = { ...DEFAULT_TIMINGS, ...timings };
  }

  async create(spec: CreateSandbox): Promise<SandboxInfo> {
    const input: SandboxCreateInput = {
      ...(spec.source.kind === "snapshot" ? { snapshotId: spec.source.snapshotId } : {}),
      name: spec.name,
      sandboxGroupId: spec.groupId,
      networkPolicy: toApiPolicy(spec.networkPolicy),
      ...(spec.env && Object.keys(spec.env).length > 0 ? { env: spec.env } : {}),
      ...(spec.idleTimeoutSeconds === undefined ? {} : { idleTimeoutSeconds: spec.idleTimeoutSeconds }),
      ...(spec.timeoutSeconds === undefined ? {} : { timeoutSeconds: spec.timeoutSeconds }),
    };
    return SandboxRecord.parse(await this.call(() => this.api.create(input), RATE_LIMITED));
  }

  async get(id: SandboxId): Promise<SandboxInfo> {
    return SandboxRecord.parse(await this.call(() => this.api.get(id), TRANSIENT));
  }

  async listFirstPage(filter: { status?: SandboxStatus[]; name?: string } = {}): Promise<SandboxInfo[]> {
    const page = SandboxList.parse(await this.call(() => this.api.list({ ...filter, limit: LIST_PAGE }), TRANSIENT));
    return page.map((entry) => entry.sandbox);
  }

  /** Every match, page by page: each entry carries the cursor of the page after it. */
  async listAll(filter: { status?: SandboxStatus[]; name?: string } = {}): Promise<SandboxInfo[]> {
    const all: SandboxInfo[] = [];
    for (let cursor: string | undefined; ; ) {
      const page = SandboxList.parse(await this.call(() => this.api.list({ ...filter, limit: LIST_PAGE, ...(cursor ? { cursor } : {}) }), TRANSIENT));
      all.push(...page.map((entry) => entry.sandbox));
      const next = page.at(-1)?.cursor;
      if (page.length < LIST_PAGE || !next || next === cursor) return all;
      cursor = next;
    }
  }

  /** `concurrencyLimit` is the group's hard cap on live sandboxes. */
  async groups(): Promise<SandboxGroup[]> {
    return GroupList.parse(await this.call(() => this.api.listGroups({ limit: 100 }), TRANSIENT)).map((entry) => entry.sandboxGroup);
  }

  async defaultGroupId(): Promise<SandboxGroupId> {
    const groups = await this.groups();
    const preset = factoryGroupIn(groups, "default");
    if (!preset) throw new Error(`none of the ${groups.length} sandbox groups is the default`);
    return preset.id;
  }

  async waitUntilRunning(id: SandboxId): Promise<SandboxInfo> {
    const until = Date.now() + this.timings.bootTimeoutMs;
    for (;;) {
      const sandbox = await this.get(id);
      if (sandbox.status === "running") return sandbox;
      if (sandbox.status === "errored" || sandbox.status === "terminated") throw new Error(`sandbox ${id} is ${sandbox.status}`);
      if (Date.now() > until) throw new Error(`sandbox ${id} still ${sandbox.status} after ${this.timings.bootTimeoutMs} ms`);
      await sleep(this.timings.pollMs);
    }
  }

  async execStream(id: SandboxId, command: string, opts: ExecStreamOptions): Promise<number> {
    const timeoutMs = opts.timeoutMs ?? this.timings.execTimeoutMs;
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
    try {
      const stream = await this.call(() => this.api.exec(id, command, undefined, signal), TRANSIENT, null);
      for await (const raw of stream) {
        const event = ExecEvent.parse(raw);
        if (event.type === "exit") return event.exit_code;
        opts.onData(event.stream, event.data);
      }
    } catch (error) {
      if (isAborted(timeout)) throw new CallTimedOut(`exec in ${id} timed out after ${timeoutMs} ms`, { cause: error });
      throw error;
    }
    throw new Error(`exec in ${id} ended without an exit event`);
  }

  async exec(id: SandboxId, command: string, opts: ExecOptions = {}): Promise<ExecResult> {
    let stdout = "";
    let stderr = "";
    const exitCode = await this.execStream(id, command, {
      ...opts,
      onData: (stream, data) => {
        if (stream === "stdout") stdout = (stdout + data).slice(-OUTPUT_TAIL_CHARS);
        else stderr = (stderr + data).slice(-OUTPUT_TAIL_CHARS);
      },
    });
    return { exitCode, stdout, stderr };
  }

  async execOrThrow(id: SandboxId, command: string, opts: ExecOptions = {}): Promise<string> {
    const result = await this.exec(id, command, opts);
    if (result.exitCode !== 0) throw new ExecFailed(id, result);
    return result.stdout;
  }

  async writeFile(id: SandboxId, path: string, data: string | Uint8Array): Promise<void> {
    await this.call(() => this.api.upload(id, path, data), TRANSIENT, this.timings.transferTimeoutMs);
  }

  async readFile(id: SandboxId, path: string): Promise<Uint8Array> {
    return Download.parse(await this.call(() => this.api.download(id, path), TRANSIENT, this.timings.transferTimeoutMs)).data;
  }

  /** The sandbox keeps running. */
  async snapshot(id: SandboxId, opts: { name: string; ttlSeconds: number }): Promise<SnapshotInfo> {
    let snapshot = SnapshotRecord.parse(
      await this.call(() => this.api.snapshots.create({ sandboxId: id, kind: "filesystem", name: opts.name, ttlSeconds: opts.ttlSeconds }), RATE_LIMITED),
    );
    const until = Date.now() + this.timings.snapshotTimeoutMs;
    while (snapshot.status === "creating") {
      if (Date.now() > until) throw new Error(`snapshot ${snapshot.id} of ${id} still creating after ${this.timings.snapshotTimeoutMs} ms`);
      await sleep(this.timings.pollMs);
      const { groupId, id: snapshotId } = snapshot;
      snapshot = SnapshotRecord.parse(await this.call(() => this.api.snapshots.get({ sandboxGroupId: groupId, snapshotId }), TRANSIENT));
    }
    if (snapshot.status === "failed") throw new Error(`snapshot ${snapshot.id} of ${id} failed`);
    return snapshot;
  }

  /** Null only for a 404: the snapshot was deleted, expired, or is not in that group. Any other failure throws. */
  async getSnapshot(groupId: SandboxGroupId, id: SnapshotId): Promise<SnapshotInfo | null> {
    try {
      return SnapshotRecord.parse(await this.call(() => this.api.snapshots.get({ sandboxGroupId: groupId, snapshotId: id }), TRANSIENT));
    } catch (error) {
      if (statusOf(error) === 404) return null;
      throw error;
    }
  }

  /** Deleting a snapshot that is already gone succeeds. Sandboxes created from it keep running. */
  async deleteSnapshot(groupId: SandboxGroupId, id: SnapshotId): Promise<void> {
    try {
      await this.call(() => this.api.snapshots.delete({ sandboxGroupId: groupId, snapshotId: id }), TRANSIENT);
    } catch (error) {
      if (statusOf(error) !== 404) throw error;
    }
  }

  async terminate(id: SandboxId): Promise<void> {
    try {
      await this.call(() => this.api.terminate(id), TRANSIENT);
    } catch (error) {
      if (statusOf(error) !== 404) throw error;
    }
  }

  private async call<T>(fn: () => Promise<T>, retryOn: readonly number[], timeoutMs: number | null = this.timings.callTimeoutMs, attempts = 5): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return timeoutMs === null ? await fn() : await withTimeout(fn(), timeoutMs);
      } catch (error) {
        const status = statusOf(error);
        if (attempt >= attempts || status === undefined || !retryOn.includes(status)) throw error;
        await sleep(this.timings.pollMs);
      }
    }
  }
}

export async function withTimeout<T>(pending: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new CallTimedOut(`no answer from the sandbox host in ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([pending, expired]);
  } finally {
    clearTimeout(timer);
  }
}

/** Under bun-types, @types/node 26 types AbortSignal instances as `{}`; the runtime object has `aborted`. */
const isAborted = (signal: AbortSignal): boolean => (signal as unknown as { aborted: boolean }).aborted;

function toApiPolicy(policy: NetworkPolicy): SandboxPolicyInput {
  return policy.type === "allow-list" ? { type: "allow-list", rules: policy.hosts.map((domain) => ({ domain })) } : { type: policy.type };
}
