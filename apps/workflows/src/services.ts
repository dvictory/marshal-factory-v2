import { BRIEF_SCHEMA_WAIT_MS, HARNESSES, JOB_LIMITS, ingressOf, keptSandboxMs, LLM_TOKEN_PATTERN, llmHostUrlOf, llmUrlOf, type ProviderId, publicUrlOf, retentionPolicy, type RepoFullName, schemaWaitMs, type TaskStarter, type TurnId, webhookOriginOf } from "@factory/core";
import {
  awaitSchema,
  connectionMethod,
  createDatabase,
  type Database,
  type Db,
  gitHubAppCredentials,
  harnessOfTurn,
  llmTurnToken,
  loadSettings,
  pgTasks,
  sandboxTurns,
  type SealingKeys,
  sealingKeysFrom,
  unsealConnection,
  unsealRepoSecrets,
  writeBackLogin,
} from "@factory/db";
import { authSecretValues, driverHost, type DriverHostOptions, fingerprintOf, type HandedSecret } from "@factory/driver/host";
import { setTimeout as sleep } from "node:timers/promises";
import { type AppCredentials, cloneAccess, gitHubApp, GitHubError, gitHubFetch, prReader, type PrReader, pullRequests, RATE_LIMIT_RETRY, type RetryPolicy, type Secret } from "@factory/github";
import { linearEndpoint } from "@factory/sources/link";
import { linearConnection, sourceLinks } from "./sources/links";
import { baseProvision, DOCKER_HUB_HOSTS, incusConfig, incusSandboxes, type InstanceType, type NetworkPolicy, SandboxClient } from "@factory/sandbox";
import type { ChecksDeps } from "./checks/run-checks";
import type { CommandCrashHook } from "./command/crash";
import type { CommandDeps } from "./command/run-command";
import type { JobCrashHook } from "./job/crash";
import type { JobDeps } from "./job/deps";
import type { LoginDeps } from "./connect/login";
import type { ConfigureWebhookDeps } from "./ops/configure-webhook";
import type { RetentionDeps } from "./ops/retention";
import type { ConnectSlackDeps } from "./ops/connect-slack";
import type { SlackSyncDeps } from "./slack/slack-sync";
import type { PrDeps } from "./pr/open-pr";
import type { ReconcileDeps } from "./reconcile/reconcile";
import type { SyncRepoDeps } from "./repo/sync-repo";
import type { WarmBuildDeps } from "./warm/build-warm-snapshot";
import type { ConnectLinearDeps } from "./sources/connect-linear";
import type { IngestSourceDeps } from "./sources/ingest-source";
import type { SpikeLensDeps } from "./ops/spike-lens";
import { type CrashHook, noCrash } from "./turn/crash";
import { runTurn } from "./turn/run-turn";
import { Refused } from "./failure";
import { authOf } from "./turn/connection";
import { serverKeySet } from "./turn/server-key";
import { type CloneCredential, type ConnectionStore, type RepoAccess, TURN_TIMINGS, type TurnDeps, type WorkspaceSource } from "./turn/deps";

type Env = Record<string, string | undefined>;

/** Only a virtual machine runs Docker, so only one reaches the registry. */
export const jobEgress = (llmBaseUrl: string, instanceType: InstanceType): NetworkPolicy => ({
  type: "allow-list",
  hosts: [new URL(llmBaseUrl).hostname, "registry.npmjs.org", "github.com", "codeload.github.com", ...(instanceType === "virtual-machine" ? DOCKER_HUB_HOSTS : [])],
});

export type ProviderSecrets = { provider: ProviderId; values: readonly HandedSecret[] };

export const prSecrets = (keys: SealingKeys, turn: TurnId, credential: ProviderSecrets | null = null): Secret[] => [
  { name: "ANTHROPIC_AUTH_TOKEN", value: llmTurnToken(keys, turn) },
  { name: "a turn's model token", pattern: LLM_TOKEN_PATTERN },
  ...(credential ? credentialSecrets(`the ${HARNESSES[credential.provider].label} credential`, credential.values) : []),
];

function credentialSecrets(name: string, values: readonly HandedSecret[]): Secret[] {
  const held = new Set(values.flatMap((value) => (typeof value === "string" ? [value] : [])));
  const heldHashes = new Set([...held].map((value) => fingerprintOf(value).sha256));
  const spent = new Map(values.flatMap((value) => (typeof value === "string" || heldHashes.has(value.sha256) ? [] : [[value.sha256, value] as const])));
  return [...[...held].map((value) => ({ name, value })), ...[...spent.values()].map((fingerprint) => ({ name, fingerprint }))];
}

export async function jobPrSecrets(db: Db, keys: SealingKeys, turn: TurnId, handed: readonly HandedSecret[]): Promise<Secret[]> {
  const harness = await harnessOfTurn(db, turn);
  const opened = await unsealConnection(db, keys, harness);
  return prSecrets(keys, turn, { provider: harness, values: [...handed, ...(opened ? authSecretValues(authOf(opened.secret)) : [])] });
}

export const connectionStore = (db: Db, keys: SealingKeys): ConnectionStore => ({
  method: (provider) => connectionMethod(db, provider),
  open: (provider) => unsealConnection(db, keys, provider),
  writeBack: (provider, authFile, readAt) => writeBackLogin(db, keys, provider, authFile, readAt),
});

const LLM_SETTLE_MS = 15_000;

const required = (env: Env, ...names: string[]) => {
  const missing = names.filter((name) => !env[name]);
  if (missing.length) throw new Error(`the worker needs ${missing.join(", ")} in its environment`);
};

const log = (msg: string, fields: Record<string, unknown> = {}) => console.error(JSON.stringify({ level: "info", component: "turn", msg, ...fields }));

/** The web unit migrates before it starts; the two units restart apart, so a task waits for the schema its code expects. */
async function openCurrentDatabase(url: string, poolSize: number, waitMs: number): Promise<Database> {
  const database = createDatabase(url, poolSize);
  try {
    await awaitSchema(database.pool, { waitMs });
    return database;
  } catch (error) {
    await database.end();
    throw error;
  }
}

export const sandboxClient = (database: Database, env: Env): SandboxClient => new SandboxClient(incusSandboxes(env, sandboxTurns(database)));

export function cloneSource(db: Db, env: Env): WorkspaceSource {
  const app = async () => {
    const credentials = await gitHubAppCredentials(db, sealingKeysFrom(env));
    return credentials ? gitHubApp(credentials) : null;
  };
  return {
    mode: "clone",
    async access(repo: RepoFullName): Promise<RepoAccess> {
      const github = await app();
      if (!github) return { kind: "blocked", outcome: "failed_no_github_app" };
      try {
        await github.installationId(repo);
        return { kind: "granted" };
      } catch (error) {
        if (error instanceof GitHubError && error.status === 404) return { kind: "blocked", outcome: "failed_github_not_installed" };
        throw error;
      }
    },
    async mint(repo: RepoFullName): Promise<CloneCredential> {
      const github = await app();
      if (!github) throw new Refused("the GitHub App was removed before the clone");
      const { cloneUrl, token } = await cloneAccess(github, repo);
      return { cloneUrl, token, revoke: () => github.revoke(token) };
    },
  };
}

/** The reactor passes REACTOR_READ_RETRY: it waits out no rate limit in the run, since its outage path retries in a minute. */
export const REACTOR_READ_RETRY: RetryPolicy = { ...RATE_LIMIT_RETRY, attempts: 1 };

export async function readerOf(db: Db, env: Env, retry: RetryPolicy = RATE_LIMIT_RETRY) {
  const credentials = await gitHubAppCredentials(db, sealingKeysFrom(env));
  return credentials ? prReader(credentials, gitHubFetch(env), retry) : null;
}

export interface RunOptions {
  crash: CrashHook;
  workspace?: WorkspaceSource["mode"];
  /** How long to wait for the schema; `schemaWaitMs` of the task this run serves. */
  schemaWaitMs?: number;
}

async function turnDepsOf(db: Db, sandboxes: SandboxClient, { crash, workspace = "clone" }: RunOptions, env: Env): Promise<TurnDeps> {
  const sealingKeys = sealingKeysFrom(env);
  const baseUrl = llmUrlOf(env);
  const { groupId, instanceType } = incusConfig(env);
  return {
    db,
    sandboxes,
    groupId,
    provisionHash: baseProvision().hash,
    tasks: pgTasks(db),
    maxRunning: (await loadSettings(db)).maxRunning,
    networkPolicy: jobEgress(baseUrl, instanceType),
    sandboxEnv: {},
    llm: { baseUrl, tokenFor: (turn) => llmTurnToken(sealingKeys, turn), openCallWaitMs: LLM_SETTLE_MS, serverKey: () => serverKeySet({ proxyUrl: llmHostUrlOf(env), log }) },
    connections: connectionStore(db, sealingKeys),
    repoSecrets: (repo) => unsealRepoSecrets(db, sealingKeys, repo),
    driver: {},
    workspace: { rootInSandbox: "/workspace", user: "runner" },
    source: workspace === "clone" ? cloneSource(db, env) : { mode: "scratch" },
    crash,
    clock: () => new Date(),
    timings: TURN_TIMINGS,
    log,
  };
}

const TURN_ENV = ["DATABASE_URL", "FACTORY_PUBLIC_URL", "FACTORY_ENCRYPTION_KEY"] as const;

export async function withTurnDeps<T>(options: RunOptions, run: (deps: TurnDeps) => Promise<T>, env: Env = process.env): Promise<T> {
  required(env, ...TURN_ENV);
  const database = await openCurrentDatabase(env.DATABASE_URL as string, 3, options.schemaWaitMs ?? BRIEF_SCHEMA_WAIT_MS);
  try {
    return await run(await turnDepsOf(database.db, sandboxClient(database, env), options, env));
  } finally {
    await database.end();
  }
}

export async function withPrDeps<T>(run: (deps: PrDeps) => Promise<T>, env: Env = process.env): Promise<T> {
  required(env, "DATABASE_URL");
  const database = await openCurrentDatabase(env.DATABASE_URL as string, 2, schemaWaitMs("openPr"));
  try {
    return await run({
      db: database.db,
      tasks: pgTasks(database.db),
      sandboxes: sandboxClient(database, env),
      driver: {},
      async pullRequests(turn, handed) {
        const keys = sealingKeysFrom(env);
        const credentials = await gitHubAppCredentials(database.db, keys);
        return credentials ? pullRequests(gitHubApp(credentials), fetch, { secrets: await jobPrSecrets(database.db, keys, turn, handed) }) : null;
      },
      prReader: () => readerOf(database.db, env),
      crash: () => {},
      log: (msg, fields = {}) => console.error(JSON.stringify({ level: "info", component: "pr", msg, ...fields })),
    });
  } finally {
    await database.end();
  }
}

export interface SandboxWiring {
  db: Db;
  tasks: TaskStarter;
  sandboxes: SandboxClient;
  driver?: DriverHostOptions;
}

export interface JobWiring extends SandboxWiring {
  /** advanceJob follows a stopped turn itself (its runTurn run was cancelled), so it carries what runTurn's loop needs. */
  turnDeps: () => Promise<TurnDeps>;
  prReader: () => Promise<PrReader | null>;
}

export async function jobDepsOf(wiring: JobWiring, runId: string, crash: JobCrashHook, env: Env): Promise<JobDeps> {
  const host = (sandboxId: Parameters<typeof driverHost>[1]) => driverHost(wiring.sandboxes, sandboxId, wiring.driver);
  let reader: Promise<PrReader | null> | undefined;
  const prReader = () => (reader ??= wiring.prReader());
  return {
    db: wiring.db,
    runId,
    tasks: wiring.tasks,
    maxRunning: (await loadSettings(wiring.db)).maxRunning,
    keptSandboxMs: keptSandboxMs(env, JOB_LIMITS.keptSandboxMs),
    llmSettleMs: LLM_SETTLE_MS,
    sandboxes: wiring.sandboxes,
    deliverControl: (sandboxId, turn, message) => host(sandboxId).control(turn, message),
    stopCommand: (sandboxId, id) => host(sandboxId).stopCommand(id),
    async followTurn(turn) {
      await runTurn(await wiring.turnDeps(), turn, { runId: `advanceJob:${turn}`, last: false });
    },
    prReader,
    links: sourceLinks(wiring.db, { github: prReader, linear: () => linearConnection(wiring.db, sealingKeysFrom(env), { endpoint: linearEndpoint(env) }) }),
    publicUrl: async () => env.FACTORY_PUBLIC_URL || null,
    crash,
    clock: () => new Date(),
    sleep: (ms) => sleep(ms),
    log: (msg, fields = {}) => console.error(JSON.stringify({ level: "info", component: "reactor", msg, ...fields })),
  };
}

export function commandDepsOf(wiring: SandboxWiring, crash: CommandCrashHook): CommandDeps {
  const host = (sandboxId: Parameters<typeof driverHost>[1]) => driverHost(wiring.sandboxes, sandboxId, wiring.driver);
  return {
    db: wiring.db,
    tasks: wiring.tasks,
    exec: (sandboxId, command, onData) => host(sandboxId).execCommand(command.id, command.workspace, command.text, onData),
    stop: (sandboxId, id) => host(sandboxId).stopCommand(id),
    crash,
    clock: () => new Date(),
    log: (msg, fields = {}) => console.error(JSON.stringify({ level: "info", component: "command", msg, ...fields })),
  };
}

export async function withJobDeps<T>(runId: string, crash: JobCrashHook, run: (deps: JobDeps) => Promise<T>, env: Env = process.env): Promise<T> {
  required(env, ...TURN_ENV);
  const database = await openCurrentDatabase(env.DATABASE_URL as string, 2, schemaWaitMs("advanceJob"));
  const sandboxes = sandboxClient(database, env);
  try {
    const wiring: JobWiring = {
      db: database.db,
      tasks: pgTasks(database.db),
      sandboxes,
      turnDeps: () => turnDepsOf(database.db, sandboxes, { crash: noCrash }, env),
      prReader: () => readerOf(database.db, env, REACTOR_READ_RETRY),
    };
    return await run(await jobDepsOf(wiring, runId, crash, env));
  } finally {
    await database.end();
  }
}

/** A runChecks run needs what a turn's run needs to make a sandbox, fetch the repo and run its setup. */
export function withChecksDeps<T>(crash: ChecksDeps["crash"], run: (deps: ChecksDeps) => Promise<T>, env: Env = process.env): Promise<T> {
  return withTurnDeps({ crash: noCrash, schemaWaitMs: schemaWaitMs("runChecks") }, (deps) => run({ ...deps, crash }), env);
}

export async function withCommandDeps<T>(crash: CommandCrashHook, run: (deps: CommandDeps) => Promise<T>, env: Env = process.env): Promise<T> {
  required(env, "DATABASE_URL");
  const database = await openCurrentDatabase(env.DATABASE_URL as string, 2, schemaWaitMs("runCommand"));
  try {
    return await run(commandDepsOf({ db: database.db, tasks: pgTasks(database.db), sandboxes: sandboxClient(database, env) }, crash));
  } finally {
    await database.end();
  }
}

export async function withConfigureWebhookDeps<T>(run: (deps: ConfigureWebhookDeps) => Promise<T>, env: Env = process.env): Promise<T> {
  required(env, "DATABASE_URL", "FACTORY_PUBLIC_URL", "FACTORY_ENCRYPTION_KEY");
  const database = await openCurrentDatabase(env.DATABASE_URL as string, 2, schemaWaitMs("configureWebhook"));
  try {
    return await run({ db: database.db, keys: sealingKeysFrom(env), webhookOrigin: webhookOriginOf(env) });
  } finally {
    await database.end();
  }
}

export async function withConnectLinearDeps<T>(run: (deps: ConnectLinearDeps) => Promise<T>, env: Env = process.env): Promise<T> {
  required(env, "DATABASE_URL", "FACTORY_PUBLIC_URL", "FACTORY_ENCRYPTION_KEY");
  const database = await openCurrentDatabase(env.DATABASE_URL as string, 1, schemaWaitMs("connectLinear"));
  try {
    return await run({ db: database.db, keys: sealingKeysFrom(env), webhookOrigin: ingressOf(env) === "webhook" ? webhookOriginOf(env) : null, endpoint: linearEndpoint(env) });
  } finally {
    await database.end();
  }
}

export async function withConnectSlackDeps<T>(run: (deps: ConnectSlackDeps) => Promise<T>, env: Env = process.env): Promise<T> {
  required(env, "DATABASE_URL", "FACTORY_ENCRYPTION_KEY");
  const database = await openCurrentDatabase(env.DATABASE_URL as string, 1, schemaWaitMs("connectSlack"));
  try {
    return await run({ db: database.db, keys: sealingKeysFrom(env) });
  } finally {
    await database.end();
  }
}

export async function withSlackSyncDeps<T>(runId: string, run: (deps: SlackSyncDeps) => Promise<T>, env: Env = process.env): Promise<T> {
  required(env, "DATABASE_URL", "FACTORY_PUBLIC_URL", "FACTORY_ENCRYPTION_KEY");
  const database = await openCurrentDatabase(env.DATABASE_URL as string, 1, schemaWaitMs("slackSync"));
  try {
    return await run({
      db: database.db,
      keys: sealingKeysFrom(env),
      baseUrl: publicUrlOf(env),
      clock: () => new Date(),
      runId,
      log: (msg, fields = {}) => console.error(JSON.stringify({ level: "info", component: "slack", msg, ...fields })),
    });
  } finally {
    await database.end();
  }
}

/** The base snapshot jobs start from: the shipped script's hash in the group job sandboxes run in. */
const baseTargetOf = (env: Env) => async () => ({ provisionHash: baseProvision().hash, groupId: incusConfig(env).groupId });

export async function withSyncRepoDeps<T>(run: (deps: SyncRepoDeps) => Promise<T>, env: Env = process.env): Promise<T> {
  required(env, "DATABASE_URL", "FACTORY_ENCRYPTION_KEY");
  const database = await openCurrentDatabase(env.DATABASE_URL as string, 1, schemaWaitMs("syncRepo"));
  try {
    return await run({ db: database.db, prReader: () => readerOf(database.db, env), clock: () => new Date(), tasks: pgTasks(database.db), baseTarget: baseTargetOf(env) });
  } finally {
    await database.end();
  }
}

/** A warm build makes a sandbox, clones main and runs its setup as a turn's run does; the run's id holds the lease. */
export function withWarmBuildDeps<T>(owner: string, run: (deps: WarmBuildDeps) => Promise<T>, env: Env = process.env): Promise<T> {
  return withTurnDeps({ crash: noCrash, schemaWaitMs: schemaWaitMs("buildWarmSnapshot") }, (deps) => run({ ...deps, owner }), env);
}

export async function withGitHubApp<T>(run: (credentials: AppCredentials) => Promise<T>, env: Env = process.env): Promise<T> {
  required(env, "DATABASE_URL", "FACTORY_ENCRYPTION_KEY");
  const database = await openCurrentDatabase(env.DATABASE_URL as string, 1, BRIEF_SCHEMA_WAIT_MS);
  try {
    const credentials = await gitHubAppCredentials(database.db, sealingKeysFrom(env));
    if (!credentials) throw new Refused("no GitHub App is set up");
    return await run(credentials);
  } finally {
    await database.end();
  }
}

export async function withReconcileDeps<T>(run: (deps: ReconcileDeps) => Promise<T>, env: Env = process.env): Promise<T> {
  required(env, "DATABASE_URL");
  const database = await openCurrentDatabase(env.DATABASE_URL as string, 2, schemaWaitMs("reconcile"));
  try {
    return await run({
      db: database.db,
      tasks: pgTasks(database.db),
      sandboxes: sandboxClient(database, env),
      baseTarget: baseTargetOf(env),
      unparsedGroupId: env.FACTORY_SANDBOX_GROUP_ID,
      clock: () => new Date(),
      log: (msg, fields = {}) => console.error(JSON.stringify({ level: "info", component: "reconcile", msg, ...fields })),
    });
  } finally {
    await database.end();
  }
}

export async function withRetentionDeps<T>(run: (deps: RetentionDeps) => Promise<T>, env: Env = process.env): Promise<T> {
  required(env, "DATABASE_URL");
  const policy = retentionPolicy(env);
  const database = await openCurrentDatabase(env.DATABASE_URL as string, 2, schemaWaitMs("retention"));
  try {
    return await run({ db: database.db, policy, log: (msg, fields = {}) => console.error(JSON.stringify({ level: "info", component: "retention", msg, ...fields })) });
  } finally {
    await database.end();
  }
}

export async function withIngestDeps<T>(run: (deps: IngestSourceDeps) => Promise<T>, env: Env = process.env): Promise<T> {
  required(env, "DATABASE_URL", "FACTORY_ENCRYPTION_KEY");
  const database = await openCurrentDatabase(env.DATABASE_URL as string, 2, schemaWaitMs("ingestSource"));
  try {
    const links = sourceLinks(database.db, { github: () => readerOf(database.db, env), linear: () => linearConnection(database.db, sealingKeysFrom(env), { endpoint: linearEndpoint(env) }) });
    return await run({
      db: database.db,
      tasks: async () => pgTasks(database.db),
      settings: await loadSettings(database.db),
      links,
      log: (msg, fields = {}) => console.error(JSON.stringify({ level: "info", component: "sources", msg, ...fields })),
    });
  } finally {
    await database.end();
  }
}

export async function withSpikeLensDeps<T>(run: (deps: SpikeLensDeps) => Promise<T>, env: Env = process.env): Promise<T> {
  required(env, "DATABASE_URL");
  const database = await openCurrentDatabase(env.DATABASE_URL as string, 1, BRIEF_SCHEMA_WAIT_MS);
  try {
    const api = incusSandboxes(env, sandboxTurns(database));
    return await run({ db: database.db, api, sandboxes: new SandboxClient(api), clock: () => new Date() });
  } finally {
    await database.end();
  }
}

const LOGIN_POLL_MS = 500;

export async function withLoginDeps<T>(run: (deps: LoginDeps) => Promise<T>, env: Env = process.env): Promise<T> {
  required(env, "DATABASE_URL", "FACTORY_ENCRYPTION_KEY");
  const database = await openCurrentDatabase(env.DATABASE_URL as string, 2, schemaWaitMs("connectLogin"));
  try {
    return await run({
      db: database.db,
      keys: sealingKeysFrom(env),
      sandboxes: sandboxClient(database, env),
      groupId: incusConfig(env).groupId,
      provisionHash: baseProvision().hash,
      clock: () => new Date(),
      pollMs: LOGIN_POLL_MS,
      log: (msg, fields = {}) => console.error(JSON.stringify({ level: "info", component: "login", msg, ...fields })),
    });
  } finally {
    await database.end();
  }
}
