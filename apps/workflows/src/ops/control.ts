import { type ControlId, controlIdOf, TurnId } from "@factory/core";
import { type Db, loadTurnProgress } from "@factory/db";
import { type ControlMessage, driverHost, type DriverHostOptions, FACTORY_ROOT, turnPaths } from "@factory/driver/host";
import { TEXT_MAX } from "@factory/events";
import { createHash } from "node:crypto";
import type { SandboxClient } from "@factory/sandbox";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import type { TaskContext } from "../queue/registry";

const waitMs = z.number().int().positive().max(600_000).default(300_000);
export const ControlInput = z.discriminatedUnion("action", [
  z.strictObject({ turn: TurnId, action: z.enum(["kill_driver", "stop", "interrupt"]), requestId: z.string().min(1).max(200).optional(), waitMs }),
  z.strictObject({ turn: TurnId, action: z.literal("steer"), message: z.string().min(1).max(TEXT_MAX), requestId: z.string().min(1).max(200).optional(), waitMs }),
]);

export type ControlRequest = { input: z.infer<typeof ControlInput>; key: string };

/** Every attempt of a run carries its id, so each keys its control file the same. */
export function controlRequest(ctx: Pick<TaskContext, "runId">, raw: unknown): ControlRequest {
  const input = ControlInput.parse(raw);
  return { input, key: `${input.turn}:${input.requestId ?? ctx.runId}` };
}

const THIRTEEN_DIGIT_MS = { from: 1_000_000_000_000, span: 9_000_000_000_000 } as const;

const timeFromKey = (key: string) => new Date(THIRTEEN_DIGIT_MS.from + (createHash("sha256").update(key).digest().readUIntBE(0, 6) % THIRTEEN_DIGIT_MS.span));

export function opsControlId(kind: "steer" | "interrupt", key: string): ControlId {
  return controlIdOf(kind, timeFromKey(key), key);
}

const POLL_MS = 250;

export async function controlTurn(deps: { db: Db; sandboxes: SandboxClient; driver: DriverHostOptions }, { input, key }: ControlRequest) {
  const p = await loadTurnProgress(deps.db, input.turn);
  if (p.sandbox.state !== "attached" || p.turn.life.phase !== "running") throw new Error(`turn ${input.turn} is not running in a sandbox`);
  const { sandboxId } = p.sandbox;
  const runner = async () =>
    (await deps.sandboxes.exec(sandboxId, "ps -o pid,stat,args --no-headers -u runner 2>/dev/null || true")).stdout.split("\n").filter(Boolean);

  const before = await runner();
  let acted: string;
  if (input.action === "kill_driver") {
    const owner = turnPaths(deps.driver.root ?? FACTORY_ROOT, input.turn).owner;
    acted = (await deps.sandboxes.execOrThrow(sandboxId, `pid=$(grep -o '"pid":[0-9]*' '${owner}' | cut -d: -f2); kill -KILL "$pid"; echo "$pid"`)).trim();
  } else {
    acted = input.action === "stop" ? `ops-stop-${Date.now()}` : opsControlId(input.action, key);
    const message: ControlMessage =
      input.action === "stop"
        ? { type: "stop", control_id: acted, reason: "job_stopped" }
        : input.action === "steer"
          ? { type: "steer", control_id: acted, message: input.message }
          : { type: "cancel", control_id: acted };
    await driverHost(deps.sandboxes, sandboxId, deps.driver).control(input.turn, message);
  }

  const started = Date.now();
  const seen: { what: "driver.finished" | "turn.ended"; afterMs: number; runner: string[] }[] = [];
  let outcome: string | null = null;
  while (Date.now() - started < input.waitMs && !outcome) {
    const now = await loadTurnProgress(deps.db, input.turn);
    if (now.turn.finished && !seen.some((s) => s.what === "driver.finished")) seen.push({ what: "driver.finished", afterMs: Date.now() - started, runner: await runner() });
    if (now.turn.life.phase === "ended") {
      outcome = now.turn.life.outcome;
      seen.push({ what: "turn.ended", afterMs: Date.now() - started, runner: await runner() });
    } else await sleep(POLL_MS);
  }
  return { turn: input.turn, sandboxId, action: input.action, acted, writtenAt: new Date(started).toISOString(), runnerBefore: before, seen, outcome };
}
