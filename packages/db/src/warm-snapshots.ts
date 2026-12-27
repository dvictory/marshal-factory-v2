import {
  type ProvisionHash,
  type Recipe,
  type RecipeHash,
  type RepoFullName,
  type SandboxGroupId,
  type SandboxId,
  type SnapshotBuildStatus,
  type SnapshotId,
  WarmKey,
  type WarmKeyParts,
  warmKeyText,
  WarmSnapshotBuildId,
  type WarmSnapshotState,
  warmSnapshotState,
} from "@factory/core";
import { and, desc, eq, inArray, isNotNull, isNull, ne, sql } from "drizzle-orm";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";
import { createHash, randomUUID } from "node:crypto";
import { type BaseSnapshotBuild, LeaseLost } from "./base-snapshots";
import type { Queryable } from "./pool";
import { recipes, repoRecipes, repos, warmSnapshots } from "./schema";

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** The digest `repo_recipes.warm_files` holds for core's `warmFileLines`. */
export const warmFilesDigest = (lines: readonly string[]): string => sha256(lines.join("\n"));

export const warmKeyFor = (parts: WarmKeyParts): WarmKey => WarmKey.parse(sha256(warmKeyText(parts)));

/** What a repo's warm snapshot is built from: the latest read of main, when it found a recipe. */
export interface WarmTarget {
  repo: RepoFullName;
  mainSha: string;
  recipeHash: RecipeHash;
  recipe: Recipe;
  warmFiles: string;
}

const TARGET_COLUMNS = { repo: repoRecipes.repo, mainSha: repoRecipes.mainSha, recipeHash: recipes.hash, recipe: recipes.recipe, warmFiles: repoRecipes.warmFiles };
type TargetRow = { repo: RepoFullName; mainSha: string; recipeHash: RecipeHash; recipe: Recipe; warmFiles: string | null };
const targetOf = (row: TargetRow): WarmTarget | null => (row.warmFiles === null ? null : { ...row, warmFiles: row.warmFiles });

/** Null when the repo has no recipe, or its read predates warm keys. */
export async function loadWarmTarget(db: Queryable, repo: RepoFullName): Promise<WarmTarget | null> {
  const [row] = await db.select(TARGET_COLUMNS).from(repoRecipes).innerJoin(recipes, eq(recipes.hash, repoRecipes.recipeHash)).where(eq(repoRecipes.repo, repo));
  return row ? targetOf(row) : null;
}

/** Every enabled repo with a warm target, by name. */
export async function warmTargets(db: Queryable): Promise<WarmTarget[]> {
  const rows = await db
    .select(TARGET_COLUMNS)
    .from(repoRecipes)
    .innerJoin(recipes, eq(recipes.hash, repoRecipes.recipeHash))
    .innerJoin(repos, eq(repos.fullName, repoRecipes.repo))
    .where(and(eq(repos.enabled, true), isNotNull(repoRecipes.warmFiles)))
    .orderBy(repoRecipes.repo);
  return rows.flatMap((row) => targetOf(row) ?? []);
}

interface BuildBase {
  id: WarmSnapshotBuildId;
  repo: RepoFullName;
  warmKey: WarmKey;
  recipeHash: RecipeHash;
  provisionHash: ProvisionHash;
  mainSha: string;
  sandboxId: SandboxId | null;
  sandboxGroupId: SandboxGroupId;
  startedAt: Date;
}

export type WarmSnapshotBuild =
  | (BuildBase & { status: "building"; leaseOwner: string; heartbeatAt: Date })
  | (BuildBase & { status: "ready"; snapshotId: SnapshotId; finishedAt: Date })
  | (BuildBase & { status: "failed"; error: string; finishedAt: Date })
  | (BuildBase & { status: "gone"; snapshotId: SnapshotId; finishedAt: Date; retiredAt: Date; deletedAt: Date | null });

export type ReadyWarmSnapshot = Extract<WarmSnapshotBuild, { status: "ready" }>;

const ERROR_MAX = 4_000;

type Row = typeof warmSnapshots.$inferSelect;

function toBuild(row: Row): WarmSnapshotBuild {
  const base: BuildBase = {
    id: row.id,
    repo: row.repo,
    warmKey: row.warmKey,
    recipeHash: row.recipeHash,
    provisionHash: row.provisionHash,
    mainSha: row.mainSha,
    sandboxId: row.sandboxId,
    sandboxGroupId: row.sandboxGroupId,
    startedAt: row.startedAt,
  };
  switch (row.status) {
    case "building":
      if (row.leaseOwner === null || !row.heartbeatAt) throw new Error(`warm snapshot ${row.id} is building without a lease`);
      return { ...base, status: "building", leaseOwner: row.leaseOwner, heartbeatAt: row.heartbeatAt };
    case "ready":
      if (!row.snapshotId || !row.finishedAt) throw new Error(`warm snapshot ${row.id} is ready without a snapshot`);
      return { ...base, status: "ready", snapshotId: row.snapshotId, finishedAt: row.finishedAt };
    case "failed":
      if (row.error === null || !row.finishedAt) throw new Error(`warm snapshot ${row.id} failed without an error`);
      return { ...base, status: "failed", error: row.error, finishedAt: row.finishedAt };
    case "gone":
      if (!row.snapshotId || !row.finishedAt || !row.retiredAt) throw new Error(`warm snapshot ${row.id} is gone without its snapshot`);
      return { ...base, status: "gone", snapshotId: row.snapshotId, finishedAt: row.finishedAt, retiredAt: row.retiredAt, deletedAt: row.deletedAt };
  }
}

const asReady = (row: Row | undefined): ReadyWarmSnapshot | null => {
  const build = row ? toBuild(row) : null;
  return build?.status === "ready" ? build : null;
};

export async function getWarmSnapshotBuild(db: Queryable, id: WarmSnapshotBuildId): Promise<WarmSnapshotBuild | null> {
  const [row] = await db.select().from(warmSnapshots).where(eq(warmSnapshots.id, id));
  return row ? toBuild(row) : null;
}

/** A build's identity: the repo, what the snapshot holds, and the group the sandbox host restores it in. */
export interface WarmBuildScope {
  repo: RepoFullName;
  warmKey: WarmKey;
  groupId: SandboxGroupId;
}

export async function readyWarmSnapshotForKey(db: Queryable, scope: WarmBuildScope): Promise<ReadyWarmSnapshot | null> {
  const [row] = await db
    .select()
    .from(warmSnapshots)
    .where(and(eq(warmSnapshots.repo, scope.repo), eq(warmSnapshots.warmKey, scope.warmKey), eq(warmSnapshots.sandboxGroupId, scope.groupId), eq(warmSnapshots.status, "ready")))
    .orderBy(desc(warmSnapshots.finishedAt))
    .limit(1);
  return asReady(row);
}

/** What a job sandbox may start from: the newest ready warm snapshot of the attempt's pinned recipe on the current base. */
export interface WarmUse {
  repo: RepoFullName;
  recipeHash: RecipeHash;
  provisionHash: ProvisionHash;
  groupId: SandboxGroupId;
}

/**
 * The newest ready row, not the one for main's current key: a lockfile changed since it was built only makes the job's own
 * setup do more, so a stale image is slower, never wrong.
 */
export async function readyWarmSnapshot(db: Queryable, use: WarmUse): Promise<ReadyWarmSnapshot | null> {
  const [row] = await db
    .select()
    .from(warmSnapshots)
    .where(
      and(
        eq(warmSnapshots.repo, use.repo),
        eq(warmSnapshots.recipeHash, use.recipeHash),
        eq(warmSnapshots.provisionHash, use.provisionHash),
        eq(warmSnapshots.sandboxGroupId, use.groupId),
        eq(warmSnapshots.status, "ready"),
      ),
    )
    .orderBy(desc(warmSnapshots.finishedAt))
    .limit(1);
  return asReady(row);
}

const newestFirst = [desc(warmSnapshots.startedAt), desc(warmSnapshots.id)];

export async function warmSnapshotStatuses(db: Queryable, scope: WarmBuildScope): Promise<SnapshotBuildStatus[]> {
  const rows = await db
    .select({ status: warmSnapshots.status })
    .from(warmSnapshots)
    .where(and(eq(warmSnapshots.repo, scope.repo), eq(warmSnapshots.warmKey, scope.warmKey), eq(warmSnapshots.sandboxGroupId, scope.groupId)))
    .orderBy(...newestFirst);
  return rows.map((row) => row.status);
}

/** The base the dashboard takes jobs to start from, as the base snapshot card does: the newest base snapshot build's. */
export type CurrentBase = Pick<BaseSnapshotBuild, "provisionHash" | "sandboxGroupId">;

/** What /repos shows for a repo: its newest build, and the ready snapshot jobs start from when that is another row. */
export interface WarmSnapshotOverview {
  repo: RepoFullName;
  newest: WarmSnapshotBuild;
  /** The newest ready snapshot on the current base, which jobs start from. */
  ready: ReadyWarmSnapshot | null;
  /** With none ready on the current base, the newest ready one built on another base, which jobs never start from. */
  stale: ReadyWarmSnapshot | null;
  /** What /repos and /health both show for the repo. */
  state: WarmSnapshotState;
}

export async function warmSnapshotOverviews(db: Queryable, base: CurrentBase | null): Promise<WarmSnapshotOverview[]> {
  const onBase = (row: Row) => row.provisionHash === base?.provisionHash && row.sandboxGroupId === base.sandboxGroupId;
  const onBaseFirst = base?.sandboxGroupId ? [desc(sql`${warmSnapshots.provisionHash} = ${base.provisionHash} and ${warmSnapshots.sandboxGroupId} = ${base.sandboxGroupId}`)] : [];
  const newest = await db.selectDistinctOn([warmSnapshots.repo]).from(warmSnapshots).orderBy(warmSnapshots.repo, ...newestFirst);
  const ready = await db
    .selectDistinctOn([warmSnapshots.repo])
    .from(warmSnapshots)
    .where(eq(warmSnapshots.status, "ready"))
    .orderBy(warmSnapshots.repo, ...onBaseFirst, desc(warmSnapshots.finishedAt));
  return newest.map((row) => {
    const shown = ready.find((r) => r.repo === row.repo);
    const onCurrent = shown && onBase(shown) ? asReady(shown) : null;
    const stale = shown && !onBase(shown) ? asReady(shown) : null;
    return { repo: row.repo, newest: toBuild(row), ready: onCurrent, stale, state: warmSnapshotState({ newest: row.status, ready: onCurrent !== null, stale: stale !== null }) };
  });
}

export interface WarmBuildLease {
  id: WarmSnapshotBuildId;
  owner: string;
}

export type WarmBuildClaim =
  | { kind: "claimed"; lease: WarmBuildLease; adopted: boolean }
  | { kind: "busy"; build: Extract<WarmSnapshotBuild, { status: "building" }> }
  | { kind: "settled" };

/** What a claimed build records about itself; the key's other inputs are the base and the group. */
export interface WarmBuildPlan extends WarmBuildScope {
  recipeHash: RecipeHash;
  provisionHash: ProvisionHash;
  mainSha: string;
}

const buildingFor = (repo: RepoFullName, groupId: SandboxGroupId) => and(eq(warmSnapshots.repo, repo), eq(warmSnapshots.sandboxGroupId, groupId), eq(warmSnapshots.status, "building"));

/**
 * Takes the repo's one building slot in the group, unless the key already has a ready row; `rebuild` builds again over it.
 * A run that finds its own lease adopts it, as a retried base build does.
 */
export async function claimWarmSnapshotBuild(db: Queryable, plan: WarmBuildPlan, owner: string, { rebuild }: { rebuild: boolean }): Promise<WarmBuildClaim> {
  const id = WarmSnapshotBuildId.parse(`warm_${randomUUID()}`);
  const { repo, warmKey, groupId } = plan;
  const readyExists = sql`exists (select 1 from warm_snapshots where repo = ${repo} and warm_key = ${warmKey} and sandbox_group_id = ${groupId} and status = 'ready')`;
  const inserted = await db.transaction(async (tx) => {
    const { rows } = await tx.execute(sql`
      insert into warm_snapshots (id, repo, warm_key, recipe_hash, provision_hash, main_sha, sandbox_group_id, lease_owner, heartbeat_at)
      select ${id}, ${repo}, ${warmKey}, ${plan.recipeHash}, ${plan.provisionHash}, ${plan.mainSha}, ${groupId}, ${owner}, now()
      where ${rebuild} or not ${readyExists}
      on conflict (repo, sandbox_group_id) where status = 'building' do nothing
      returning id`);
    if (rows.length === 0) return false;
    if (rebuild) return true;
    // As for a base build: a key that turned ready while this insert waited is only visible to a new statement.
    const { rows: raced } = await tx.execute(sql`delete from warm_snapshots where id = ${id} and ${readyExists} returning id`);
    return raced.length === 0;
  });
  if (inserted) return { kind: "claimed", lease: { id, owner }, adopted: false };
  const [held] = await db.select().from(warmSnapshots).where(buildingFor(repo, groupId));
  const build = held ? toBuild(held) : null;
  if (build?.status !== "building") return { kind: "settled" };
  if (build.leaseOwner === owner) {
    const lease = { id: build.id, owner };
    return (await heartbeatWarmSnapshotBuild(db, lease)) === "held" ? { kind: "claimed", lease, adopted: true } : { kind: "settled" };
  }
  return { kind: "busy", build };
}

const leased = (lease: WarmBuildLease) => and(eq(warmSnapshots.id, lease.id), eq(warmSnapshots.status, "building"), eq(warmSnapshots.leaseOwner, lease.owner));

export async function heartbeatWarmSnapshotBuild(db: Queryable, lease: WarmBuildLease): Promise<"held" | "lost"> {
  const rows = await db.update(warmSnapshots).set({ heartbeatAt: sql`now()` }).where(leased(lease)).returning({ id: warmSnapshots.id });
  return rows.length === 1 ? "held" : "lost";
}

const abandoned = (staleMs: number) => ({ status: "failed" as const, error: `abandoned stale: no heartbeat for ${staleMs} ms`, finishedAt: sql`now()` });
const staleSince = (staleMs: number) => sql`${warmSnapshots.heartbeatAt} < now() - make_interval(secs => ${staleMs / 1_000})`;

export async function abandonStaleWarmSnapshotBuild(db: Queryable, repo: RepoFullName, groupId: SandboxGroupId, staleMs: number): Promise<WarmSnapshotBuild | null> {
  const [row] = await db
    .update(warmSnapshots)
    .set(abandoned(staleMs))
    .where(and(buildingFor(repo, groupId), staleSince(staleMs)))
    .returning();
  return row ? toBuild(row) : null;
}

export async function abandonStaleWarmSnapshotBuilds(db: Queryable, staleMs: number): Promise<WarmSnapshotBuildId[]> {
  const rows = await db
    .update(warmSnapshots)
    .set(abandoned(staleMs))
    .where(and(eq(warmSnapshots.status, "building"), staleSince(staleMs)))
    .returning({ id: warmSnapshots.id });
  return rows.map((row) => row.id);
}

async function writeLeased(db: Queryable, lease: WarmBuildLease, set: PgUpdateSetSource<typeof warmSnapshots>): Promise<WarmSnapshotBuild> {
  const [row] = await db.update(warmSnapshots).set(set).where(leased(lease)).returning();
  if (!row) throw new LeaseLost(lease.id);
  return toBuild(row);
}

export async function recordWarmBuilderSandbox(db: Queryable, lease: WarmBuildLease, sandbox: { id: SandboxId }): Promise<void> {
  await writeLeased(db, lease, { sandboxId: sandbox.id });
}

export async function markWarmSnapshotReady(db: Queryable, lease: WarmBuildLease, snapshotId: SnapshotId): Promise<ReadyWarmSnapshot> {
  const build = await writeLeased(db, lease, { status: "ready", snapshotId, finishedAt: sql`now()` });
  if (build.status !== "ready") throw new Error(`warm snapshot build ${lease.id} is ${build.status}`);
  return build;
}

/** Deletes a building row whose build never had a base to start from, so it does not count as a failure of the key. */
export async function releaseWarmSnapshotBuild(db: Queryable, lease: WarmBuildLease): Promise<void> {
  const rows = await db.delete(warmSnapshots).where(leased(lease)).returning({ id: warmSnapshots.id });
  if (rows.length === 0) throw new LeaseLost(lease.id);
}

export async function markWarmSnapshotFailed(db: Queryable, lease: WarmBuildLease, error: string): Promise<void> {
  await writeLeased(db, lease, { status: "failed", error: error.slice(0, ERROR_MAX), finishedAt: sql`now()` });
}

/** False when the row was no longer ready, for example because another run retired it first. */
export async function retireWarmSnapshot(db: Queryable, id: WarmSnapshotBuildId): Promise<boolean> {
  const rows = await db
    .update(warmSnapshots)
    .set({ status: "gone", retiredAt: sql`now()` })
    .where(and(eq(warmSnapshots.id, id), eq(warmSnapshots.status, "ready")))
    .returning({ id: warmSnapshots.id });
  return rows.length === 1;
}

/** A retired snapshot the sandbox host still has to delete. */
export interface UndeletedWarmSnapshot {
  id: WarmSnapshotBuildId;
  snapshotId: SnapshotId;
  groupId: SandboxGroupId;
}

const undeleted = { id: warmSnapshots.id, snapshotId: warmSnapshots.snapshotId, groupId: warmSnapshots.sandboxGroupId };
const asUndeleted = (rows: { id: WarmSnapshotBuildId; snapshotId: SnapshotId | null; groupId: SandboxGroupId }[]): UndeletedWarmSnapshot[] =>
  rows.flatMap((row) => (row.snapshotId ? [{ id: row.id, snapshotId: row.snapshotId, groupId: row.groupId }] : []));

/** Retires every other ready row of the repo once `kept` is ready, and returns their snapshots for deletion. */
export async function retireOtherWarmSnapshots(db: Queryable, kept: ReadyWarmSnapshot): Promise<UndeletedWarmSnapshot[]> {
  const rows = await db
    .update(warmSnapshots)
    .set({ status: "gone", retiredAt: sql`now()` })
    .where(and(eq(warmSnapshots.repo, kept.repo), eq(warmSnapshots.status, "ready"), ne(warmSnapshots.id, kept.id)))
    .returning(undeleted);
  return asUndeleted(rows);
}

/** Oldest first, so a delete the sandbox host keeps refusing does not hold back the rest for long. */
export async function undeletedWarmSnapshots(db: Queryable, limit: number): Promise<UndeletedWarmSnapshot[]> {
  const rows = await db
    .select(undeleted)
    .from(warmSnapshots)
    .where(and(eq(warmSnapshots.status, "gone"), isNull(warmSnapshots.deletedAt)))
    .orderBy(warmSnapshots.retiredAt)
    .limit(limit);
  return asUndeleted(rows);
}

export async function markWarmSnapshotsDeleted(db: Queryable, ids: readonly WarmSnapshotBuildId[]): Promise<void> {
  if (ids.length === 0) return;
  await db
    .update(warmSnapshots)
    .set({ deletedAt: sql`now()` })
    .where(and(inArray(warmSnapshots.id, [...ids]), eq(warmSnapshots.status, "gone"), isNull(warmSnapshots.deletedAt)));
}
