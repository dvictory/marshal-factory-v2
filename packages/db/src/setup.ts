import { eq } from "drizzle-orm";
import { baseSnapshotPhase, type SetupFacts } from "@factory/core";
import { newestBaseSnapshotOverview } from "./base-snapshots";
import { listConnections } from "./connections";
import { storedGitHubApp, webhookSecret } from "./github-app";
import type { Queryable } from "./pool";
import { listRepos } from "./repos";
import { keyBackupConfirmedAt } from "./key-backup";
import { sourceConfig } from "./source-connections";
import { jobs, passkeys } from "./schema";
import type { SealingKeys } from "./sealed";

export async function loadSetupFacts(db: Queryable, keys: SealingKeys, serverKey: boolean, userId: string): Promise<SetupFacts> {
  const [app, secret, connections, overview, repos, job, passkey, linear, slack, keyBackup] = await Promise.all([
    storedGitHubApp(db),
    webhookSecret(db, keys),
    listConnections(db),
    newestBaseSnapshotOverview(db),
    listRepos(db),
    db.select({ id: jobs.id }).from(jobs).limit(1),
    db.select({ id: passkeys.id }).from(passkeys).where(eq(passkeys.userId, userId)).limit(1),
    sourceConfig(db, "linear"),
    sourceConfig(db, "slack"),
    keyBackupConfirmedAt(db),
  ]);
  return {
    passkey: passkey.length > 0,
    keyBackedUp: keyBackup !== null,
    gitHubApp: app !== null,
    webhookReady: secret !== null,
    providerConnected: connections.length > 0,
    serverKey,
    baseSnapshot: baseSnapshotPhase(overview?.state ?? null),
    enabledRepo: repos.some((repo) => repo.enabled),
    anyJob: job.length > 0,
    linear: linear?.state ?? "none",
    slack: slack?.state ?? "none",
  };
}
