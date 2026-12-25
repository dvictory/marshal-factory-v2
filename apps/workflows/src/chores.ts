import { type Database, sandboxTurns } from "@factory/db";
import { incusSandboxes, janitor } from "@factory/sandbox";

const log = (msg: string, fields: Record<string, unknown> = {}) => console.info(JSON.stringify({ level: "info", component: "janitor", msg, ...fields }));

/** What the worker does for the sandbox host beside the queue: idle timeouts, lifetimes and snapshot expiry. */
export function sandboxChores(database: Database, env: Record<string, string | undefined>): () => Promise<void> {
  const sweep = janitor({ sandboxes: incusSandboxes(env, sandboxTurns(database)), log });
  return async () => {
    const swept = await sweep();
    if (swept.suspended.length + swept.expired.length + swept.snapshotsDeleted.length > 0) log("swept", { ...swept });
  };
}
