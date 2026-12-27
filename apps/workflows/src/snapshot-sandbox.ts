import type { ProvisionHash, RecipeHash, RepoFullName, SandboxGroupId, SnapshotId } from "@factory/core";
import { type Queryable, readyBaseSnapshot, readyWarmSnapshot, retireBaseSnapshot, retireWarmSnapshot } from "@factory/db";
import type { CreateSandbox, SandboxClient, SandboxInfo } from "@factory/sandbox";
import { classify } from "./failure";

export interface SnapshotSandboxDeps {
  db: Queryable;
  sandboxes: Pick<SandboxClient, "create" | "getSnapshot">;
  groupId: SandboxGroupId;
  provisionHash: ProvisionHash;
  log: (msg: string, fields?: Record<string, unknown>) => void;
}

/** The repo and pinned recipe whose warm snapshot a sandbox may start from; null starts from the base. */
export type WarmFor = { repo: RepoFullName; recipeHash: RecipeHash } | null;

const BASE_SNAPSHOTS_TRIED = 3;

/** A ready row a sandbox can start from, and how to retire it once the sandbox host no longer has its snapshot. */
interface Candidate {
  kind: "warm" | "base";
  id: string;
  snapshotId: SnapshotId;
  retire(): Promise<boolean>;
}

export type FromSnapshot = { kind: "created"; sandbox: SandboxInfo; from: Candidate["kind"]; snapshotId: SnapshotId } | { kind: "no_snapshot" };

/**
 * The repo's newest ready warm snapshot for the pinned recipe on the current base, else the ready base snapshot. Jobs
 * still run setup, so a warm image only makes it faster and never decides what the job sees.
 */
export async function readySnapshot(deps: SnapshotSandboxDeps, warm: WarmFor): Promise<Candidate | null> {
  return (warm ? await readyWarm(deps, warm) : null) ?? (await readyBase(deps));
}

async function readyWarm({ db, provisionHash, groupId }: SnapshotSandboxDeps, warm: NonNullable<WarmFor>): Promise<Candidate | null> {
  const row = await readyWarmSnapshot(db, { ...warm, provisionHash, groupId });
  return row ? { kind: "warm", id: row.id, snapshotId: row.snapshotId, retire: () => retireWarmSnapshot(db, row.id) } : null;
}

async function readyBase({ db, provisionHash, groupId }: SnapshotSandboxDeps): Promise<Candidate | null> {
  const row = await readyBaseSnapshot(db, provisionHash, groupId);
  return row ? { kind: "base", id: row.id, snapshotId: row.snapshotId, retire: () => retireBaseSnapshot(db, row.id) } : null;
}

/**
 * Tries the warm snapshot once, then the base up to three times. A snapshot the sandbox host no longer has retires its row, so a gone
 * warm snapshot falls through to the base without spending the base's tries.
 */
export async function createFromReadySnapshot(deps: SnapshotSandboxDeps, spec: Omit<CreateSandbox, "groupId" | "source">, warm: WarmFor = null): Promise<FromSnapshot> {
  const warmCandidate = warm ? await readyWarm(deps, warm) : null;
  if (warmCandidate) {
    const made = await createFrom(deps, warmCandidate, spec);
    if (made.kind === "created") return { ...made, from: "warm", snapshotId: warmCandidate.snapshotId };
  }
  for (let tried = 0; tried < BASE_SNAPSHOTS_TRIED; tried++) {
    const candidate = await readyBase(deps);
    if (!candidate) break;
    const made = await createFrom(deps, candidate, spec);
    if (made.kind === "created") return { ...made, from: "base", snapshotId: candidate.snapshotId };
  }
  return { kind: "no_snapshot" };
}

async function createFrom(deps: SnapshotSandboxDeps, candidate: Candidate, spec: Omit<CreateSandbox, "groupId" | "source">): Promise<{ kind: "created"; sandbox: SandboxInfo } | { kind: "snapshot_gone" }> {
  try {
    return { kind: "created", sandbox: await deps.sandboxes.create({ ...spec, groupId: deps.groupId, source: { kind: "snapshot", snapshotId: candidate.snapshotId } }) };
  } catch (error) {
    if (classify(error).kind === "transient") throw error;
    const found = await deps.sandboxes.getSnapshot(deps.groupId, candidate.snapshotId);
    if (found?.status === "available") throw error;
    if (found?.status === "creating") throw new Error(`ready ${candidate.kind} snapshot ${candidate.id} points at ${candidate.snapshotId}, which is still creating: ${String(error)}`);
    const retired = await candidate.retire();
    deps.log(`the ready ${candidate.kind} snapshot is unusable`, { buildId: candidate.id, snapshotId: candidate.snapshotId, snapshotStatus: found?.status ?? "not found", retired, error: String(error) });
    return { kind: "snapshot_gone" };
  }
}
