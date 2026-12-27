import { SandboxGroupId, SandboxId, SnapshotId } from "@factory/core";
import { z } from "zod";
import type { SandboxPolicyInput, SandboxStatus } from "../api";
import type { IncusConfig } from "./config";

/** A sandbox and a snapshot are both Incus instances, so each says which it is, and neither API reaches the other's. */
export const KEY = {
  kind: "user.factory.kind",
  group: "user.factory.group",
  name: "user.factory.name",
  policy: "user.factory.policy",
  env: "user.factory.env",
  idleSeconds: "user.factory.idle-seconds",
  expiresAt: "user.factory.expires-at",
  activeAt: "user.factory.active-at",
  suspendedAt: "user.factory.suspended-at",
} as const;

/** The snapshot inside a template that sandboxes clone. It is taken last, so a template without it is still being made. */
export const TEMPLATE_SNAPSHOT = "base";
const NIC = "eth0";
/** A copy starts its instance as its last step. A stopped one this young is still being made; an older one was stopped. */
const CREATE_GRACE_MS = 5 * 60_000;
/** Above the agent user's own limit of 4096 tasks (`AGENT_TASKS` in provision/base.sh), so a fork bomb hits that one first. */
const MAX_PROCESSES = "8192";

const Policy = z.discriminatedUnion("type", [
  z.object({ type: z.literal("allow-all") }),
  z.object({ type: z.literal("deny-all") }),
  z.object({ type: z.literal("allow-list"), rules: z.array(z.object({ domain: z.string() })) }),
]);

const json = <T>(schema: z.ZodType<T>) =>
  z.string().transform((text, ctx): T => {
    try {
      return schema.parse(JSON.parse(text));
    } catch {
      ctx.addIssue({ code: "custom", message: "expected JSON of the factory's shape" });
      return z.NEVER;
    }
  });

/** Incus drops an empty value on some paths and keeps it on others, so both read as absent. */
const When = z
  .string()
  .optional()
  .transform((value) => (value ? new Date(value) : null));

const Common = {
  [KEY.group]: SandboxGroupId,
  [KEY.name]: z.string(),
  [KEY.expiresAt]: When,
};
const SandboxConfig = z.object({
  ...Common,
  [KEY.kind]: z.literal("sandbox"),
  [KEY.policy]: json(Policy),
  [KEY.env]: json(z.record(z.string(), z.string())),
  [KEY.idleSeconds]: z.coerce.number().int().positive(),
  [KEY.activeAt]: When,
  [KEY.suspendedAt]: When,
});
const SnapshotConfig = z.object({ ...Common, [KEY.kind]: z.literal("snapshot") });

export const Instance = z.object({
  name: z.string(),
  status: z.string(),
  type: z.string().default("container"),
  created_at: z.string().default(""),
  config: z.record(z.string(), z.string()).default({}),
  devices: z.record(z.string(), z.record(z.string(), z.string())).default({}),
});
export type Instance = z.output<typeof Instance>;

export interface Sandbox {
  id: SandboxId;
  groupId: SandboxGroupId;
  name: string;
  incusStatus: string;
  policy: SandboxPolicyInput;
  env: Record<string, string>;
  /** Null for a deny-all sandbox, which has no network device. */
  address: string | null;
  createdAt: Date;
  idleSeconds: number;
  activeAt: Date;
  expiresAt: Date | null;
  suspendedAt: Date | null;
}

export interface Snapshot {
  id: SnapshotId;
  groupId: SandboxGroupId;
  incusStatus: string;
  instanceType: string;
  expiresAt: Date | null;
}

/** Null for anything that is not a sandbox this factory made, whatever its name says. */
export function sandboxOf(instance: Instance): Sandbox | null {
  const id = SandboxId.safeParse(instance.name);
  const config = SandboxConfig.safeParse(instance.config);
  if (!id.success || !config.success) return null;
  const createdAt = new Date(instance.created_at || 0);
  return {
    id: id.data,
    groupId: config.data[KEY.group],
    name: config.data[KEY.name],
    incusStatus: instance.status,
    policy: config.data[KEY.policy],
    env: config.data[KEY.env],
    address: instance.devices[NIC]?.["ipv4.address"] ?? null,
    createdAt,
    idleSeconds: config.data[KEY.idleSeconds],
    activeAt: config.data[KEY.activeAt] ?? createdAt,
    expiresAt: config.data[KEY.expiresAt],
    suspendedAt: config.data[KEY.suspendedAt],
  };
}

export function snapshotOf(instance: Instance): Snapshot | null {
  const id = SnapshotId.safeParse(instance.name);
  const config = SnapshotConfig.safeParse(instance.config);
  if (!id.success || !config.success) return null;
  return { id: id.data, groupId: config.data[KEY.group], incusStatus: instance.status, instanceType: instance.type, expiresAt: config.data[KEY.expiresAt] };
}

export function statusIn(sandbox: Sandbox, now: Date): SandboxStatus {
  switch (sandbox.incusStatus) {
    case "Running":
    case "Ready":
      return "running";
    case "Starting":
    case "Thawed":
      return "resuming";
    case "Stopping":
    case "Aborting":
    case "Freezing":
      return "suspending";
    case "Frozen":
      return "suspended";
    case "Stopped":
      return !sandbox.suspendedAt && now.getTime() - sandbox.createdAt.getTime() < CREATE_GRACE_MS ? "creating" : "suspended";
    default:
      return "errored";
  }
}

/** Holds memory on the host now or in a moment, which is what the cap counts. */
export const isLive = (sandbox: Sandbox, now: Date): boolean => sandbox.incusStatus === "Frozen" || statusIn(sandbox, now) !== "suspended";

export interface NewSandbox {
  group: SandboxGroupId;
  name: string;
  policy: SandboxPolicyInput;
  env: Record<string, string>;
  idleSeconds: number;
  expiresAt: Date;
  address: string | null;
  now: Date;
}

/** Every key is set each time: a copy inherits whatever its source had and the request left out. */
export function sandboxConfig(incus: Pick<IncusConfig, "memory" | "cpus" | "instanceType">, spec: NewSandbox): Record<string, string> {
  return {
    "limits.memory": incus.memory,
    "limits.cpu": String(incus.cpus),
    ...(incus.instanceType === "container" ? { "limits.processes": MAX_PROCESSES } : {}),
    // After a host reboot each sandbox comes back on its next exec, under the cap, instead of all at once.
    "boot.autostart": "false",
    [KEY.kind]: "sandbox",
    [KEY.group]: spec.group,
    [KEY.name]: spec.name,
    [KEY.policy]: JSON.stringify(spec.policy),
    [KEY.env]: JSON.stringify(spec.env),
    [KEY.idleSeconds]: String(spec.idleSeconds),
    [KEY.expiresAt]: spec.expiresAt.toISOString(),
    [KEY.activeAt]: spec.now.toISOString(),
    [KEY.suspendedAt]: "",
  };
}

export const snapshotConfig = (spec: { group: SandboxGroupId; name: string; expiresAt: Date | null }): Record<string, string> => ({
  "boot.autostart": "false",
  [KEY.kind]: "snapshot",
  [KEY.group]: spec.group,
  [KEY.name]: spec.name,
  [KEY.policy]: "",
  [KEY.env]: "",
  [KEY.idleSeconds]: "",
  [KEY.expiresAt]: spec.expiresAt?.toISOString() ?? "",
  [KEY.activeAt]: "",
  [KEY.suspendedAt]: "",
});

/** `none` takes the place of a device the source instance had, which leaving it out would keep. */
const NO_NIC = { type: "none" };

export function devicesOf(incus: Pick<IncusConfig, "pool" | "network" | "disk">, address: string | null): Record<string, Record<string, string>> {
  return {
    root: { type: "disk", path: "/", pool: incus.pool, size: incus.disk },
    [NIC]: address
      ? {
          type: "nic",
          name: NIC,
          network: incus.network,
          "ipv4.address": address,
          // The gateway knows a sandbox by its source address, so a sandbox must not be able to borrow another's.
          "security.mac_filtering": "true",
          "security.ipv4_filtering": "true",
          "security.port_isolation": "true",
        }
      : NO_NIC,
  };
}
