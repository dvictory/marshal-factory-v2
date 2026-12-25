import type { SandboxGroupId, SandboxId, SnapshotId } from "@factory/core";
import type { CreateSandbox, NetworkPolicy, SandboxClient, SandboxInfo } from "./client";

/** A build's row is leased to one run: the run heartbeats it, and any write through a lease it lost fails. */
export interface BuildLease<Id extends string = string> {
  id: Id;
  owner: string;
}

export const BUILD_LEASE = { heartbeatMs: 30_000, pollMs: 15_000, staleMs: 3 * 60_000 };

export type Log = (msg: string, fields?: Record<string, unknown>) => void;

const BUILDER_TIMEOUT_SECONDS = 3_600;

export const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The row writes a builder makes under its lease; base and warm snapshots each keep their rows in their own table. */
export interface LeasedBuildStore<Id extends string, Ready> {
  heartbeat(lease: BuildLease<Id>): Promise<"held" | "lost">;
  recordSandbox(lease: BuildLease<Id>, sandbox: { id: SandboxId; groupId: SandboxGroupId }): Promise<void>;
  markReady(lease: BuildLease<Id>, snapshotId: SnapshotId): Promise<Ready>;
  /** Settles a build that threw: marks its row failed, or releases the row when the error means there was nothing to build from. */
  settleFailed(lease: BuildLease<Id>, error: unknown): Promise<void>;
}

/** A builder sandbox is named after its row, so an abandoned build's sandbox is found and terminated by the row's id. */
export async function terminateBuilder(sandboxes: Pick<SandboxClient, "listFirstPage" | "terminate">, buildId: string, log: Log): Promise<void> {
  try {
    for (const sandbox of await sandboxes.listFirstPage({ name: buildId })) {
      if (sandbox.status !== "terminated") await sandboxes.terminate(sandbox.id);
    }
  } catch (error) {
    log("could not terminate an abandoned builder sandbox", { buildId, error: message(error) });
  }
}

function keepLease<Id extends string>(store: Pick<LeasedBuildStore<Id, unknown>, "heartbeat">, lease: BuildLease<Id>, label: string, heartbeatMs: number, log: Log) {
  const lost = new AbortController();
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const beat = async () => {
    const at = new Date();
    try {
      if ((await store.heartbeat(lease)) === "lost") return lost.abort(new Error(`snapshot build ${lease.id} lost its lease`));
      log(`${label} at=${at.toISOString()}`, { buildId: lease.id });
    } catch (error) {
      log("snapshot build heartbeat failed", { buildId: lease.id, error: message(error) });
    }
    if (!stopped) timer = setTimeout(beat, heartbeatMs);
  };
  timer = setTimeout(beat, heartbeatMs);
  const stop = () => {
    stopped = true;
    clearTimeout(timer);
  };
  return { signal: lost.signal, stop };
}

/** What a builder sandbox is created with; the recipe's `create` adds the group and what it starts from. */
export type BuilderSpec = Omit<CreateSandbox, "groupId" | "source">;

export interface SnapshotRecipe<T> {
  create(spec: BuilderSpec): Promise<SandboxInfo>;
  egress: NetworkPolicy;
  /** The snapshot's label on the sandbox host. */
  snapshotName: string;
  /** Starts each heartbeat's log line, such as `base_snapshot.heartbeat hash=<hash>`. */
  heartbeatLabel: string;
  /** Everything the snapshot should hold, done in the running builder. It throws once `signal` reports the lease lost. */
  prepare(sandboxId: SandboxId, signal: AbortSignal): Promise<T>;
}

export interface LeasedBuildDeps<Id extends string, Ready> {
  sandboxes: SandboxClient;
  store: LeasedBuildStore<Id, Ready>;
  groupId: SandboxGroupId;
  log: Log;
  heartbeatMs: number;
}

/**
 * Builds one snapshot under a held lease: a builder sandbox named after the row, the recipe's preparation, a snapshot that
 * never expires, and the row marked ready, or settled by the store with the error. The builder is terminated on every path.
 */
export async function buildUnderLease<Id extends string, Ready, T>(deps: LeasedBuildDeps<Id, Ready>, lease: BuildLease<Id>, recipe: SnapshotRecipe<T>): Promise<{ snapshot: Ready; sandboxId: SandboxId; prepared: T }> {
  const { sandboxes, store, groupId, log } = deps;
  const buildId = lease.id;
  const held = keepLease(store, lease, recipe.heartbeatLabel, deps.heartbeatMs, log);
  log("snapshot build started", { buildId, label: recipe.heartbeatLabel, sandboxGroupId: groupId });
  let sandboxId: SandboxId | undefined;
  try {
    const sandbox = await recipe.create({ name: buildId, networkPolicy: recipe.egress, timeoutSeconds: BUILDER_TIMEOUT_SECONDS });
    sandboxId = sandbox.id;
    await store.recordSandbox(lease, sandbox);
    await sandboxes.waitUntilRunning(sandbox.id);
    held.signal.throwIfAborted();
    const prepared = await recipe.prepare(sandbox.id, held.signal);
    held.signal.throwIfAborted();
    const captured = await sandboxes.snapshot(sandbox.id, { name: recipe.snapshotName, ttlSeconds: 0 });
    const snapshot = await store.markReady(lease, captured.id);
    log("snapshot ready", { buildId, snapshotId: captured.id, sizeBytes: captured.sizeBytes });
    return { snapshot, sandboxId: sandbox.id, prepared };
  } catch (error) {
    await store.settleFailed(lease, error).catch((storeError: unknown) => log("could not settle the failed build", { buildId, error: message(storeError) }));
    throw error;
  } finally {
    held.stop();
    if (sandboxId) {
      const id = sandboxId;
      await sandboxes.terminate(id).catch((error: unknown) => log("could not terminate the builder sandbox", { buildId, sandboxId: id, error: message(error) }));
    }
  }
}

/**
 * The first ready row whose snapshot the sandbox host still reports available. A snapshot it answers 404 for, or reports failed,
 * retires its row and the next is tried; one still creating means a row was marked ready too early, which throws.
 */
export async function usableReady<R extends { id: string; snapshotId: SnapshotId }>(
  sandboxes: Pick<SandboxClient, "getSnapshot">,
  groupId: SandboxGroupId,
  rows: { find: () => Promise<R | null>; retire: (id: R["id"]) => Promise<boolean> },
  log: Log,
): Promise<R | null> {
  for (let existing = await rows.find(); existing; existing = await rows.find()) {
    const found = await sandboxes.getSnapshot(groupId, existing.snapshotId);
    if (found?.status === "available") return existing;
    if (found?.status === "creating") throw new Error(`ready snapshot build ${existing.id} points at ${existing.snapshotId}, which is still creating`);
    const retired = await rows.retire(existing.id);
    log("ready snapshot is gone", { buildId: existing.id, snapshotId: existing.snapshotId, snapshotStatus: found?.status ?? "not found", retired });
  }
  return null;
}
