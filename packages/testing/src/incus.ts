import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import type { ServerWebSocket } from "bun";

type Config = Record<string, string>;
type Devices = Record<string, Record<string, string>>;

export interface MockInstance {
  name: string;
  type: "container" | "virtual-machine";
  status: string;
  created_at: string;
  config: Config;
  devices: Devices;
  snapshots: Map<string, { config: Config; devices: Devices }>;
  files: Map<string, Buffer>;
  source: Record<string, string>;
  processes: number;
  hasAddress: boolean;
}

export interface MockExec {
  stdout?: (string | Uint8Array)[];
  stderr?: (string | Uint8Array)[];
  exitCode?: number;
  /** The command stays running until this settles. */
  until?: Promise<unknown>;
}

interface MockOperation {
  id: string;
  status_code: number;
  err: string;
  metadata: Record<string, unknown> | null;
  resources: { instances: string[] };
  done: Promise<void>;
  finish: (outcome: { err?: string; metadata?: Record<string, unknown> }) => void;
  secrets: Map<string, string>;
  attached: Map<string, ServerWebSocket<Attachment>>;
  begin?: () => void;
  killed: () => void;
}

interface Attachment {
  operation: MockOperation;
  fd: string;
}

export interface MockRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: Headers;
  body: Buffer;
}

const RUNNING = 103;
const SUCCESS = 200;
const FAILURE = 400;
const json = (body: unknown, status = 200) => Response.json(body as object, { status });
const sync = (metadata: unknown) => json({ type: "sync", status: "Success", status_code: 200, metadata });
const refusal = (code: number, error: string) => json({ type: "error", error, error_code: code }, code);

/**
 * An Incus daemon on a unix socket: the REST calls, operations and exec websockets the sandbox backend uses, with the
 * daemon's own refusals (taken from incusd's stable-6.0 source). Bun's server does the websocket framing, so the backend's
 * hand-written client is held against an implementation that is not its own.
 */
export class MockIncus {
  readonly instances = new Map<string, MockInstance>();
  readonly images = new Set(["factory-base", "factory-base-vm"]);
  readonly requests: MockRequest[] = [];
  readonly killedExecs: string[] = [];
  readonly stdinEnds: string[] = [];
  readonly socketPath: string;
  bridgeAddress = "10.77.0.1/22";
  /** A certificate restricted to a project sees the network without its config, as incusd's doNetworkGet answers it. */
  restricted = false;
  onExec: (command: string, instance: MockInstance, environment: Config) => MockExec | Promise<MockExec> = () => ({});
  /** Runs before an operation's effect; a test holds or fails an operation here. */
  beforeOperation: (method: string, path: string, body: Record<string, unknown>) => void | Promise<void> = () => {};
  /** The most instances that ran at once. */
  peakRunning = 0;
  private readonly operations = new Map<string, MockOperation>();
  private readonly failures: { method: string; match: string; code: number; error: string }[] = [];
  private readonly directory = mkdtempSync(`${tmpdir()}/mock-incus-`);
  private readonly server: ReturnType<typeof Bun.serve>;

  constructor(private readonly project = "factory") {
    this.socketPath = `${this.directory}/unix.socket`;
    this.server = Bun.serve<Attachment>({
      unix: this.socketPath,
      fetch: (request, server) => this.answer(request, server),
      websocket: {
        open: (socket) => {
          const { operation, fd } = socket.data;
          operation.attached.set(fd, socket);
          socket.ping("keepalive");
          if (["0", "1", "2"].every((needed) => operation.attached.has(needed))) operation.begin?.();
        },
        message: (socket, message) => {
          if (socket.data.fd === "0" && message === "") this.stdinEnds.push(socket.data.operation.id);
        },
        close: (socket) => {
          if (socket.data.fd === "1") socket.data.operation.killed();
        },
      },
    }) as ReturnType<typeof Bun.serve>;
  }

  stop(): void {
    void this.server.stop(true);
    rmSync(this.directory, { recursive: true, force: true });
  }

  failNext(method: string, match: string, code: number, error: string): void {
    this.failures.push({ method, match, code, error });
  }

  running(): MockInstance[] {
    return [...this.instances.values()].filter((instance) => instance.status === "Running");
  }

  private begin(instance: string, metadata: Record<string, unknown> | null = null): MockOperation {
    let settle = () => {};
    const done = new Promise<void>((resolve) => (settle = resolve));
    const operation: MockOperation = {
      id: randomUUID(),
      status_code: RUNNING,
      err: "",
      metadata,
      resources: { instances: [`/1.0/instances/${instance}?project=${this.project}`] },
      done,
      finish: ({ err = "", metadata: extra }) => {
        if (operation.status_code !== RUNNING) return;
        operation.status_code = err ? FAILURE : SUCCESS;
        operation.err = err;
        if (extra) operation.metadata = { ...operation.metadata, ...extra };
        settle();
      },
      secrets: new Map(),
      attached: new Map(),
      killed: () => {},
    };
    this.operations.set(operation.id, operation);
    return operation;
  }

  private render({ id, status_code, err, metadata, resources }: MockOperation) {
    return { id, class: metadata && "fds" in metadata ? "websocket" : "task", status_code, status: status_code === RUNNING ? "Running" : status_code === SUCCESS ? "Success" : "Failure", err, metadata, resources };
  }

  private started(operation: MockOperation): Response {
    return json({ type: "async", status: "Operation created", status_code: 100, operation: `/1.0/operations/${operation.id}`, metadata: this.render(operation) }, 202);
  }

  private operate(request: MockRequest, instance: string, body: Record<string, unknown>, effect: () => void): Response {
    const operation = this.begin(instance);
    void (async () => {
      try {
        await this.beforeOperation(request.method, request.path, body);
        effect();
        this.peakRunning = Math.max(this.peakRunning, this.running().length);
        operation.finish({});
      } catch (error) {
        operation.finish({ err: (error as Error).message });
      }
    })();
    return this.started(operation);
  }

  private async answer(raw: Request, server: Bun.Server<Attachment>): Promise<Response | undefined> {
    const url = new URL(raw.url);
    const request: MockRequest = { method: raw.method, path: url.pathname, query: url.searchParams, headers: raw.headers, body: Buffer.from(await raw.arrayBuffer()) };
    this.requests.push(request);
    if (url.searchParams.get("project") !== this.project) return refusal(404, "Project not found");
    const failing = this.failures.findIndex((failure) => failure.method === request.method && request.path.includes(failure.match));
    if (failing !== -1) {
      const [{ code, error }] = this.failures.splice(failing, 1) as [(typeof this.failures)[number]];
      return refusal(code, error);
    }
    const [, , resource, id, sub, leaf] = request.path.split("/");
    if (resource === "operations") return this.operationCall(raw, server, request, id, sub);
    if (resource === "networks") return sync({ name: id, managed: true, config: this.restricted ? {} : { "ipv4.address": this.bridgeAddress } });
    if (resource === "images") return this.images.has(leaf ?? sub ?? "") ? sync({ name: leaf ?? sub, target: "abc" }) : refusal(404, "Image alias not found");
    if (resource !== "instances") return refusal(404, "not found");
    const body = request.headers.get("content-type") === "application/json" && request.body.length > 0 ? (JSON.parse(request.body.toString()) as Record<string, unknown>) : {};
    if (!id) return request.method === "POST" ? this.create(request, body) : sync([...this.instances.values()].map(described));
    const instance = this.instances.get(id);
    if (!instance) return refusal(404, "Instance not found");
    return this.instanceCall(request, instance, sub, leaf, body);
  }

  private async operationCall(raw: Request, server: Bun.Server<Attachment>, request: MockRequest, id: string | undefined, sub: string | undefined): Promise<Response | undefined> {
    if (!id) return sync({ running: [...this.operations.values()].filter((operation) => operation.status_code === RUNNING).map((operation) => this.render(operation)) });
    const operation = this.operations.get(id);
    if (!operation) return refusal(404, "Operation not found");
    if (sub === "websocket") {
      const fd = [...operation.secrets].find(([, secret]) => secret === request.query.get("secret"))?.[0];
      if (fd === undefined) return refusal(403, "not authorized");
      return server.upgrade(raw, { data: { operation, fd } }) ? undefined : refusal(400, "expected a websocket");
    }
    const seconds = Number(request.query.get("timeout"));
    await Promise.race([operation.done, ...(seconds >= 0 ? [Bun.sleep(seconds * 1_000)] : [])]);
    return sync(this.render(operation));
  }

  private create(request: MockRequest, body: Record<string, unknown>): Response {
    const spec = body as { name: string; type?: MockInstance["type"]; source: Record<string, string>; config: Config; devices: Devices; start?: boolean };
    if (this.instances.has(spec.name)) return refusal(409, `Instance "${spec.name}" already exists`);
    let { type } = spec;
    let { config, devices } = spec;
    if (spec.source.type === "copy") {
      const [name = "", snapshot = ""] = (spec.source.source ?? "").split("/");
      const source = this.instances.get(name);
      const from = source?.snapshots.get(snapshot);
      if (!source || !from) return refusal(404, "Instance not found");
      if (type && type !== source.type) return refusal(400, "Instance type should not be specified or should match source type");
      type = source.type;
      config = { ...from.config, ...config };
      devices = { ...from.devices, ...devices };
    } else if (!this.images.has(spec.source.alias ?? "")) return refusal(404, "Image not found");
    const address = devices.eth0?.["ipv4.address"];
    const holder = [...this.instances.values()].find((other) => address && other.devices.eth0?.["ipv4.address"] === address);
    if (holder) return refusal(400, `Invalid devices: IP address "${address}" already defined on another NIC`);
    return this.operate(request, spec.name, body, () => {
      this.instances.set(spec.name, {
        name: spec.name,
        type: type ?? "container",
        status: spec.start ? "Running" : "Stopped",
        created_at: new Date().toISOString(),
        config,
        devices,
        snapshots: new Map(),
        files: new Map(),
        source: spec.source,
        processes: 12,
        hasAddress: true,
      });
    });
  }

  private instanceCall(request: MockRequest, instance: MockInstance, sub: string | undefined, leaf: string | undefined, body: Record<string, unknown>): Response | Promise<Response> {
    const { method } = request;
    if (sub === "exec") return this.exec(instance, body as { command: string[]; environment: Config });
    if (sub === "files") return this.file(request, instance);
    if (sub === "state") {
      if (method === "GET") {
        const address = instance.devices.eth0?.["ipv4.address"];
        const network = address && instance.hasAddress ? { eth0: { addresses: [{ family: "inet", address, scope: "global" }] } } : { eth0: { addresses: [] } };
        return sync({ status: instance.status, processes: instance.status === "Running" ? instance.processes : -1, network });
      }
      return this.changeState(request, instance, body);
    }
    if (sub === "snapshots") return this.snapshotCall(request, instance, leaf, body);
    if (method === "GET") return sync(described(instance));
    if (method === "PATCH") {
      instance.config = { ...instance.config, ...(body.config as Config) };
      return sync({});
    }
    if (instance.status !== "Stopped") return refusal(400, "Instance is running");
    return this.operate(request, instance.name, body, () => void this.instances.delete(instance.name));
  }

  private changeState(request: MockRequest, instance: MockInstance, body: Record<string, unknown>): Response {
    return this.operate(request, instance.name, body, () => {
      if (body.action === "start") {
        if (instance.status === "Running") throw new Error("The instance is already running");
        instance.status = "Running";
      } else if (body.action === "unfreeze") {
        if (instance.status !== "Frozen") throw new Error("The instance is already running");
        instance.status = "Running";
      } else {
        if (instance.status === "Stopped") throw new Error("The instance is already stopped");
        instance.status = "Stopped";
      }
    });
  }

  private snapshotCall(request: MockRequest, instance: MockInstance, leaf: string | undefined, body: Record<string, unknown>): Response {
    if (request.method === "GET") return sync([...instance.snapshots.keys()].map((name) => ({ name })));
    if (request.method === "DELETE") return instance.snapshots.has(leaf ?? "") ? this.operate(request, instance.name, body, () => void instance.snapshots.delete(leaf ?? "")) : refusal(404, "Instance snapshot not found");
    const name = body.name as string;
    if (instance.snapshots.has(name)) return refusal(409, `Snapshot "${name}" already exists`);
    return this.operate(request, instance.name, body, () => void instance.snapshots.set(name, { config: { ...instance.config }, devices: { ...instance.devices } }));
  }

  private file(request: MockRequest, instance: MockInstance): Response {
    const path = request.query.get("path") ?? "";
    if (request.method === "POST") {
      instance.files.set(path, request.body);
      return sync({});
    }
    const data = instance.files.get(path);
    if (path.endsWith("/")) return new Response(JSON.stringify({ type: "sync", metadata: [] }), { headers: { "x-incus-type": "directory" } });
    return data ? new Response(new Uint8Array(data), { headers: { "x-incus-type": "file" } }) : refusal(404, "not found");
  }

  private exec(instance: MockInstance, body: { command: string[]; environment: Config }): Response {
    if (instance.status === "Frozen") return refusal(400, "Instance is frozen");
    if (instance.status !== "Running") return refusal(400, "Instance is not running");
    const secrets = new Map(["0", "1", "2", "control"].map((fd) => [fd, randomBytes(16).toString("hex")]));
    const operation = this.begin(instance.name, { fds: Object.fromEntries(secrets), command: body.command, interactive: false });
    operation.secrets = secrets;
    const command = body.command.at(-1) ?? "";
    const killed = new Promise<"killed">((resolve) => {
      operation.killed = () => {
        if (operation.status_code !== RUNNING) return;
        this.killedExecs.push(command);
        resolve("killed");
      };
    });
    operation.begin = () => {
      void (async () => {
        const result = await this.onExec(command, instance, body.environment);
        const send = (fd: string, chunks: (string | Uint8Array)[] = []) => {
          for (const chunk of chunks) operation.attached.get(fd)?.send(Buffer.from(chunk as string));
        };
        send("1", result.stdout);
        send("2", result.stderr);
        const how = await Promise.race([killed, Promise.resolve(result.until).then(() => "ended" as const)]);
        for (const fd of ["1", "2"]) operation.attached.get(fd)?.send("");
        operation.finish({ metadata: { return: how === "killed" ? 137 : (result.exitCode ?? 0) } });
        for (const socket of operation.attached.values()) socket.close();
      })();
    };
    return this.started(operation);
  }
}

const described = ({ name, type, status, created_at, config, devices }: MockInstance) => ({ name, type, status, created_at, config, devices });
