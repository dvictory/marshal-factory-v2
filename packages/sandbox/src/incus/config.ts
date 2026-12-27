import { SandboxGroupId } from "@factory/core";
import { z } from "zod";

type Env = Record<string, string | undefined>;

/** 12 sandboxes at 4 GiB hold 48 GiB of a 64 GiB host, which leaves 16 GiB for the ZFS ARC, Postgres and the factory. */
export const DEFAULT_MAX_SANDBOXES = 12;

const Size = z.string().regex(/^[1-9]\d*(MiB|GiB)$/, "expected a size such as 4GiB");
/** Incus and URL paths both take these names, so they stay inside a safe alphabet. */
const Name = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,62}$/, "expected letters, digits, dot, dash or underscore");
const Count = z.string().regex(/^[1-9]\d{0,3}$/, "expected a whole number from 1").transform(Number);

const IncusEnv = z.object({
  FACTORY_INCUS_URL: z.string().regex(/^(unix:\/\/\/|https:\/\/)/, "expected unix:///path/to/unix.socket or https://host:8443").default("unix:///var/lib/incus/unix.socket"),
  FACTORY_INCUS_CLIENT_CERT: z.string().optional(),
  FACTORY_INCUS_CLIENT_KEY: z.string().optional(),
  FACTORY_INCUS_SERVER_CERT: z.string().optional(),
  FACTORY_INCUS_PROJECT: Name.default("factory"),
  FACTORY_INCUS_POOL: Name.default("factory"),
  FACTORY_INCUS_NETWORK: Name.default("factorybr0"),
  FACTORY_INCUS_BRIDGE_ADDRESS: z.string().optional(),
  FACTORY_INCUS_INSTANCE_TYPE: z.enum(["container", "virtual-machine"]).default("container"),
  FACTORY_INCUS_IMAGE: Name.optional(),
  FACTORY_SANDBOX_GROUP_ID: SandboxGroupId.default(SandboxGroupId.parse("sbg-factory")),
  FACTORY_SANDBOX_MEMORY: Size.default("4GiB"),
  FACTORY_SANDBOX_CPUS: Count.default(2),
  FACTORY_SANDBOX_DISK: Size.default("20GiB"),
  FACTORY_MAX_SANDBOXES: Count.default(DEFAULT_MAX_SANDBOXES),
});

export type IncusEndpoint = { kind: "unix"; socketPath: string } | { kind: "https"; url: string; certFile: string; keyFile: string; serverCertFile: string };

export type InstanceType = "container" | "virtual-machine";

export interface IncusConfig {
  endpoint: IncusEndpoint;
  project: string;
  pool: string;
  network: string;
  /** The bridge's address and subnet. Incus hides a network's config from a certificate restricted to a project, so such a client is told. */
  bridgeAddress: string | null;
  instanceType: InstanceType;
  imageAlias: string;
  groupId: SandboxGroupId;
  memory: string;
  cpus: number;
  disk: string;
  maxSandboxes: number;
}

const DEFAULT_IMAGE: Record<InstanceType, string> = { container: "factory-base", "virtual-machine": "factory-base-vm" };

/** An empty value counts as unset, since an EnvironmentFile often keeps `NAME=` lines. */
const setOnly = (env: Env): Env => Object.fromEntries(Object.entries(env).filter(([, value]) => value !== undefined && value !== ""));

function endpointOf(env: z.output<typeof IncusEnv>): IncusEndpoint {
  if (env.FACTORY_INCUS_URL.startsWith("unix://")) return { kind: "unix", socketPath: env.FACTORY_INCUS_URL.slice("unix://".length) };
  const { FACTORY_INCUS_CLIENT_CERT: certFile, FACTORY_INCUS_CLIENT_KEY: keyFile, FACTORY_INCUS_SERVER_CERT: serverCertFile } = env;
  if (!certFile || !keyFile || !serverCertFile) {
    throw new Error("an https FACTORY_INCUS_URL needs FACTORY_INCUS_CLIENT_CERT, FACTORY_INCUS_CLIENT_KEY and FACTORY_INCUS_SERVER_CERT, each the path of a PEM file");
  }
  return { kind: "https", url: env.FACTORY_INCUS_URL, certFile, keyFile, serverCertFile };
}

export function incusConfig(env: Env): IncusConfig {
  const parsed = IncusEnv.safeParse(setOnly(env));
  if (!parsed.success) throw new Error(parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; "));
  const values = parsed.data;
  return {
    endpoint: endpointOf(values),
    project: values.FACTORY_INCUS_PROJECT,
    pool: values.FACTORY_INCUS_POOL,
    network: values.FACTORY_INCUS_NETWORK,
    bridgeAddress: values.FACTORY_INCUS_BRIDGE_ADDRESS ?? null,
    instanceType: values.FACTORY_INCUS_INSTANCE_TYPE,
    imageAlias: values.FACTORY_INCUS_IMAGE ?? DEFAULT_IMAGE[values.FACTORY_INCUS_INSTANCE_TYPE],
    groupId: values.FACTORY_SANDBOX_GROUP_ID,
    memory: values.FACTORY_SANDBOX_MEMORY,
    cpus: values.FACTORY_SANDBOX_CPUS,
    disk: values.FACTORY_SANDBOX_DISK,
    maxSandboxes: values.FACTORY_MAX_SANDBOXES,
  };
}
