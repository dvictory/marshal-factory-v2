// Adapted from render-examples/software-factory (MIT, © 2026 Render Services, Inc.), app/sandbox/snapshot.ts@21ce196
import { type BaseSnapshotBuildId, ProvisionHash, type SandboxGroupId, type SandboxId, type SnapshotId } from "@factory/core";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import type { NetworkPolicy, SandboxClient } from "./client";
import { BUILD_LEASE, type BuildLease, buildUnderLease, type LeasedBuildStore, type Log, terminateBuilder, usableReady } from "./snapshot-build";

export const FACTORY_DIR = "/opt/factory";
export const BASE_SCRIPT_PATH = `${FACTORY_DIR}/base.sh`;

/** Where `docker pull` goes for an image on Docker Hub: the registry, its tokens and its layers. */
export const DOCKER_HUB_HOSTS = ["registry-1.docker.io", "auth.docker.io", "production.cloudfront.docker.com"] as const;

/** A builder runs a repo's setup too, which may pull images. */
export const BUILDER_EGRESS: NetworkPolicy = {
  type: "allow-list",
  hosts: ["registry.npmjs.org", "github.com", "codeload.github.com", "objects.githubusercontent.com", "deb.debian.org", "downloads.cursor.com", "storage.googleapis.com", "download.docker.com", ...DOCKER_HUB_HOSTS],
};

const INSTALL_TIMEOUT_MS = 20 * 60_000;

export interface Provision {
  script: string;
  hash: ProvisionHash;
}

export function provision(script: string): Provision {
  return { script, hash: ProvisionHash.parse(createHash("sha256").update(script).digest("hex")) };
}

export function baseProvision(): Provision {
  return provision(readFileSync(new URL("../provision/base.sh", import.meta.url), "utf8"));
}

export const ToolVersions = z.strictObject({
  node: z.string().min(1),
  bun: z.string().min(1),
  git: z.string().min(1),
  claudeAgentAcp: z.string().min(1),
  acpSdk: z.string().min(1),
  codexAcp: z.string().min(1),
  cursorAgent: z.string().min(1),
  grok: z.string().min(1),
  chromeHeadlessShell: z.string().min(1),
  agentBrowser: z.string().min(1),
  pstack: z.string().min(1),
  /** Null in a container, which cannot run Docker. */
  docker: z.string().min(1).nullable(),
  runnerUid: z.number().int().positive(),
});
export type ToolVersions = z.infer<typeof ToolVersions>;

export async function verifyBase(sandboxes: SandboxClient, id: SandboxId): Promise<ToolVersions> {
  const last = (await sandboxes.execOrThrow(id, `bash ${BASE_SCRIPT_PATH} verify`)).trim().split("\n").at(-1) ?? "";
  try {
    return ToolVersions.parse(JSON.parse(last));
  } catch (error) {
    throw new Error(`base.sh verify printed ${JSON.stringify(last.slice(0, 300))}`, { cause: error });
  }
}

export interface ReadyBaseSnapshot {
  id: BaseSnapshotBuildId;
  provisionHash: ProvisionHash;
  snapshotId: SnapshotId;
  sandboxGroupId: SandboxGroupId;
}

export type BuildClaim =
  | { kind: "claimed"; lease: BuildLease<BaseSnapshotBuildId>; adopted: boolean }
  | { kind: "busy"; build: { id: BaseSnapshotBuildId; heartbeatAt: Date } }
  | { kind: "settled" };

export interface BaseSnapshotStore extends LeasedBuildStore<BaseSnapshotBuildId, ReadyBaseSnapshot> {
  findReady(hash: ProvisionHash, groupId: SandboxGroupId): Promise<ReadyBaseSnapshot | null>;
  claim(hash: ProvisionHash, groupId: SandboxGroupId, owner: string): Promise<BuildClaim>;
  abandonStale(hash: ProvisionHash, groupId: SandboxGroupId, staleMs: number): Promise<{ id: BaseSnapshotBuildId } | null>;
  retire(id: BaseSnapshotBuildId): Promise<boolean>;
}

const stderrLog: Log = (msg, fields = {}) => console.error(JSON.stringify({ level: "info", component: "base-snapshot", msg, ...fields }));

export interface BuildBaseSnapshotDeps {
  sandboxes: SandboxClient;
  store: BaseSnapshotStore;
  /** A snapshot restores only inside the group it was captured in, so this is where job sandboxes will run. */
  groupId: SandboxGroupId;
  owner: string;
  provision?: Provision;
  log?: Log;
  lease?: typeof BUILD_LEASE;
}

export type BaseSnapshotResult =
  | { outcome: "existing"; snapshot: ReadyBaseSnapshot }
  | { outcome: "built"; snapshot: ReadyBaseSnapshot; sandboxId: SandboxId; versions: ToolVersions };

export async function buildBaseSnapshot(deps: BuildBaseSnapshotDeps): Promise<BaseSnapshotResult> {
  const { sandboxes, store, groupId, owner } = deps;
  const log = deps.log ?? stderrLog;
  const timings = deps.lease ?? BUILD_LEASE;
  const { script, hash } = deps.provision ?? baseProvision();
  for (;;) {
    const existing = await usableReady(sandboxes, groupId, { find: () => store.findReady(hash, groupId), retire: (id) => store.retire(id) }, log);
    if (existing) {
      log("ready base snapshot exists", { provisionHash: hash, sandboxGroupId: groupId, snapshotId: existing.snapshotId });
      return { outcome: "existing", snapshot: existing };
    }
    const claim = await store.claim(hash, groupId, owner);
    if (claim.kind === "settled") continue;
    if (claim.kind === "claimed") {
      if (claim.adopted) await terminateBuilder(sandboxes, claim.lease.id, log);
      const built = await buildUnderLease({ sandboxes, store, groupId, log, heartbeatMs: timings.heartbeatMs }, claim.lease, {
        create: (spec) => sandboxes.create({ ...spec, groupId, source: { kind: "base-image" } }),
        egress: BUILDER_EGRESS,
        snapshotName: `factory-base-${hash.slice(0, 12)}`,
        heartbeatLabel: `base_snapshot.heartbeat hash=${hash}`,
        async prepare(sandboxId, signal) {
          await sandboxes.execOrThrow(sandboxId, `mkdir -p ${FACTORY_DIR}`);
          await sandboxes.writeFile(sandboxId, BASE_SCRIPT_PATH, script);
          signal.throwIfAborted();
          await sandboxes.execOrThrow(sandboxId, `bash ${BASE_SCRIPT_PATH} install`, { timeoutMs: INSTALL_TIMEOUT_MS });
          signal.throwIfAborted();
          const versions = await verifyBase(sandboxes, sandboxId);
          log("base toolchain verified", { buildId: claim.lease.id, sandboxId, ...versions });
          return versions;
        },
      });
      return { outcome: "built", snapshot: built.snapshot, sandboxId: built.sandboxId, versions: built.prepared };
    }
    const abandoned = await store.abandonStale(hash, groupId, timings.staleMs);
    if (abandoned) {
      log("abandoned stale", { buildId: abandoned.id, heartbeatAt: claim.build.heartbeatAt.toISOString() });
      await terminateBuilder(sandboxes, abandoned.id, log);
      continue;
    }
    log("base snapshot build busy, waiting", { buildId: claim.build.id, heartbeatAt: claim.build.heartbeatAt.toISOString() });
    await sleep(timings.pollMs);
  }
}
