import { CommandId, TurnId } from "@factory/core";
import { spawn } from "node:child_process";
import { closeSync, existsSync, fchmodSync, openSync, readFileSync, readSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  AgentPid,
  ChangeSetRefused,
  CREDS_ROOT,
  DRIVER_PROTOCOL,
  FOLLOW_EXIT,
  type ReapResult,
  rootOfBundle,
  secretValuesOf,
  spentAuth,
  START_WAIT_MS,
  type StartResult,
  StoredTurnInput,
  TurnInput,
  type TurnPaths,
  turnPaths,
} from "../protocol";
import { collectChanges, containsBase } from "./changes";
import { readScreenshots, ScreenshotNames } from "./screenshots";
import { execCommand, parseExecCommand, stopCommand } from "./exec-command";
import { agentOf } from "./lens";
import { claimTurn, ownerState, selfOwner } from "./claim";
import { installFactorySkill } from "./factory-skill";
import { HARNESS_PROFILES, type HarnessProfile, SESSION_META } from "./harness";
import { follow } from "./follow";
import { LogWriter } from "./log";
import { Secrets } from "./secrets";
import { stopContainers } from "./containers";
import { killUidProcesses, stopAgent, stopGroup } from "./processes";
import { type AgentUser, runDriver } from "./shell";

const driverPath = process.argv[1] as string;
const root = rootOfBundle(driverPath);
const [command, turnArg, ...flags] = process.argv.slice(2);

const flag = (name: string) => {
  const at = flags.indexOf(name);
  const value = at === -1 ? undefined : flags[at + 1];
  if (value === undefined || !/^\d+$/.test(value)) throw new Error(`missing or invalid ${name}`);
  return Number(value);
};

function readInput(paths: TurnPaths): StoredTurnInput | "missing" | { invalid: string } {
  let raw: string;
  try {
    raw = readFileSync(paths.input, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    throw error;
  }
  const input = StoredTurnInput.safeParse(JSON.parse(raw));
  return input.success ? input.data : { invalid: input.error.message.slice(0, 1_000) };
}

/** Takes the credential out of `input.json` before the agent starts, so no later turn in this sandbox can read it. */
function takeInput(paths: TurnPaths): TurnInput {
  const stored = readInput(paths);
  if (stored === "missing" || "invalid" in stored) throw new Error(`input.json is ${stored === "missing" ? "missing" : "invalid"} after the claim`);
  if (stored.auth.kind === "spent") throw new Error("input.json no longer holds the turn's credential");
  const input = TurnInput.parse(stored);
  spendInput(paths, input);
  return input;
}

function spendInput(paths: TurnPaths, input: StoredTurnInput): void {
  if (input.auth.kind === "spent") return;
  const draft = `${paths.input}.${process.pid}`;
  writeFileSync(draft, JSON.stringify({ ...input, auth: spentAuth(input.auth) }), { mode: 0o600 });
  renameSync(draft, paths.input);
}

/** For a driver that died between its claim and its spend; the turn is over, so a failure here must not stop the reap. */
function spendQuietly(paths: TurnPaths): void {
  try {
    const input = readInput(paths);
    if (input !== "missing" && !("invalid" in input)) spendInput(paths, input);
  } catch (error) {
    process.stderr.write(`spending ${paths.input} failed: ${error instanceof Error ? error.message : String(error)}\n`);
  }
}

const HEAD_TYPE = /^\{"v":1,"seq":\d+,"at":"[^"]*","type":"([a-z_.]+)"/;

function endsWithTerminal(log: string): boolean {
  if (!existsSync(log)) return false;
  const size = statSync(log).size;
  const length = Math.min(size, 256 * 1024);
  const tail = Buffer.alloc(length);
  const fd = openSync(log, "r");
  try {
    readSync(fd, tail, 0, length, size - length);
  } finally {
    closeSync(fd);
  }
  const text = tail.toString("latin1");
  const complete = text.slice(0, text.lastIndexOf("\n"));
  return HEAD_TYPE.exec(complete.slice(complete.lastIndexOf("\n") + 1))?.[1] === "driver.finished";
}

/** Only root signals another uid, and only a sandbox has the agent user; a run anywhere else leaves every process alone. */
function killEscapedProcesses(): void {
  if (process.getuid?.() !== 0) return;
  let uid: number;
  try {
    uid = agentOf(process.env)?.uid ?? 0;
  } catch {
    return;
  }
  if (uid !== 0) killUidProcesses(uid);
}

async function start(paths: TurnPaths): Promise<StartResult> {
  const input = readInput(paths);
  if (input === "missing") return { kind: "no_input" };
  if ("invalid" in input) return { kind: "protocol_mismatch", detail: input.invalid };
  const owner = ownerState(paths);
  if (owner.kind !== "absent" && owner.owner.protocol !== DRIVER_PROTOCOL) return { kind: "protocol_mismatch", detail: `owner speaks protocol ${owner.owner.protocol}` };
  if (owner.kind === "alive") return { kind: "running", pid: owner.owner.pid };
  if (owner.kind === "dead") return endsWithTerminal(paths.log) ? { kind: "finished" } : { kind: "lost" };

  killEscapedProcesses();
  stopContainers();
  const err = openSync(paths.err, "a", 0o600);
  fchmodSync(err, 0o600);
  const child = spawn(process.execPath, [driverPath, "run", paths.dir.slice(paths.dir.lastIndexOf("/") + 1)], { detached: true, stdio: ["ignore", err, err] });
  closeSync(err);
  child.unref();
  const until = Date.now() + START_WAIT_MS;
  while (Date.now() < until) {
    const now = ownerState(paths);
    if (now.kind !== "absent") return now.owner.pid === child.pid ? { kind: "started", pid: now.owner.pid } : { kind: "running", pid: now.owner.pid };
    await sleep(50);
  }
  return { kind: "start_failed", detail: new Secrets(process.env, secretValuesOf(input)).tail(errOf(paths.err), 2_000) };
}

const errOf = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : "");

async function run(paths: TurnPaths): Promise<void> {
  installFactorySkill(root);
  if (claimTurn(paths, selfOwner(new Date())) === "taken") return;
  const input = takeInput(paths);
  const profile = { ...harnessProfile(input), sessionMeta: SESSION_META[input.harness](root, existsSync) };
  await runDriver({
    paths,
    input: { ...input, cwd: workspaceOf(input) },
    log: LogWriter.open(paths.log, new Secrets(process.env, secretValuesOf(input))),
    profile,
    credsRoot: process.env.FACTORY_CREDS_ROOT ?? CREDS_ROOT,
    reportMcp: `${dirname(driverPath)}/report-mcp.mjs`,
    user: agentUser(profile),
    record: process.env.FACTORY_ACP_RECORD === "1",
  });
}

const inWorkspaceRoot = (path: string) => {
  const workspace = process.env.FACTORY_WORKSPACE_ROOT;
  return workspace ? path.replace(/^\/workspace/, workspace) : path;
};

const workspaceOf = (input: StoredTurnInput) => inWorkspaceRoot(input.cwd);

const agentUser = (profile: HarnessProfile) => (profile.user === null ? null : lookupUser(profile.user));

function changes(paths: TurnPaths, baseSha: string | undefined) {
  if (!baseSha || !/^[0-9a-f]{40}$/.test(baseSha)) throw new Error("changes needs the base sha");
  const input = readInput(paths);
  if (input === "missing" || "invalid" in input) throw new Error(`input.json is ${input === "missing" ? "missing" : "invalid"}`);
  const workspace = workspaceOf(input);
  const user = agentUser(harnessProfile(input));
  let set: ReturnType<typeof collectChanges>;
  try {
    set = collectChanges(workspace, user, baseSha, {
      maxFiles: flag("--max-files"),
      maxBytes: flag("--max-bytes"),
      maxFileBytes: flag("--max-file-bytes"),
    });
  } catch (error) {
    if (error instanceof ChangeSetRefused) return { refused: error.message.slice(0, 2_000) };
    throw error;
  }
  const draft = `${paths.changes}.${process.pid}`;
  writeFileSync(draft, JSON.stringify(set), { mode: 0o600 });
  renameSync(draft, paths.changes);
  return { files: set.files.length, truncated: set.truncated, contains_base: containsBase(workspace, user, baseSha) };
}

function screenshots(paths: TurnPaths, turn: TurnId, names: readonly string[]) {
  const claimed = ScreenshotNames.parse(names);
  const input = readInput(paths);
  if (input === "missing" || "invalid" in input) throw new Error(`input.json is ${input === "missing" ? "missing" : "invalid"}`);
  const readout = readScreenshots(workspaceOf(input), turn, claimed, agentUser(harnessProfile(input)));
  const draft = `${paths.screenshots}.${process.pid}`;
  writeFileSync(draft, JSON.stringify(readout), { mode: 0o600 });
  renameSync(draft, paths.screenshots);
}

/** Test and local-sandbox overrides; production sets none. */
function harnessProfile(input: StoredTurnInput): HarnessProfile {
  const command = process.env.FACTORY_AGENT_COMMAND;
  const user = process.env.FACTORY_AGENT_USER;
  const cancelGrace = process.env.FACTORY_CANCEL_GRACE_MS;
  return {
    ...HARNESS_PROFILES[input.harness],
    ...(command ? { command: JSON.parse(command) as string[] } : {}),
    ...(user === undefined ? {} : { user: user === "" ? null : user }),
    ...(cancelGrace ? { cancelGraceMs: Number(cancelGrace) } : {}),
  };
}

function lookupUser(name: string): AgentUser {
  const line = readFileSync("/etc/passwd", "utf8")
    .split("\n")
    .find((entry) => entry.startsWith(`${name}:`));
  const [, , uid, gid, , home] = line?.split(":") ?? [];
  if (!uid || !gid || !home) throw new Error(`user ${name} is not in /etc/passwd`);
  return { name, uid: Number(uid), gid: Number(gid), home };
}

const REAP_GRACE_MS = 5_000;

async function reap(paths: TurnPaths): Promise<ReapResult> {
  const agent = existsSync(paths.agentPid) ? AgentPid.parse(JSON.parse(readFileSync(paths.agentPid, "utf8"))) : null;
  const owner = ownerState(paths);
  const [stopped, driver] = await Promise.all([agent ? stopAgent(agent, REAP_GRACE_MS) : null, stopGroup(owner.kind === "alive" ? owner.owner.pid : null, REAP_GRACE_MS)]);
  stopContainers();
  spendQuietly(paths);
  return { agent: stopped?.group ?? "absent", driver, strays: stopped?.strays ?? 0 };
}

async function print(lines: string): Promise<void> {
  if (!process.stdout.write(lines)) await new Promise((resolve) => process.stdout.once("drain", resolve));
}

async function main(): Promise<void> {
  if (command === "exec-command") {
    const parsed = parseExecCommand(process.argv.slice(3));
    process.exitCode = await execCommand({ ...parsed, workspace: inWorkspaceRoot(parsed.workspace) }, agentOf(process.env), join(root, "commands"));
    return;
  }
  if (command === "stop-command") {
    process.exitCode = await stopCommand(CommandId.parse(turnArg), agentOf(process.env), join(root, "commands"));
    return;
  }
  const turn = TurnId.parse(turnArg);
  const paths = turnPaths(root, turn);
  switch (command) {
    case "start":
      return void (await print(`${JSON.stringify(await start(paths))}\n`));
    case "run":
      return run(paths);
    case "follow": {
      const end = await follow(paths, { after: flag("--after"), maxMs: flag("--max-ms") }, print);
      process.exitCode = FOLLOW_EXIT[end];
      return;
    }
    case "reap":
      return void (await print(`${JSON.stringify(await reap(paths))}\n`));
    case "changes":
      return void (await print(`${JSON.stringify(changes(paths, flags[0]))}\n`));
    case "screenshots":
      return screenshots(paths, turn, flags);
    default:
      process.stderr.write("usage: driver.mjs start|run|follow|reap|changes|screenshots <turn> [--after <seq> --max-ms <ms>] [<base sha> --max-files <n> --max-bytes <n> --max-file-bytes <n>] [<name.png>...] | exec-command <id> <workspace> <base64 text> | stop-command <id>\n");
      process.exitCode = 2;
  }
}

await main();
