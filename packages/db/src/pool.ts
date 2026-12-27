// Adapted from render-examples/software-factory (MIT, © 2026 Render Services, Inc.), app/db/pool.ts@21ce196
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "./schema";

export type Db = NodePgDatabase<typeof schema>;
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
/** Anything reads run on: the pool or an open transaction. */
export type Queryable = Db | Tx;

export interface Database {
  db: Db;
  pool: pg.Pool;
  end(): Promise<void>;
}

const XMIN_GATE_HOLD_MAX_MS = 30_000;

export interface PoolOptions {
  /** Cancels a statement that runs longer. Leave it unset where a statement may legitimately run long: migrations, rebuild, workflow tasks. */
  statementTimeoutMs?: number;
}

/**
 * JIT is off on every connection: the planner's cost estimates for the board's lateral joins pass `jit_above_cost`, and
 * compiling them took longer than running them. A startup option, so the server's own configuration stays as it is.
 */
export function createDatabase(connectionString: string, max = 5, { statementTimeoutMs }: PoolOptions = {}): Database {
  const pool = new pg.Pool({
    connectionString,
    max,
    connectionTimeoutMillis: 10_000,
    idle_in_transaction_session_timeout: XMIN_GATE_HOLD_MAX_MS,
    options: "-c jit=off",
    ...(statementTimeoutMs ? { statement_timeout: statementTimeoutMs } : {}),
  });
  pool.on("error", (error) => console.error(JSON.stringify({ level: "warn", msg: "idle database connection failed", error: error.message })));
  return { db: drizzle({ client: pool, schema }), pool, end: () => pool.end() };
}
