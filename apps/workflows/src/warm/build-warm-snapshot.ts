import { type ProvisionHash, recipeEgress, RepoFullName, requiredEnv, type SandboxGroupId, type SandboxId, type SnapshotId, snapshotBuildState, type TaskStarter, warmBuildKey } from "@factory/core";
import {
  abandonStaleWarmSnapshotBuild,
  claimWarmSnapshotBuild,
  type Db,
  heartbeatWarmSnapshotBuild,
  markWarmSnapshotFailed,
  markWarmSnapshotReady,
  markWarmSnapshotsDeleted,
  readyBaseSnapshot,
  readyWarmSnapshotForKey,
  recordWarmBuilderSandbox,
  releaseWarmSnapshotBuild,
  retireOtherWarmSnapshots,
  retireWarmSnapshot,
  type UndeletedWarmSnapshot,
  type WarmBuildLease,
  type WarmBuildPlan,
  warmKeyFor,
  warmSnapshotStatuses,
  type WarmTarget,
  loadWarmTarget,
} from "@factory/db";
import { FACTORY_ROOT } from "@factory/driver/host";
import { BUILD_LEASE, BUILDER_EGRESS, buildUnderLease, message, type SandboxClient, terminateBuilder, usableReady } from "@factory/sandbox";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { Refused } from "../failure";
import { createFromReadySnapshot } from "../snapshot-sandbox";
import { withHosts } from "../turn/connection";
import type { TurnDeps } from "../turn/deps";
import { type CheckoutDeps, checkoutCommit } from "../turn/ensure-sandbox";
import { type SetupDeps, setupWorkspace } from "../turn/setup-workspace";

export const BuildWarmSnapshotInput = z.strictObject({ repo: RepoFullName, rebuild: z.boolean().default(false) });
export type BuildWarmSnapshotInput = z.infer<typeof BuildWarmSnapshotInput>;

export interface BaseTarget {
  provisionHash: ProvisionHash;
  groupId: SandboxGroupId;
}

export type WarmBuildDeps = Pick<TurnDeps, "db" | "sandboxes" | "groupId" | "provisionHash" | "driver" | "workspace" | "source" | "timings" | "clock" | "log"> & {
  /** The run's id: a retried run finds its own lease and adopts it. */
  owner: string;
  lease?: typeof BUILD_LEASE;
};

export type WarmBuildResult =
  | { outcome: "existing" | "busy"; buildId: string; warmKey: string }
  | { outcome: "built"; buildId: string; warmKey: string; snapshotId: string; retired: number; deleted: number };

/** The checkout's name under the workspace root, and so the name of setup's files: the builder runs nothing else. */
const CHECKOUT = "warm";
const SCAN_TIMEOUT_MS = 10 * 60_000;
const TOKEN_FOUND_EXIT = 3;

const q = (arg: string) => `'${arg.replaceAll("'", `'\\''`)}'`;

/**
 * No ready base snapshot the sandbox host still has. Reconcile builds the base first, so a build that hits this releases its row
 * instead of failing it, and does not count toward the key's failures.
 */
class NoReadyBase extends Refused {
  constructor() {
    super("no ready base snapshot to build the warm snapshot from; reconcile builds one");
  }
}

const planOf = (deps: Pick<WarmBuildDeps, "provisionHash" | "groupId">, target: WarmTarget): WarmBuildPlan => ({
  repo: target.repo,
  warmKey: warmKeyFor({ provisionHash: deps.provisionHash, groupId: deps.groupId, recipeHash: target.recipeHash, warmFiles: target.warmFiles }),
  groupId: deps.groupId,
  recipeHash: target.recipeHash,
  provisionHash: deps.provisionHash,
  mainSha: target.mainSha,
});

/**
 * Makes sure the repo has a ready warm snapshot for main's current warm key: the base snapshot after the recipe's setup ran
 * on main without secrets, with the checkout removed and the toolchains and caches kept. A key that is ready returns it;
 * a build of the same key already running is left to finish. A build of an older key holds the repo's one building slot,
 * so this run waits, then builds whatever key main has by then. `rebuild` builds again over a ready key.
 */
export async function buildWarmSnapshot(deps: WarmBuildDeps, { repo, rebuild }: BuildWarmSnapshotInput): Promise<WarmBuildResult> {
  const { db, sandboxes, groupId, log } = deps;
  const timings = deps.lease ?? BUILD_LEASE;
  if (!(await readyBaseSnapshot(db, deps.provisionHash, groupId))) throw new NoReadyBase();
  if (deps.source.mode !== "clone") throw new Refused("a warm snapshot clones main from GitHub, which a scratch workspace has no access to");
  for (;;) {
    const target = await loadWarmTarget(db, repo);
    if (!target) throw new Refused(`${repo} has no recipe whose warm files were read; Refresh recipe on /repos reads main again`);
    const plan = planOf(deps, target);
    if (!rebuild) {
      const existing = await usableReady(sandboxes, groupId, { find: () => readyWarmSnapshotForKey(db, plan), retire: (id) => retireWarmSnapshot(db, id) }, log);
      if (existing) return { outcome: "existing", buildId: existing.id, warmKey: plan.warmKey };
    }
    const claim = await claimWarmSnapshotBuild(db, plan, deps.owner, { rebuild });
    if (claim.kind === "settled") continue;
    if (claim.kind === "claimed") {
      if (claim.adopted) await terminateBuilder(sandboxes, claim.lease.id, log);
      return buildClaimed(deps, claim.lease, target, plan, timings.heartbeatMs);
    }
    if (claim.build.warmKey === plan.warmKey) return { outcome: "busy", buildId: claim.build.id, warmKey: plan.warmKey };
    const abandoned = await abandonStaleWarmSnapshotBuild(db, repo, groupId, timings.staleMs);
    if (abandoned) {
      log("abandoned a stale warm snapshot build", { buildId: abandoned.id, repo });
      await terminateBuilder(sandboxes, abandoned.id, log);
      continue;
    }
    log("another warm snapshot build of the repo is running, waiting", { repo, buildId: claim.build.id, warmKey: claim.build.warmKey });
    await sleep(timings.pollMs);
  }
}

async function buildClaimed(deps: WarmBuildDeps, lease: WarmBuildLease, target: WarmTarget, plan: WarmBuildPlan, heartbeatMs: number): Promise<WarmBuildResult> {
  const { db, sandboxes, groupId, log } = deps;
  const required = requiredEnv(target.recipe);
  if (required.length > 0) {
    const error = `setup needs the required secrets ${required.join(", ")}, and a warm snapshot is built without secrets so that none is ever in an image. Jobs in this repo start from the base snapshot.`;
    await markWarmSnapshotFailed(db, lease, error);
    throw new Refused(error);
  }
  const store = {
    heartbeat: (l: WarmBuildLease) => heartbeatWarmSnapshotBuild(db, l),
    recordSandbox: (l: WarmBuildLease, sandbox: { id: SandboxId }) => recordWarmBuilderSandbox(db, l, sandbox),
    markReady: (l: WarmBuildLease, snapshotId: SnapshotId) => markWarmSnapshotReady(db, l, snapshotId),
    settleFailed: (l: WarmBuildLease, error: unknown) => (error instanceof NoReadyBase ? releaseWarmSnapshotBuild(db, l) : markWarmSnapshotFailed(db, l, message(error))),
  };
  const built = await buildUnderLease({ sandboxes, store, groupId, log, heartbeatMs }, lease, {
    async create(spec) {
      const made = await createFromReadySnapshot(deps, spec);
      if (made.kind === "no_snapshot") throw new NoReadyBase();
      return made.sandbox;
    },
    egress: withHosts(BUILDER_EGRESS, recipeEgress(target.recipe)),
    snapshotName: `factory-warm-${plan.warmKey.slice(0, 12)}`,
    heartbeatLabel: `warm_snapshot.heartbeat repo=${target.repo} key=${plan.warmKey}`,
    prepare: (sandboxId, signal) => prepareWarm(deps, sandboxId, target, signal),
  });
  const retired = await retireOtherWarmSnapshots(db, built.snapshot);
  const deleted = await deleteWarmSnapshots(deps, retired);
  log("warm snapshot ready", { repo: target.repo, buildId: lease.id, warmKey: plan.warmKey, mainSha: target.mainSha, snapshotId: built.snapshot.snapshotId, retired: retired.length, deleted });
  return { outcome: "built", buildId: lease.id, warmKey: plan.warmKey, snapshotId: built.snapshot.snapshotId, retired: retired.length, deleted };
}

/**
 * Clones main at the read sha with the token-file pattern, runs the recipe's setup through the job's own runner with no
 * secrets, then removes the checkout, setup's files and the clone's private files, and looks for every token this build
 * minted anywhere the image keeps. The token is revoked by then; finding it still means the image is not taken.
 */
async function prepareWarm(deps: WarmBuildDeps, sandboxId: SandboxId, target: WarmTarget, signal: AbortSignal): Promise<void> {
  if (deps.source.mode !== "clone") throw new Refused("a warm snapshot needs a clone source");
  const clone = deps.source;
  const minted: string[] = [];
  const checkoutDeps: CheckoutDeps = {
    ...deps,
    source: {
      ...clone,
      async mint(repo) {
        const credential = await clone.mint(repo);
        minted.push(credential.token);
        return credential;
      },
    },
  };
  const checkedOut = await checkoutCommit(checkoutDeps, sandboxId, { repo: target.repo, jobKey: CHECKOUT, key: CHECKOUT, sha: target.mainSha });
  if (checkedOut.kind === "blocked") throw new Refused(`main could not be fetched: ${checkedOut.outcome}`);
  signal.throwIfAborted();
  const setupDeps: SetupDeps = { ...deps, repoSecrets: async () => [], crash: () => {} };
  const setup = await setupWorkspace(setupDeps, { repo: target.repo, key: CHECKOUT }, sandboxId, target.recipeHash);
  if (!setup.ok) throw new Error(`the recipe's setup failed (${setup.step}), so no warm snapshot was taken:\n${setup.excerpt}`);
  signal.throwIfAborted();
  const factoryRoot = deps.driver.root ?? FACTORY_ROOT;
  const root = deps.workspace.rootInSandbox;
  await deps.sandboxes.execOrThrow(sandboxId, `rm -rf ${[`${root}/${CHECKOUT}`, `${root}/.${CHECKOUT}.fetch`, `${factoryRoot}/setup`, `${factoryRoot}/git`, `${factoryRoot}/bundles`].map(q).join(" ")}`);
  await scanForTokens(deps, sandboxId, minted);
}

/**
 * The patterns go to grep as a root-only file, never argv, and the file is removed on every exit. With no agent user (a
 * local factory) the sandbox is this machine, so only its workspace and factory root are scanned, as setup's scan does.
 */
async function scanForTokens(deps: Pick<WarmBuildDeps, "sandboxes" | "driver" | "workspace">, sandboxId: SandboxId, tokens: readonly string[]): Promise<void> {
  if (tokens.length === 0) return;
  const factoryRoot = deps.driver.root ?? FACTORY_ROOT;
  const patterns = `${factoryRoot}/warm-scan`;
  await deps.sandboxes.writeFile(sandboxId, patterns, tokens.map((t) => `${t}\n`).join(""));
  const user = deps.workspace.user;
  const places = [deps.workspace.rootInSandbox, factoryRoot, ...(user ? ["/root", "/etc", "/tmp", "/var/tmp", "/dev/shm"] : [])].map(q);
  const script = [
    "set -u",
    `patterns=${q(patterns)}`,
    `trap 'rm -f "$patterns"' EXIT`,
    `chmod 600 "$patterns"`,
    `home=${user ? `$(getent passwd ${q(user)} | cut -d: -f6)` : ""}`,
    `left=$(grep -rlsF --exclude="$(basename "$patterns")" -f "$patterns" -- ${places.join(" ")} \${home:+"$home"} 2>/dev/null || true)`,
    `if [ -n "$left" ]; then echo "$left" | head -5; exit ${TOKEN_FOUND_EXIT}; fi`,
  ].join("\n");
  const scan = await deps.sandboxes.exec(sandboxId, `bash -c ${q(script)}`, { timeoutMs: SCAN_TIMEOUT_MS });
  if (scan.exitCode === TOKEN_FOUND_EXIT) throw new Error(`the clone token was still in the builder after setup, so no warm snapshot was taken: ${scan.stdout.trim().split("\n").join(", ")}`);
  if (scan.exitCode !== 0) throw new Error(`the scan for the clone token exited ${scan.exitCode}: ${scan.stderr.trim().slice(-500)}`);
}

/** Deletes retired snapshots on the sandbox host and records each delete; one it refuses stays for reconcile to retry. */
export async function deleteWarmSnapshots(deps: { db: Db; sandboxes: Pick<SandboxClient, "deleteSnapshot">; log: WarmBuildDeps["log"] }, retired: readonly UndeletedWarmSnapshot[]): Promise<number> {
  const deleted: UndeletedWarmSnapshot["id"][] = [];
  for (const row of retired) {
    try {
      await deps.sandboxes.deleteSnapshot(row.groupId, row.snapshotId);
      deleted.push(row.id);
    } catch (error) {
      deps.log("could not delete a retired warm snapshot; reconcile retries", { buildId: row.id, snapshotId: row.snapshotId, error: String(error) });
    }
  }
  await markWarmSnapshotsDeleted(deps.db, deleted);
  return deleted.length;
}

export interface WarmStartDeps {
  db: Db;
  tasks: TaskStarter;
  baseTarget: () => Promise<BaseTarget>;
}

export type WarmStart = "ready" | "building" | "exhausted" | "no_base" | "started";

/**
 * Starts a build when main's current warm key has no ready or building row and fewer than three failures in a row; a
 * repeated call in the same hour reuses the key, so the queue returns the run already started.
 */
export async function ensureWarmBuild(deps: WarmStartDeps, target: WarmTarget, at: Date): Promise<WarmStart> {
  const { provisionHash, groupId } = await deps.baseTarget();
  if (!(await readyBaseSnapshot(deps.db, provisionHash, groupId))) return "no_base";
  const plan = planOf({ provisionHash, groupId }, target);
  const statuses = await warmSnapshotStatuses(deps.db, plan);
  const state = snapshotBuildState(statuses);
  if (state.kind !== "missing") return state.kind;
  await deps.tasks.start("buildWarmSnapshot", [{ repo: target.repo }], warmBuildKey(target.repo, plan.warmKey, groupId, statuses.length, at));
  return "started";
}
