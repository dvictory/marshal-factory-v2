import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, chownSync, lstatSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { type AgentPid, CHECKOUT_ENV, ControlMessage, REPORT_SOCKET_ENV, type ReportReply, SCREENSHOTS_ENV, screenshotDir, type TurnAuth, type TurnInput, type TurnPaths } from "../protocol";
import { AcpConnection } from "./acp";
import type { AuthOf, HarnessProfile } from "./harness";
import { type DriverFinished, type DriverInput, type DriverOutput, type DriverState, driverStep, initialDriverState, type ReportConnectionId } from "./core";
import type { LogWriter } from "./log";
import { type AgentLimits, agentLimits, prlimitArgs, TURN_LIMITS } from "./limits";
import { agentTasks, killAgentProcesses, stopAgent } from "./processes";
import { serveReports } from "./report-socket";
import { prepareScreenshotDir } from "./screenshots";

export interface AgentUser {
  uid: number;
  gid: number;
  home: string;
  name: string;
}

export interface DriverRun {
  paths: TurnPaths;
  input: TurnInput;
  log: LogWriter;
  profile: HarnessProfile;
  credsRoot: string;
  reportMcp: string;
  user: AgentUser | null;
  /** For the reducer's fixtures. */
  record: boolean;
}

const TICK_MS = 250;
const CONTROL_POLL_MS = 500;
const CONTROL_PARSE_GRACE_MS = 5_000;
const TERM_GRACE_MS = 2_000;
const TASK_POLL_MS = 1_000;

export async function runDriver(run: DriverRun): Promise<void> {
  const { paths, input, log, profile, user } = run;
  const t0 = Date.now();
  const record = (dir: "in" | "out" | "report", frame: unknown) => {
    if (run.record) appendFileSync(paths.acp, `${JSON.stringify({ dir, t: Date.now() - t0, frame })}\n`, { mode: 0o600 });
  };

  let state: DriverState = initialDriverState;
  let done!: (terminal: DriverFinished) => void;
  const finished = new Promise<DriverFinished>((resolve) => (done = resolve));
  const replies = new Map<ReportConnectionId, (r: ReportReply) => void>();
  let nextReply = 0;

  process.chdir(paths.dir);
  const reports = await serveReports(basename(paths.socket), (request, reply) => {
    const replyTo = nextReply++;
    replies.set(replyTo, reply);
    record("report", request);
    dispatch({ kind: "report", request, replyTo });
  });
  chmodSync(paths.socket, user ? 0o660 : 0o600);
  if (user) chownSync(paths.socket, 0, user.gid);

  const creds = `${run.credsRoot}/${profile.harness}`;
  writeCredentials(creds, profile, input, user);
  const screenshots = screenshotDir(input.cwd, input.turn_id);
  const prepared = prepareScreenshotDir(input.cwd, input.turn_id, user);
  if (!prepared.ok) process.stderr.write(`preparing ${screenshots} failed: ${prepared.error}\n`);
  const screenshotsEnv = prepared.ok ? [{ name: SCREENSHOTS_ENV, value: screenshots }] : [];
  const limits = user ? agentLimits(readFileSync("/proc/self/limits", "utf8")) : null;
  const command = limits ? withProcessLimits(profile.command, limits) : profile.command;
  const agent = spawn(command[0] as string, command.slice(1), {
    cwd: input.cwd,
    env: agentEnv(profile, input, user, creds),
    detached: true,
    stdio: ["pipe", "pipe", "inherit"],
    ...(user ? { uid: user.uid, gid: user.gid } : {}),
  });
  const agentPid: AgentPid | null = agent.pid === undefined ? null : { pgid: agent.pid, uid: user?.uid ?? null };
  if (agentPid) writeFileSync(paths.agentPid, JSON.stringify(agentPid), { mode: 0o644 });
  agent.on("error", (error) => {
    process.stderr.write(`agent spawn failed: ${error.message}\n`);
    dispatch({ kind: "agent.exit", code: null, signal: null });
  });
  agent.on("exit", (code, signal) => dispatch({ kind: "agent.exit", code, signal }));

  const acp = new AcpConnection(
    agent.stdin,
    agent.stdout,
    (message) => {
      switch (message.kind) {
        case "response":
          return dispatch({ kind: "acp.response", request: message.id, result: message.result });
        case "error":
          return dispatch({ kind: "acp.error", request: message.id, error: message.error });
        case "update":
          return dispatch({ kind: "acp.update", update: message.update, now: Date.now() });
        case "notification":
          return dispatch({ kind: "acp.notification", method: message.method, params: message.params });
        case "permission":
          return dispatch({ kind: "acp.permission", request: message.id, toolCall: message.toolCall, options: message.options });
      }
    },
    record,
  );
  agent.stdin.on("error", () => {});

  let killed = false;
  let terminal: DriverFinished | null = null;
  async function sweepAgent() {
    if (!agentPid) return;
    if (killed || agent.exitCode !== null || agent.signalCode !== null) killAgentProcesses(agentPid);
    else await stopAgent(agentPid, TERM_GRACE_MS);
  }

  function perform(output: DriverOutput) {
    switch (output.kind) {
      case "emit": {
        const seq = log.event(output.event, new Date());
        if (output.replyTo !== undefined) {
          replies.get(output.replyTo)?.({ ok: true, seq });
          replies.delete(output.replyTo);
        }
        return;
      }
      case "reportError":
        replies.get(output.replyTo)?.({ ok: false, error: output.error });
        replies.delete(output.replyTo);
        return;
      case "acp.request":
        return acp.request(output.request, output.method, output.params);
      case "acp.notify":
        return acp.notify(output.method, output.params);
      case "acp.permissionReply":
        return acp.respond(output.request, { outcome: output.optionId === null ? { outcome: "cancelled" } : { outcome: "selected", optionId: output.optionId } });
      case "killAgent":
        killed = true;
        if (agentPid) killAgentProcesses(agentPid);
        return;
      case "end":
        terminal = output.event;
        return;
    }
  }

  function dispatch(next: DriverInput) {
    if (terminal) {
      if (next.kind === "report") replies.get(next.replyTo)?.({ ok: false, error: "The turn has ended." });
      return;
    }
    const step = driverStep(state, next);
    state = step.state;
    for (const output of step.out) perform(output);
    if (terminal) return done(terminal);
    const over = logOverLimit(log);
    if (over) dispatch({ kind: "limit", reason: over });
  }

  const ticker = setInterval(() => dispatch({ kind: "tick", now: Date.now() }), TICK_MS);
  const watchdog = setInterval(() => {
    if (!limits || !agentPid) return;
    const tasks = agentTasks(agentPid);
    if (tasks >= limits.nproc * 0.9) dispatch({ kind: "limit", reason: `the agent ran ${tasks} tasks, near its limit of ${limits.nproc}` });
  }, TASK_POLL_MS);
  const controls = new ControlInbox(paths.control);
  const poller = setInterval(() => {
    for (const message of controls.poll(Date.now(), (name, error) => dispatch({ kind: "control.rejected", name, error }))) dispatch({ kind: "control", message, now: Date.now() });
  }, CONTROL_POLL_MS);

  dispatch({ kind: "boot", input, profile, mcp: { name: "factory", command: "node", args: [run.reportMcp], env: [{ name: REPORT_SOCKET_ENV, value: paths.socket }, { name: CHECKOUT_ENV, value: input.cwd }, ...screenshotsEnv] }, now: Date.now() });

  const last = await finished;
  clearInterval(ticker);
  clearInterval(watchdog);
  clearInterval(poller);
  for (const reply of replies.values()) reply({ ok: false, error: "The turn has ended." });
  await reports.close();
  await sweepAgent();
  log.event(last, new Date());
  log.close();
}

const logOverLimit = (log: LogWriter) =>
  log.lastSeq >= TURN_LIMITS.logLines
    ? `the turn wrote ${log.lastSeq} log lines, its limit`
    : log.bytes >= TURN_LIMITS.logBytes
      ? `the turn wrote ${log.bytes} log bytes, past its limit of ${TURN_LIMITS.logBytes}`
      : null;

const withProcessLimits = (command: readonly string[], limits: AgentLimits) => ["prlimit", ...prlimitArgs(limits), "--", ...command];

/**
 * base.sh installs the browser there. Its version check calls Google, which the job's egress blocks. Chrome's own sandbox needs
 * user namespaces, which Ubuntu denies inside a container. agent-browser turns it off by itself only in Docker.
 */
const BROWSER_ENV = { AGENT_BROWSER_EXECUTABLE_PATH: "/usr/local/bin/chrome-headless-shell", AGENT_BROWSER_NO_VERSION_CHECK: "1", AGENT_BROWSER_ARGS: "--no-sandbox" } as const;

export function agentEnv(profile: HarnessProfile, input: TurnInput, user: AgentUser | null, creds: string): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: user?.home ?? process.env.HOME ?? "/root",
    LANG: process.env.LANG ?? "C.UTF-8",
    ...BROWSER_ENV,
    ...profile.env(creds),
  };
  if (user) Object.assign(env, { USER: user.name, LOGNAME: user.name, SHELL: "/bin/bash" });
  Object.assign(env, credentialEnv(profile, input.auth));
  if (input.model && profile.model.via === "env") env[profile.model.name] = input.model;
  return env;
}

/** Codex refuses to start when CODEX_HOME is missing, so the dir exists for an api_key turn too. */
export function writeCredentials(creds: string, profile: HarnessProfile, input: TurnInput, user: AgentUser | null): void {
  const { loginFile } = profile.credentials;
  if (loginFile === null) return;
  ensureDriverOnlyDir(dirname(creds));
  if (lstatSync(creds, { throwIfNoEntry: false })?.isDirectory() === false) unlinkSync(creds);
  mkdirSync(creds, { recursive: true, mode: 0o700 });
  chmodSync(creds, 0o700);
  if (user) chownSync(creds, user.uid, user.gid);
  const login = input.auth.kind === "file" ? { file: loginFile, text: input.auth.text } : null;
  refillAsAgent(creds, login, user);
}

function ensureDriverOnlyDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o755 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || stat.mode & 0o022) throw new Error(`${dir} must be a directory of the driver's own that no one else can write`);
}

function refillAsAgent(creds: string, login: { file: string; text: string } | null, user: AgentUser | null): void {
  const filled = spawnSync("sh", ["-c", REFILL_CREDS, "sh", creds, login?.file ?? ""], {
    input: login?.text ?? "",
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    ...(user ? { uid: user.uid, gid: user.gid } : {}),
  });
  if (filled.status !== 0) throw new Error(`writing ${creds} failed: ${filled.error?.message ?? filled.stderr.toString().trim()}`);
}

const REFILL_CREDS = `set -eu
chmod -R u+rwX "$1" 2>/dev/null || true
find "$1" -mindepth 1 -delete
[ -n "$2" ] || exit 0
umask 077
mkdir -p "$(dirname "$1/$2")"
set -C
cat > "$1/$2"`;

function credentialEnv<K extends TurnAuth["kind"]>(profile: HarnessProfile, auth: AuthOf<K>): Readonly<Record<string, string>> {
  const envOf = profile.credentials.env[auth.kind] as ((auth: AuthOf<K>) => Readonly<Record<string, string>>) | undefined;
  return envOf ? envOf(auth) : {};
}

/** A file that doesn't parse yet is retried until the grace runs out, then dropped. */
class ControlInbox {
  private readonly seen = new Set<string>();
  private readonly firstSeen = new Map<string, number>();

  constructor(private readonly dir: string) {}

  poll(now: number, onDrop: (id: string, error: string) => void): ControlMessage[] {
    let names: string[];
    try {
      names = readdirSync(this.dir).filter((name) => name.endsWith(".json")).sort();
    } catch {
      return [];
    }
    const ready: ControlMessage[] = [];
    for (const name of names) {
      if (this.seen.has(name)) continue;
      const parsed = readControl(`${this.dir}/${name}`);
      if (parsed?.success) {
        this.seen.add(name);
        ready.push(parsed.data);
        continue;
      }
      const first = this.firstSeen.get(name) ?? now;
      this.firstSeen.set(name, first);
      if (now - first >= CONTROL_PARSE_GRACE_MS) {
        this.seen.add(name);
        onDrop(name, parsed ? "invalid control message" : "unreadable control file");
      }
    }
    return ready;
  }
}

function readControl(path: string) {
  try {
    return ControlMessage.safeParse(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    return null;
  }
}
