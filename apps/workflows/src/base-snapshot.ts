import { schemaWaitMs } from "@factory/core";
import { awaitSchema, baseSnapshotStore, createDatabase } from "@factory/db";
import { buildBaseSnapshot, incusConfig } from "@factory/sandbox";
import { sandboxClient } from "./services";

type Env = Record<string, string | undefined>;

export async function runBuildBaseSnapshot(owner: string, env: Env = process.env) {
  if (!env.DATABASE_URL) throw new Error("buildBaseSnapshot needs DATABASE_URL in the environment");
  const { groupId } = incusConfig(env);
  const database = createDatabase(env.DATABASE_URL, 3);
  const sandboxes = sandboxClient(database, env);
  try {
    await awaitSchema(database.pool, { waitMs: schemaWaitMs("buildBaseSnapshot") });
    const result = await buildBaseSnapshot({ sandboxes, store: baseSnapshotStore(database), groupId, owner });
    const { id, provisionHash, snapshotId, sandboxGroupId } = result.snapshot;
    return { outcome: result.outcome, buildId: id, provisionHash, snapshotId, sandboxGroupId, ...(result.outcome === "built" ? { versions: result.versions } : {}) };
  } finally {
    await database.end();
  }
}
