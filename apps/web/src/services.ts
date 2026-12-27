import { type BoardCard, boardCard, localFactoryRequested, type TaskStarter } from "@factory/core";
import { createDatabase, type Database, listBoard, pgTasks, type SealingKeys, sandboxTurns, sealingKeysFrom } from "@factory/db";
import { createLens, LENS_LIMITS, type Lens, type LensOptions, loadLensScript } from "@factory/driver/lens";
import { incusSandboxes, localSandboxRoot } from "@factory/sandbox";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type pg from "pg";
import { localLens } from "./lens/local-lens";
import { lensReads, type LensReads } from "./lens/reads";
import { BOARD_TIMING } from "./live/board-stream";
import { createHub, type JobHub } from "./live/hub";
import { sharedRead, type SharedRead } from "./live/shared-read";
import { LLM_LIMITS, type LlmProxyDeps, noOpenCalls } from "./llm/proxy";

/** Below checkHealth's outer deadline, so the driver retires a stalled connection before the probe gives up on it. */
export const DRIVER_TIMEOUT_MS = 1_500;

function databaseUrl(): string {
  const value = process.env.DATABASE_URL;
  if (!value) throw new Error("DATABASE_URL is not set");
  return value;
}

export const serverKey = (): string | null => process.env.ANTHROPIC_API_KEY || null;

// Next loads this module once per bundle layer (pages, route handlers, server actions) in one process. Each copy
// would open its own pool and LISTEN connection, so both live on globalThis and stay one per process.
const shared = globalThis as typeof globalThis & { factoryDatabase?: Database; factoryHub?: JobHub; factoryBoard?: SharedRead<BoardCard[]> };

/** No dashboard read or write should take this long; the timeout frees the pool slot of one that does. */
export const WEB_STATEMENT_TIMEOUT_MS = 15_000;

export function db(): Database {
  shared.factoryDatabase ??= createDatabase(databaseUrl(), 5, { statementTimeoutMs: WEB_STATEMENT_TIMEOUT_MS });
  return shared.factoryDatabase;
}

export function hub(): JobHub {
  shared.factoryHub ??= createHub(databaseUrl());
  return shared.factoryHub;
}

/** The board every live board stream of this process follows: one read per change, fanned out to each admitted tab. */
export function liveBoard(): SharedRead<BoardCard[]> {
  shared.factoryBoard ??= sharedRead(async () => (await listBoard(db().db)).map((row) => boardCard(row)), (wake) => hub().onAny(wake), { coalesceMs: BOARD_TIMING.coalesceMs, maxAgeMs: BOARD_TIMING.pollMs });
  return shared.factoryBoard;
}

export const tasks = (): Promise<TaskStarter> => Promise.resolve(pgTasks(db().db));

let sandboxLens: Lens | undefined;

/** `next start` runs in apps/web, and a bundled module has no stable import.meta.url. */
export function lensDist(cwd = process.cwd()): string {
  const candidates = [join(cwd, "packages/driver/dist"), join(cwd, "../../packages/driver/dist")];
  const found = candidates.find((dir) => existsSync(join(dir, "lens.mjs")));
  if (!found) throw new Error(`lens.mjs is in none of ${candidates.join(", ")}; run bun run build:driver`);
  return found;
}

/** Locally the sandboxes are the local worker's directories, so the Lens reads them there instead of on the sandbox host. */
export async function lens(): Promise<Lens> {
  const opts: LensOptions = { clock: () => new Date(), script: () => loadLensScript(lensDist()) };
  sandboxLens ??= localFactoryRequested(process.env) ? localLens(localSandboxRoot(process.env), opts) : createLens(incusSandboxes(process.env, sandboxTurns(db())), opts);
  return sandboxLens;
}

const sharedReads = globalThis as typeof globalThis & { factoryLensReads?: LensReads };

export function reads(): LensReads {
  sharedReads.factoryLensReads ??= lensReads({ now: Date.now, cacheMs: LENS_LIMITS.cacheMs, concurrent: LENS_LIMITS.concurrent });
  return sharedReads.factoryLensReads;
}

export const sealingKey = (): SealingKeys => sealingKeysFrom(process.env);

// pg reads query_timeout per query (lib/client.js) and destroys the client on release, but @types/pg leaves it off QueryConfig.
const PING: pg.QueryConfig & { query_timeout: number } = { text: "select 1", query_timeout: DRIVER_TIMEOUT_MS };

export const pingDatabase = (pool: pg.Pool) => pool.query(PING);

let llm: LlmProxyDeps | undefined;

export function llmProxyDeps(): LlmProxyDeps {
  llm ??= {
    db: db().db,
    key: sealingKey(),
    anthropicKey: serverKey(),
    upstream: "https://api.anthropic.com",
    fetch,
    limits: LLM_LIMITS,
    clock: () => new Date(),
    newId: randomUUID,
    log: (msg, fields = {}) => console.error(JSON.stringify({ level: "info", component: "llm", msg, ...fields })),
    openCalls: noOpenCalls(),
  };
  return llm;
}
