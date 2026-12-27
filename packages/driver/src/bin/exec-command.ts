import { CommandId, COMMAND_LIMITS } from "@factory/core";
import { spawn } from "node:child_process";
import { closeSync, lstatSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { constants } from "node:os";
import { stopContainers } from "./containers";
import { stopMarked } from "./processes";
import type { AgentUser } from "./shell";

export const KILL_GRACE_SECONDS = 5;
export const EXEC_REFUSED = { notADirectory: 2, asRoot: 3, alreadyRan: 4 } as const;
const STOP_FAILED = 1;
const DRAIN_MS = 1_000;
const SETTLE_MS = 1_000;

/** Root reads another uid's /proc/<pid>/environ only with CAP_SYS_PTRACE, which the container drops. */
function becomeAgentAndStop(id: CommandId, user: AgentUser | null, settleMs: number): Promise<boolean> {
  stopContainers();
  if (user && process.getuid?.() === 0) {
    process.setgroups?.([]);
    process.setgid?.(user.gid);
    process.setuid?.(user.uid);
  }
  return stopMarked(`FACTORY_COMMAND=${id}`, user?.uid ?? process.getuid?.() ?? -1, settleMs);
}

/** The agent's shell enters the workspace, so root never resolves a path the agent controls. */
const ENTER = 'cd -P -- "$1" || exit 2; exec bash -c "$2"';

export interface ExecCommand {
  id: CommandId;
  workspace: string;
  text: string;
  wallMs: number;
}

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** Only tests pass --wall-ms. */
export function parseExecCommand(argv: readonly string[]): ExecCommand {
  const [id, workspace, encoded, flag, wall] = argv;
  if (!workspace?.startsWith("/")) throw new Error("exec-command needs an absolute workspace");
  if (encoded === undefined || !BASE64.test(encoded)) throw new Error("exec-command needs the text in base64");
  if (flag !== undefined && (flag !== "--wall-ms" || !/^\d+$/.test(wall ?? ""))) throw new Error("exec-command takes only --wall-ms <n>");
  return { id: CommandId.parse(id), workspace, text: Buffer.from(encoded, "base64").toString("utf8"), wallMs: wall ? Number(wall) : COMMAND_LIMITS.wallMs };
}

export async function execCommand(command: ExecCommand, user: AgentUser | null, ran: string): Promise<number> {
  if ((user?.uid ?? process.getuid?.()) === 0) {
    process.stderr.write("exec-command never runs as root\n");
    return EXEC_REFUSED.asRoot;
  }
  if (!isDirectory(command.workspace)) {
    process.stderr.write(`the workspace ${command.workspace} is not a directory\n`);
    return EXEC_REFUSED.notADirectory;
  }
  if (!claimRun(ran, command.id)) {
    await becomeAgentAndStop(command.id, user, SETTLE_MS);
    process.stderr.write(`command ${command.id} already ran in this sandbox, and a command runs at most once; its processes are stopped\n`);
    return EXEC_REFUSED.alreadyRan;
  }
  const wall = String(command.wallMs / 1_000);
  const child = spawn("timeout", ["-k", String(KILL_GRACE_SECONDS), wall, "bash", "-c", ENTER, "exec-command", command.workspace, command.text], {
    cwd: "/",
    env: { PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin", HOME: user?.home ?? process.env.HOME ?? "/", FACTORY_COMMAND: command.id },
    stdio: ["ignore", "pipe", "pipe"],
    ...(user ? { uid: user.uid, gid: user.gid } : {}),
  });
  child.stdout.pipe(process.stdout, { end: false });
  child.stderr.pipe(process.stderr, { end: false });
  const code = await new Promise<number>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (exit, signal) => resolve(exit ?? 128 + (signal ? constants.signals[signal] : 0)));
  });
  await becomeAgentAndStop(command.id, user, 0);
  const drained = Promise.all([child.stdout, child.stderr].map((stream) => new Promise((done) => (stream.readableEnded ? done(null) : stream.once("end", done)))));
  await Promise.race([drained, new Promise((done) => setTimeout(done, DRAIN_MS).unref())]);
  child.stdout.destroy();
  child.stderr.destroy();
  return code;
}

export async function stopCommand(id: CommandId, user: AgentUser | null, ran: string): Promise<number> {
  claimRun(ran, id);
  if (await becomeAgentAndStop(id, user, SETTLE_MS)) return 0;
  process.stderr.write(`processes of command ${id} still run after SIGKILL\n`);
  return STOP_FAILED;
}

/** An exec the sandbox API repeats, such as a retried 503 while the stream opened, runs nothing. */
function claimRun(ran: string, id: CommandId): boolean {
  mkdirSync(ran, { recursive: true, mode: 0o700 });
  try {
    closeSync(openSync(join(ran, id), "wx", 0o600));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
}

function isDirectory(path: string): boolean {
  try {
    return lstatSync(path).isDirectory();
  } catch {
    return false;
  }
}

