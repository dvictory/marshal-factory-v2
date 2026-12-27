import { LONG_TASKS } from "@factory/core";
import type { ClaimLimits } from "@factory/db";
import { DEFAULT_MAX_SANDBOXES } from "@factory/sandbox";

type Env = Record<string, string | undefined>;

export const DEFAULT_MAX_WORKERS = 12;
const MAX_WORKERS_LIMIT = 200;

function count(env: Env, name: string, fallback: number): number {
  const raw = env[name];
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_WORKERS_LIMIT) throw new Error(`${name} must be a whole number from 1 to ${MAX_WORKERS_LIMIT}, not ${JSON.stringify(raw)}`);
  return value;
}

/**
 * `FACTORY_MAX_WORKERS` runs may execute at once. A quarter of the slots stay free of long tasks, so agent turns cannot
 * keep the reactor waiting, and long tasks never outnumber the sandboxes they would each need.
 */
export function claimLimits(env: Env): ClaimLimits {
  const running = count(env, "FACTORY_MAX_WORKERS", DEFAULT_MAX_WORKERS);
  const reserved = running > 1 ? Math.max(1, Math.floor(running / 4)) : 0;
  return { running, long: Math.min(running - reserved, count(env, "FACTORY_MAX_SANDBOXES", DEFAULT_MAX_SANDBOXES)), longTasks: LONG_TASKS };
}
