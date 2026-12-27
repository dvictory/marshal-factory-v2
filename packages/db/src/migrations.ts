import { sql } from "drizzle-orm";
import { setTimeout as sleep } from "node:timers/promises";
import type pg from "pg";
import journal from "../drizzle/meta/_journal.json";
import type { Queryable } from "./pool";

const UNDEFINED_TABLE = "42P01";
const UNDEFINED_SCHEMA = "3F000";

export async function migrationCount(db: Queryable): Promise<number> {
  const { rows } = await db.execute<{ n: number }>(sql`select count(*)::int as n from drizzle.__drizzle_migrations`);
  return rows[0]?.n ?? 0;
}

const newestShipped = journal.entries[journal.entries.length - 1];

export class SchemaBehind extends Error {
  constructor(tag: string) {
    super(`the database has not applied migration ${tag} yet; the web unit runs db:migrate before it starts`);
    this.name = "SchemaBehind";
  }
}

/** True once the database has applied the newest migration this build ships. A newer database is current too: migrations are additive. */
export async function schemaCurrent(pool: pg.Pool): Promise<boolean> {
  if (!newestShipped) return true;
  try {
    const { rows } = await pool.query<{ newest: string | null }>("select max(created_at) as newest from drizzle.__drizzle_migrations");
    return rows[0]?.newest != null && Number(rows[0].newest) >= newestShipped.when;
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === UNDEFINED_TABLE || code === UNDEFINED_SCHEMA) return false;
    throw error;
  }
}

/**
 * Waits up to `waitMs` for the schema this build expects, then throws SchemaBehind so the task fails and the queue retries it.
 * It never migrates: only the web unit does, before it starts.
 */
export async function awaitSchema(pool: pg.Pool, { waitMs = 30_000, everyMs = 2_000 }: { waitMs?: number; everyMs?: number } = {}): Promise<void> {
  const deadline = Date.now() + waitMs;
  while (!(await schemaCurrent(pool))) {
    if (Date.now() >= deadline) throw new SchemaBehind(newestShipped?.tag ?? "");
    await sleep(Math.min(everyMs, Math.max(0, deadline - Date.now())));
  }
}
