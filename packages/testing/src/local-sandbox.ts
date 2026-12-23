import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

type ExecEvent = { type: "output"; stream: "stdout" | "stderr"; data: string } | { type: "exit"; exit_code: number };

const notFound = (what: string) => Object.assign(new Error(`${what} not found`), { statusCode: 404 });
const LOCAL_GROUP = "sbg-local000000000000000";

/** util-linux `flock <fd>`, which the base image has and macOS lacks: a lock on an inherited descriptor outlives this process. */
const FLOCK_SHIM = `#!/usr/bin/env perl
use Fcntl ":flock";
open(my $fh, ">&=", $ARGV[0]) or die "flock: $!";
flock($fh, LOCK_EX) or die "flock: $!";
`;

/**
 * coreutils `timeout -k <grace> <seconds> <command…>`, which the base image has and macOS lacks. Like coreutils, it runs
 * the command in its own process group and signals the group, so the command's children get the deadline too. Exits 124,
 * or 137 when the grace KILL was needed. A TERM, INT, HUP or QUIT sent to the shim goes on to the group, as coreutils does.
 */
const TIMEOUT_SHIM = `#!/usr/bin/env perl
my ($grace, $wall, @command) = ($ARGV[0] eq "-k") ? @ARGV[1 .. $#ARGV] : (0, @ARGV);
my $pid = fork() // die "timeout: $!";
if ($pid == 0) { setpgrp(0, 0); exec(@command) or die "timeout: $command[0]: $!"; }
my ($timedOut, $killed) = (0, 0);
local $SIG{ALRM} = sub { $timedOut = 1; kill("TERM", -$pid); alarm($grace) if $grace; $SIG{ALRM} = sub { $killed = 1; kill("KILL", -$pid) }; };
$SIG{$_} = sub { kill($_[0], -$pid) } for qw(TERM INT HUP QUIT);
alarm($wall);
1 while waitpid($pid, 0) != $pid;
exit($killed ? 137 : $timedOut ? 124 : ($? & 127 ? 128 + ($? & 127) : $? >> 8));
`;

/** util-linux `setsid <command…>`, which the base image has and macOS lacks. Like it, it forks first when it leads a process group. */
const SETSID_SHIM = `#!/usr/bin/env perl
use POSIX ();
if (getpgrp(0) == $$) { my $pid = fork() // die "setsid: $!"; exit 0 if $pid; }
POSIX::setsid() or die "setsid: $!";
exec(@ARGV) or die "setsid: $ARGV[0]: $!";
`;

const SHIMS = { flock: FLOCK_SHIM, timeout: TIMEOUT_SHIM, setsid: SETSID_SHIM } as const;

function toolsPath(root: string): string {
  const missing = Object.entries(SHIMS).filter(([tool]) => !Bun.which(tool));
  if (missing.length === 0) return process.env.PATH ?? "";
  mkdirSync(`${root}/.bin`, { recursive: true });
  for (const [tool, shim] of missing) {
    writeFileSync(`${root}/.bin/${tool}`, shim);
    chmodSync(`${root}/.bin/${tool}`, 0o755);
  }
  return `${root}/.bin:${process.env.PATH ?? ""}`;
}

type Entry = { env: Record<string, string>; name: string | null };

/** A concurrent terminate can remove the file between the listing and the read; that sandbox is gone. */
function readEntry(path: string): Entry | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Entry;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/**
 * Like Incus, an aborted exec leaves its command running. With `root`, each sandbox is a file under `<root>/sandboxes`,
 * so a later process (the next Workflow task run) finds the same sandboxes and leaves them in place. One file per sandbox
 * means a process only ever writes or removes its own entry, so concurrent creates and terminates cannot drop each other.
 */
export class LocalSandboxApi {
  readonly root: string;
  private readonly tools: Record<string, string>;
  readonly execs: string[] = [];
  readonly uploads: string[] = [];
  readonly created: string[] = [];
  private readonly env = new Map<string, Record<string, string>>();
  private readonly names = new Map<string, string | null>();
  private readonly children = new Set<ChildProcess>();
  private readonly entries: string | null;
  private failExec = 0;

  constructor(
    private readonly baseEnv: Record<string, string> = {},
    { root }: { root?: string } = {},
  ) {
    this.root = root ?? mkdtempSync(`${tmpdir()}/local-sandbox-`);
    mkdirSync(this.root, { recursive: true });
    this.tools = { PATH: toolsPath(this.root) };
    this.entries = root ? `${root}/sandboxes` : null;
    if (this.entries) mkdirSync(this.entries, { recursive: true });
  }

  /** Another process may have created or terminated a sandbox since this one last looked. */
  private load(): void {
    if (!this.entries) return;
    this.env.clear();
    this.names.clear();
    for (const file of readdirSync(this.entries).filter((name) => name.endsWith(".json"))) {
      const entry = readEntry(`${this.entries}/${file}`);
      if (!entry) continue;
      const id = file.slice(0, -".json".length);
      this.env.set(id, entry.env);
      this.names.set(id, entry.name);
    }
  }

  private save(id: string, entry: Entry): void {
    if (!this.entries) return;
    const draft = `${this.entries}/.${id}.${process.pid}`;
    writeFileSync(draft, JSON.stringify(entry));
    renameSync(draft, `${this.entries}/${id}.json`);
  }

  /** Fails like a dropped connection, before running anything. */
  dropNextExecs(n: number): void {
    this.failExec += n;
  }

  async create(input: { name?: string; env?: Record<string, string> }) {
    const id = `sbx-${randomBytes(10).toString("hex")}`;
    this.env.set(id, input.env ?? {});
    this.names.set(id, input.name ?? null);
    this.created.push(id);
    this.save(id, { env: input.env ?? {}, name: input.name ?? null });
    return this.view(id);
  }

  async get(sandboxId: string) {
    this.load();
    if (!this.env.has(sandboxId)) throw notFound(`sandbox ${sandboxId}`);
    return this.view(sandboxId);
  }

  async list(input: { status?: string[]; name?: string } = {}) {
    this.load();
    if (input.status && !input.status.includes("running")) return [];
    return [...this.env.keys()].filter((id) => input.name === undefined || this.names.get(id) === input.name).map((id) => ({ sandbox: this.view(id), cursor: id }));
  }

  async exec(sandboxId: string, command: string, _owner?: undefined, signal?: AbortSignal): Promise<AsyncIterable<ExecEvent>> {
    this.load();
    const env = this.env.get(sandboxId);
    if (!env) throw notFound(`sandbox ${sandboxId}`);
    this.execs.push(command);
    if (this.failExec > 0) {
      this.failExec--;
      throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
    }
    const child = spawn("bash", ["-c", command], { cwd: this.root, env: { ...process.env, ...this.tools, ...this.baseEnv, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    this.children.add(child);
    child.on("exit", () => this.children.delete(child));
    return events(child, signal);
  }

  async upload(sandboxId: string, path: string, data: string | Uint8Array) {
    this.load();
    if (!this.env.has(sandboxId)) throw notFound(`sandbox ${sandboxId}`);
    this.uploads.push(path);
    writeFileSync(path, data);
  }

  async download(sandboxId: string, path: string) {
    this.load();
    if (!this.env.has(sandboxId)) throw notFound(`sandbox ${sandboxId}`);
    try {
      const data = readFileSync(path);
      return { data: new Uint8Array(data), size: data.byteLength };
    } catch {
      throw notFound(path);
    }
  }

  async terminate(sandboxId: string) {
    this.env.delete(sandboxId);
    this.names.delete(sandboxId);
    if (this.entries) rmSync(`${this.entries}/${sandboxId}.json`, { force: true });
  }

  async listGroups() {
    return [{ sandboxGroup: { id: LOCAL_GROUP, isDefault: true, concurrencyLimit: 10 }, cursor: LOCAL_GROUP }];
  }

  readonly snapshots = {
    create: async () => {
      throw new Error("LocalSandboxApi has no snapshots");
    },
    get: async () => {
      throw new Error("LocalSandboxApi has no snapshots");
    },
    delete: async () => {
      throw new Error("LocalSandboxApi has no snapshots");
    },
  };

  /** Kills this process's execs. A shared `root` outlives the process; only a temporary one is removed. */
  dispose(): void {
    for (const child of this.children) child.kill("SIGKILL");
    if (!this.entries) rmSync(this.root, { recursive: true, force: true });
  }

  private view(id: string) {
    return { id, name: this.names.get(id) ?? null, sandboxGroupId: LOCAL_GROUP, status: "running" as const, networkPolicy: { type: "allow-all" as const }, createdAt: null };
  }
}

/** Under bun-types, @types/node 26 types AbortSignal instances as `{}`. */
type Signal = { aborted: boolean; addEventListener(type: "abort", listener: () => void, opts: { once: boolean }): void };

async function* events(child: ChildProcess, abort?: AbortSignal): AsyncIterable<ExecEvent> {
  const signal = abort as unknown as Signal | undefined;
  const queue: ExecEvent[] = [];
  let wake: (() => void) | null = null;
  const push = (event: ExecEvent) => {
    queue.push(event);
    wake?.();
  };
  child.stdout?.setEncoding("latin1").on("data", (data: string) => push({ type: "output", stream: "stdout", data }));
  child.stderr?.setEncoding("latin1").on("data", (data: string) => push({ type: "output", stream: "stderr", data }));
  child.on("close", (code, sig) => push({ type: "exit", exit_code: code ?? (sig === "SIGKILL" ? 137 : 128) }));
  const aborted = new Promise<never>((_, reject) => {
    const fail = () => reject(Object.assign(new Error("This operation was aborted"), { name: "AbortError" }));
    if (signal?.aborted) fail();
    signal?.addEventListener("abort", fail, { once: true });
  });
  aborted.catch(() => {});
  for (;;) {
    const event = queue.shift();
    if (event) {
      yield event;
      if (event.type === "exit") return;
      continue;
    }
    await Promise.race([new Promise<void>((resolve) => (wake = resolve)), aborted]);
    wake = null;
  }
}
