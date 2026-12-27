import type { Database } from "./pool";

/**
 * Runs `work` while holding a Postgres advisory lock, so one caller at a time gets through over every process on this
 * database. The lock belongs to a session outside any transaction: work that takes a minute then holds back no snapshot,
 * and a process that dies gives the lock up with its connection.
 */
export async function exclusively<T>({ pool }: Pick<Database, "pool">, key: string, work: () => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let unlocked = false;
  try {
    await client.query("select pg_advisory_lock(hashtext($1))", [key]);
    try {
      return await work();
    } finally {
      await client.query("select pg_advisory_unlock(hashtext($1))", [key]);
      unlocked = true;
    }
  } finally {
    // A session that may still hold the lock is closed instead of going back to the pool with it.
    client.release(!unlocked);
  }
}

/** Held around every change to the number of live sandboxes, so the worker's attempts and the dashboard's Lens share one hard cap. */
export const sandboxTurns = (database: Pick<Database, "pool">) => <T>(work: () => Promise<T>) => exclusively(database, "factory:live-sandboxes", work);
