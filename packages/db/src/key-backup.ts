import { actorOf } from "@factory/core";
import { keyBackupConfirmed } from "@factory/events";
import { eq } from "drizzle-orm";
import type { Db, Queryable } from "./pool";
import { streamHead } from "./read";
import { events, users } from "./schema";
import { insertEvents } from "./store";
import { accountStream } from "./streams";

const KEY = "key_backup.confirmed";

/** When the owner confirmed they saved FACTORY_ENCRYPTION_KEY off the host; null before. */
export async function keyBackupConfirmedAt(db: Queryable): Promise<Date | null> {
  const [row] = await db.select({ at: events.createdAt }).from(events).where(eq(events.idempotencyKey, KEY));
  return row?.at ?? null;
}

/**
 * Records the owner's confirmation once per factory, on their own `account:<id>` stream. A second press, from any request,
 * finds the first and writes nothing. The user's row lock keeps the stream head still, as identity links expect.
 */
export async function confirmKeyBackup(db: Db, userId: string, requestId: string): Promise<"confirmed" | "already"> {
  return db.transaction(async (tx) => {
    const [user] = await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for("update");
    if (!user) throw new Error(`no user ${userId} to confirm the key backup`);
    // A rebound owner confirming again would otherwise collide with the first owner's key on another stream.
    if (await keyBackupConfirmedAt(tx)) return "already";
    const stream = accountStream(userId);
    const payload = { by: actorOf(userId), request_id: requestId };
    const [logged] = await insertEvents(tx, stream, [{ type: keyBackupConfirmed, source: "web", payload, idempotencyKey: KEY }], { expectedVersion: await streamHead(tx, stream) });
    return logged?.inserted ? "confirmed" : "already";
  });
}
