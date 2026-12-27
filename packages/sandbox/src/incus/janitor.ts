import type { Log } from "../snapshot-build";
import type { IncusSandboxes } from "./api";
import { isLive } from "./instances";

export interface Sweep {
  suspended: string[];
  expired: string[];
  snapshotsDeleted: string[];
}

export interface JanitorDeps {
  sandboxes: Pick<IncusSandboxes, "sandboxes" | "occupied" | "markActive" | "suspendIdle" | "terminate" | "expiredSnapshots" | "snapshots">;
  clock?: () => Date;
  log: Log;
}

/**
 * Incus keeps an instance until someone acts on it, so idle timeouts, lifetimes and snapshot expiry are enforced here, once
 * a minute from the worker. While the worker is down nobody follows a turn's driver, so a driver looks idle although it
 * runs. For that reason no sandbox is stopped as idle before this janitor has itself watched for that long.
 */
export function janitor({ sandboxes, clock = () => new Date(), log }: JanitorDeps): () => Promise<Sweep> {
  const watchingSince = clock();

  return async () => {
    const sweep: Sweep = { suspended: [], expired: [], snapshotsDeleted: [] };
    const attempt = async (what: string, id: string, work: () => Promise<boolean | void>, done: string[]) => {
      try {
        if ((await work()) !== false) done.push(id);
      } catch (error) {
        log(`could not ${what}`, { id, error: error instanceof Error ? error.message : String(error) });
      }
    };

    const [all, occupied] = await Promise.all([sandboxes.sandboxes(), sandboxes.occupied()]);
    const now = clock();
    for (const sandbox of all) {
      if (sandbox.expiresAt && sandbox.expiresAt <= now) {
        await attempt("terminate an expired sandbox", sandbox.id, () => sandboxes.terminate(sandbox.id), sweep.expired);
        continue;
      }
      if (!isLive(sandbox, now)) continue;
      if (occupied.has(sandbox.id)) {
        await attempt("record a sandbox's use", sandbox.id, () => sandboxes.markActive(sandbox.id), []);
        continue;
      }
      const idleSince = new Date(now.getTime() - sandbox.idleSeconds * 1_000);
      if (sandbox.activeAt > idleSince || watchingSince > idleSince) continue;
      await attempt("suspend an idle sandbox", sandbox.id, () => sandboxes.suspendIdle(sandbox.id, idleSince), sweep.suspended);
    }
    for (const snapshot of await sandboxes.expiredSnapshots(now)) {
      await attempt("delete an expired snapshot", snapshot.id, () => sandboxes.snapshots.delete({ sandboxGroupId: snapshot.groupId, snapshotId: snapshot.id }), sweep.snapshotsDeleted);
    }
    return sweep;
  };
}
