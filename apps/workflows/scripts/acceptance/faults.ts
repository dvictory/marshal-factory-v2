import { SandboxId } from "@factory/core";
import { cancelTaskRun, type Db, loadTaskRun, type TaskRunRow } from "@factory/db";
import type { SandboxClient } from "@factory/sandbox";

export interface Faults {
  cancelRun(runId: string): Promise<void>;
  restartWeb(): Promise<void>;
  terminateSandbox(sandboxId: string): Promise<void>;
  runAttempts(runId: string): Promise<number>;
  runStatus(runId: string): Promise<string>;
  sandboxStatus(sandboxId: string): Promise<string>;
}

export interface RunControl {
  cancel(runId: string): Promise<unknown>;
  load(runId: string): Promise<Pick<TaskRunRow, "attempts" | "state"> | null>;
}

export const queueControl = (db: Db): RunControl => ({ cancel: (runId) => cancelTaskRun(db, runId), load: (runId) => loadTaskRun(db, runId) });

type Env = Record<string, string | undefined>;

/** Runs one command on the factory's host and rejects when it fails. */
export type HostCommand = (argv: readonly string[]) => Promise<void>;

export interface HostFaultsDeps {
  env: Env;
  runs: RunControl;
  sandboxes: SandboxClient;
  command: HostCommand;
}

const runFaults = (runs: RunControl) => {
  const loaded = async (runId: string) => {
    const run = await runs.load(runId);
    if (!run) throw new Error(`no run ${runId}`);
    return run;
  };
  return {
    cancelRun: async (runId: string) => void (await runs.cancel(runId)),
    runAttempts: async (runId: string) => (await loaded(runId)).attempts,
    runStatus: async (runId: string) => (await loaded(runId)).state,
  };
};

const UNIT = /^[A-Za-z0-9@_.-]+$/;

export function hostFaults({ env, runs, sandboxes, command }: HostFaultsDeps): Faults {
  const unit = env.FACTORY_WEB_UNIT || "factory-web.service";
  if (!UNIT.test(unit)) throw new Error(`FACTORY_WEB_UNIT is not a systemd unit name: ${unit}`);
  return {
    ...runFaults(runs),
    restartWeb: () => command(["systemctl", "restart", unit]),
    terminateSandbox: (sandboxId) => sandboxes.terminate(SandboxId.parse(sandboxId)),
    sandboxStatus: async (sandboxId) => (await sandboxes.get(SandboxId.parse(sandboxId))).status,
  };
}

export const spawnCommand: HostCommand = async (argv) => {
  const child = Bun.spawn([...argv], { stdin: "ignore", stdout: "ignore", stderr: "pipe" });
  const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  if (code !== 0) throw new Error(`${argv.join(" ")} exited ${code}: ${stderr.trim()}`);
};

const notLocal = (what: string) => () => Promise.reject(new Error(`${what} needs a live run; the local factory has no systemd unit or Incus sandbox to hit`));

/** The local factory has the same queue; its dashboard and sandboxes are plain processes and directories. */
export const localFaults = (runs: RunControl): Faults => ({
  ...runFaults(runs),
  restartWeb: notLocal("restartWeb"),
  terminateSandbox: notLocal("terminateSandbox"),
  sandboxStatus: notLocal("sandboxStatus"),
});
