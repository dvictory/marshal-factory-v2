import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";

const SOCKET = "factory-docker.socket";
const SERVICE = "factory-docker.service";
const STOP_TIMEOUT_MS = 20_000;

/**
 * A container's processes run as uids of their own, which a sweep of the agent's uid misses, so systemd ends them with
 * the unit base.sh runs Docker in. The socket stops first, or a client could start Docker again meanwhile; once it is
 * back, the next client starts Docker with the images it had. A container sandbox has no such unit.
 */
export function stopContainers(): void {
  if (process.getuid?.() !== 0 || !existsSync(`/etc/systemd/system/${SERVICE}`)) return;
  for (const args of [["stop", SOCKET, SERVICE], ["start", SOCKET]]) {
    const done = spawnSync("systemctl", args, { encoding: "utf8", timeout: STOP_TIMEOUT_MS });
    if (done.status !== 0) process.stderr.write(`systemctl ${args.join(" ")} failed: ${done.error?.message ?? done.stderr.trim()}\n`);
  }
}
