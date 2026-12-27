import { randomBytes } from "node:crypto";

type Status = "creating" | "running" | "suspending" | "suspended" | "resuming" | "errored" | "terminated";
type Policy = { type: "allow-all" | "deny-all" } | { type: "allow-list"; rules: { domain: string }[] };

export interface FakeSandbox {
  id: string;
  name: string | null;
  sandboxGroupId: string;
  status: Status;
  networkPolicy: Policy;
  env: Record<string, string>;
  snapshotId: string | null;
  files: Map<string, Uint8Array>;
  commands: string[];
  createdAt: Date;
}

export interface FakeExecResult {
  exitCode?: number;
  stdout?: string;
  stderr?: string;
}

type Method = "create" | "get" | "list" | "exec" | "upload" | "download" | "terminate" | "listGroups" | "snapshots.create" | "snapshots.get" | "snapshots.delete";

export const FAKE_DEFAULT_GROUP = "sbg-fakegroup0000000000";
const id = (prefix: string) => `${prefix}-${randomBytes(10).toString("hex")}`;
const notFound = (what: string) => Object.assign(new Error(`${what} not found`), { statusCode: 404 });

export class FakeSandboxApi {
  readonly groups: { id: string; isDefault: boolean; concurrencyLimit: number }[] = [{ id: FAKE_DEFAULT_GROUP, isDefault: true, concurrencyLimit: 10 }];
  readonly sandboxes = new Map<string, FakeSandbox>();
  readonly snapshotList: { id: string; sandboxGroupId: string; sourceSandboxId: string; name: string | null; ttlSeconds: number | null; status: "available" | "failed" }[] = [];
  readonly calls: Method[] = [];
  /** Snapshots deleted through the API, in order. */
  readonly deletedSnapshots: string[] = [];
  onExec: (command: string, sandbox: FakeSandbox) => FakeExecResult | Promise<FakeExecResult> = () => ({});
  private readonly stalled = new Set<Method>();
  private readonly failures = new Map<Method, unknown[]>();

  stall(method: Method): void {
    this.stalled.add(method);
  }

  failNext(method: Method, ...errors: unknown[]): void {
    this.failures.set(method, [...(this.failures.get(method) ?? []), ...errors]);
  }

  private async enter(method: Method): Promise<void> {
    this.calls.push(method);
    if (this.stalled.has(method)) await new Promise(() => {});
    const error = this.failures.get(method)?.shift();
    if (error !== undefined) throw error;
  }

  private sandbox(sandboxId: string): FakeSandbox {
    const sandbox = this.sandboxes.get(sandboxId);
    if (!sandbox) throw notFound(`sandbox ${sandboxId}`);
    return sandbox;
  }

  private view(sandbox: FakeSandbox) {
    const { id, name, sandboxGroupId, status, networkPolicy, createdAt } = sandbox;
    return { id, name, sandboxGroupId, status, networkPolicy, plan: "starter", region: "oregon", timeoutSeconds: 3600, idleTimeoutSeconds: 900, createdAt: createdAt.toISOString() };
  }

  deleteSnapshot(snapshotId: string): void {
    const index = this.snapshotList.findIndex((snapshot) => snapshot.id === snapshotId);
    if (index === -1) throw notFound(`snapshot ${snapshotId}`);
    this.snapshotList.splice(index, 1);
  }

  addGroup(): string {
    const group = id("sbg");
    this.groups.push({ id: group, isDefault: false, concurrencyLimit: 10 });
    return group;
  }

  async create(input: { sandboxGroupId?: string; snapshotId?: string; name?: string; networkPolicy?: Policy; env?: Record<string, string> }) {
    await this.enter("create");
    const sandboxGroupId = input.sandboxGroupId ?? this.groups.find((group) => group.isDefault)?.id ?? FAKE_DEFAULT_GROUP;
    if (!this.groups.some((group) => group.id === sandboxGroupId)) throw notFound(`sandbox group ${sandboxGroupId}`);
    if (input.snapshotId !== undefined && !this.snapshotList.some((snapshot) => snapshot.id === input.snapshotId && snapshot.sandboxGroupId === sandboxGroupId)) {
      throw notFound(`snapshot ${input.snapshotId}`);
    }
    const sandbox: FakeSandbox = {
      id: id("sbx"),
      name: input.name ?? null,
      sandboxGroupId,
      status: "running",
      networkPolicy: input.networkPolicy ?? { type: "allow-all" },
      env: input.env ?? {},
      snapshotId: input.snapshotId ?? null,
      files: new Map(),
      commands: [],
      createdAt: new Date(),
    };
    this.sandboxes.set(sandbox.id, sandbox);
    return { ...this.view(sandbox), status: "creating" as const };
  }

  async get(sandboxId: string) {
    await this.enter("get");
    return this.view(this.sandbox(sandboxId));
  }

  async list(input: { status?: Status[]; name?: string; limit?: number; cursor?: string } = {}) {
    await this.enter("list");
    const matches = [...this.sandboxes.values()].filter((sandbox) => (!input.status || input.status.includes(sandbox.status)) && (input.name === undefined || sandbox.name === input.name));
    const from = input.cursor === undefined ? 0 : matches.findIndex((sandbox) => sandbox.id === input.cursor) + 1;
    return matches.slice(from, from + (input.limit ?? 20)).map((sandbox) => ({ sandbox: this.view(sandbox), cursor: sandbox.id }));
  }

  async exec(sandboxId: string, command: string) {
    await this.enter("exec");
    const sandbox = this.sandbox(sandboxId);
    if (sandbox.status === "terminated") throw Object.assign(new Error(`sandbox ${sandboxId} is terminated`), { statusCode: 410 });
    sandbox.commands.push(command);
    const result = await this.onExec(command, sandbox);
    async function* events() {
      if (result.stdout) yield { type: "output" as const, stream: "stdout" as const, data: result.stdout };
      if (result.stderr) yield { type: "output" as const, stream: "stderr" as const, data: result.stderr };
      yield { type: "exit" as const, exit_code: result.exitCode ?? 0 };
    }
    return events();
  }

  async upload(sandboxId: string, path: string, data: string | Uint8Array) {
    await this.enter("upload");
    this.sandbox(sandboxId).files.set(path, typeof data === "string" ? new TextEncoder().encode(data) : data);
  }

  async download(sandboxId: string, path: string) {
    await this.enter("download");
    const data = this.sandbox(sandboxId).files.get(path);
    if (!data) throw notFound(path);
    return { data: Buffer.from(data), size: data.byteLength };
  }

  async terminate(sandboxId: string) {
    await this.enter("terminate");
    this.sandbox(sandboxId).status = "terminated";
  }

  async listGroups() {
    await this.enter("listGroups");
    return this.groups.map((group) => ({ sandboxGroup: { ...group, ownerId: "tea-fake", name: group.id, region: "oregon", createdAt: new Date().toISOString() }, cursor: group.id }));
  }

  readonly snapshots = {
    create: async (input: { sandboxId: string; name?: string; ttlSeconds?: number }) => {
      await this.enter("snapshots.create");
      const source = this.sandbox(input.sandboxId);
      const snapshot = { id: id("snp"), sandboxGroupId: source.sandboxGroupId, sourceSandboxId: source.id, name: input.name ?? null, ttlSeconds: input.ttlSeconds ?? null, status: "available" as const };
      this.snapshotList.push(snapshot);
      return { ...snapshot, kind: "filesystem", status: "creating" as const, sizeBytes: null };
    },
    get: async (input: { sandboxGroupId: string; snapshotId: string }) => {
      await this.enter("snapshots.get");
      const snapshot = this.snapshotList.find((candidate) => candidate.id === input.snapshotId && candidate.sandboxGroupId === input.sandboxGroupId);
      if (!snapshot) throw notFound(`snapshot ${input.snapshotId}`);
      return { ...snapshot, kind: "filesystem", sizeBytes: snapshot.status === "available" ? 380_952_222 : null };
    },
    /** Like the Incus backend: a snapshot already deleted answers 204 too. */
    delete: async (input: { sandboxGroupId: string; snapshotId: string }) => {
      await this.enter("snapshots.delete");
      const index = this.snapshotList.findIndex((candidate) => candidate.id === input.snapshotId && candidate.sandboxGroupId === input.sandboxGroupId);
      if (index !== -1) this.snapshotList.splice(index, 1);
      this.deletedSnapshots.push(input.snapshotId);
    },
  };
}
