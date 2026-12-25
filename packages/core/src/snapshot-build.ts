import { z } from "zod";
import { matchesAny } from "./globs";
import type { BaseSnapshotBuildId, ProvisionHash, RepoFullName, SandboxGroupId } from "./ids";
import { type Recipe, type RecipeHash, warmKeyOf } from "./recipe";

export type SnapshotBuildStatus = "building" | "ready" | "failed" | "gone";

export const SNAPSHOT_BUILD_MAX_FAILURES = 3;

export type SnapshotBuildState =
  | { kind: "ready" }
  | { kind: "building" }
  | { kind: "missing"; failures: number }
  | { kind: "exhausted"; failures: number };

export function snapshotBuildState(newestFirst: readonly SnapshotBuildStatus[]): SnapshotBuildState {
  if (newestFirst.includes("ready")) return { kind: "ready" };
  if (newestFirst.includes("building")) return { kind: "building" };
  const settled = newestFirst.findIndex((status) => status !== "failed");
  const failures = settled === -1 ? newestFirst.length : settled;
  return failures >= SNAPSHOT_BUILD_MAX_FAILURES ? { kind: "exhausted", failures } : { kind: "missing", failures };
}

/** What a repo's warm snapshot reads as, on /repos and on /health alike. */
export type WarmSnapshotState = "none" | "building" | "ready" | "stale" | "failed";

/**
 * `ready` is a ready snapshot on the current base, which jobs start from. `stale` is a ready one, never retired, on an older base,
 * which jobs never start from. A build in flight or the newest failure shows first, whatever still serves meanwhile.
 * `none` means no usable snapshot at all, such as every build retired.
 */
export function warmSnapshotState({ newest, ready, stale }: { newest: SnapshotBuildStatus | null; ready: boolean; stale: boolean }): WarmSnapshotState {
  if (newest === "building" || newest === "failed") return newest;
  if (ready) return "ready";
  return stale ? "stale" : "none";
}

/** The hour lets a run that died before it wrote its row be retried once the queue no longer dedupes its key. */
export const baseBuildKey = (hash: ProvisionHash, group: SandboxGroupId, priorBuilds: number, at: Date): string =>
  `buildBaseSnapshot:${hash.slice(0, 12)}:${group}:${priorBuilds}:${Math.floor(at.getTime() / 3_600_000)}`;

export const baseBuildAgainKey = (exhaustingBuild: BaseSnapshotBuildId): string => `buildBaseSnapshot:again:${exhaustingBuild}`;

/** Names what a warm snapshot holds: sha256 over `warmKeyText`, computed outside core. */
export const WarmKey = z.string().regex(/^[0-9a-f]{64}$/, "expected a sha256 hex digest").brand<"WarmKey">();
export type WarmKey = z.infer<typeof WarmKey>;

export interface TreeFile {
  path: string;
  /** The blob's git sha, which changes exactly when the file's content does. */
  sha: string;
}

/** The `path:sha` lines of main's files that the recipe's warm key names, sorted, so the same files give the same lines. */
export const warmFileLines = (recipe: Recipe, tree: readonly TreeFile[]): string[] =>
  tree
    .filter((file) => matchesAny(file.path, warmKeyOf(recipe)))
    .map((file) => `${file.path}:${file.sha}`)
    .sort();

/**
 * Everything a warm snapshot depends on: the base it is built on, the group the sandbox host restores it in, the recipe, and the
 * digest of its key files. `warmFiles` is that digest, or `truncated:<main sha>` when GitHub did not list main's whole
 * tree, so such a repo's key moves with every main it is read at.
 */
export interface WarmKeyParts {
  provisionHash: ProvisionHash;
  groupId: SandboxGroupId;
  recipeHash: RecipeHash;
  warmFiles: string;
}

export const warmKeyText = (parts: WarmKeyParts): string => [`base ${parts.provisionHash}`, `group ${parts.groupId}`, `recipe ${parts.recipeHash}`, `files ${parts.warmFiles}`].join("\n");

export const truncatedWarmFiles = (mainSha: string): string => `truncated:${mainSha}`;

/** As baseBuildKey: the hour lets a run that died before it wrote its row be started again. */
export const warmBuildKey = (repo: RepoFullName, key: WarmKey, group: SandboxGroupId, priorBuilds: number, at: Date): string =>
  `buildWarmSnapshot:${repo}:${key.slice(0, 12)}:${group}:${priorBuilds}:${Math.floor(at.getTime() / 3_600_000)}`;

export const warmRebuildKey = (requestId: string): string => `buildWarmSnapshot:rebuild:${requestId}`;
