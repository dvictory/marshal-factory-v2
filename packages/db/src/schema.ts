// Adapted from render-examples/software-factory (MIT, © 2026 Render Services, Inc.), app/db/migrations/001_event_log.sql@21ce196
import type { ActorId, Autonomy, ControlReason, SlackKind, SlackMessageState, BaseSnapshotBuildId, ConnectedSource, ConnectionMethod, CredentialSource, HarnessFrom, HarnessId, JobId, LoginProviderId, LoginState, ProviderId, ChecksAtHead, DecisionRow, EvidenceSummary, ItemKey, LoopRounds, MergeMethod, MergeTrigger, ProvisionHash, Readable, Recipe, RecipeHash, RepoFullName, RetryRow, SandboxGroupId, SeatState, SandboxId, SnapshotId, Source, Stage, TurnId, TurnKind, TurnOutcome, TurnState, WarmKey, WarmSnapshotBuildId, WatchEnd } from "@factory/core";
import { CONNECTED_SOURCES, DEFAULT_BRANCH, HARNESS_FROM, HARNESS_IDS, SANDBOX_USD_PER_HOUR, SEAT_STATES } from "@factory/core";
import { CLOCK_TYPES, HUMAN_TYPES } from "@factory/events";
import { sql } from "drizzle-orm";
import type { PrFold } from "./pr-fold";
import type { QuestionRow } from "./question";
import type { ReactorFailureRow } from "./reactor-failures";
import { bigint, bigserial, boolean, check, customType, doublePrecision, index, integer, jsonb, pgEnum, pgTable, primaryKey, text, timestamp, unique, uniqueIndex, uuid } from "drizzle-orm/pg-core";

/** The human types as a SQL literal list. The partial index and listActivity share it, so the planner can prove the index covers the query. */
export const HUMAN_TYPE_LIST = sql.raw(HUMAN_TYPES.map((type) => `'${type}'`).join(", "));

export const CLOCK_TYPE_LIST = sql.raw(CLOCK_TYPES.map((type) => `'${type}'`).join(", "));

const SEAT_STATE_LIST = sql.raw(SEAT_STATES.map((state) => `'${state}'`).join(", "));
const HARNESS_LIST = sql.raw(HARNESS_IDS.map((harness) => `'${harness}'`).join(", "));
const HARNESS_FROM_LIST = sql.raw(HARNESS_FROM.map((from) => `'${from}'`).join(", "));

/** A transaction id. Text in TypeScript, so no precision is lost past 2^53. */
const xid8 = customType<{ data: string; driverData: string }>({ dataType: () => "xid8" });

export const events = pgTable(
  "events",
  {
    seq: bigserial("seq", { mode: "number" }).primaryKey(),
    tx: xid8("tx").notNull().default(sql`pg_current_xact_id()`),
    stream: text("stream").notNull(),
    streamVersion: integer("stream_version").notNull(),
    job: text("job"),
    type: text("type").notNull(),
    version: integer("version").notNull(),
    source: text("source").notNull(),
    idempotencyKey: text("idempotency_key").unique(),
    payload: jsonb("payload").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique("events_stream_version").on(t.stream, t.streamVersion), index("events_job_order").on(t.job, t.tx, t.seq).where(sql`${t.job} is not null`),
    index("events_deliveries").on(t.seq).where(sql`${t.type} = 'delivery.recorded'`),
    index("events_deliveries_by_source").on(sql`split_part(${t.stream}, ':', 2)`, t.seq).where(sql`${t.type} = 'delivery.recorded'`),
    index("events_activity").on(t.seq).where(sql`${t.type} in (${HUMAN_TYPE_LIST})`),
    index("events_clock").on(t.createdAt).where(sql`${t.type} in (${CLOCK_TYPE_LIST})`),
  ],
);

/** Primary data, not a projection: db:rebuild leaves it alone, so replayed jobs still find their repo. */
export const repos = pgTable(
  "repos",
  {
    fullName: text("full_name").$type<RepoFullName>().primaryKey(),
    enabled: boolean("enabled").notNull().default(true),
    autonomy: text("autonomy").$type<Autonomy>().notNull().default("auto"),
    maxRunning: integer("max_running"),
    defaultHarness: text("default_harness").$type<HarnessId>(),
    defaultModel: text("default_model"),
    requireBugbot: boolean("require_bugbot").notNull().default(false),
    /** The branch the repo's jobs start from and merge into, whatever branch GitHub calls the default. */
    defaultBranch: text("default_branch").notNull().default(DEFAULT_BRANCH),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check("repos_autonomy", sql`${t.autonomy} in ('off', 'trial', 'auto')`),
    check("repos_max_running", sql`${t.maxRunning} > 0`),
    check("repos_default_harness", sql`${t.defaultHarness} in (${HARNESS_LIST})`),
    check("repos_default_model", sql`${t.defaultModel} is null or ${t.defaultHarness} is not null`),
  ],
);

/**
 * Primary data, not a projection: the one row of factory-wide settings. `settings.changed` records each change on the
 * `settings:workspace` stream, but a seeded row has no fact, so db:rebuild leaves the row alone.
 */
export const settings = pgTable(
  "settings",
  {
    id: text("id").primaryKey().default("workspace"),
    defaultHarness: text("default_harness").$type<HarnessId>().notNull(),
    defaultModel: text("default_model"),
    maxRunning: integer("max_running").notNull(),
    computeUsdPerHour: doublePrecision("compute_usd_per_hour").notNull().default(SANDBOX_USD_PER_HOUR),
    updatedBy: text("updated_by").$type<ActorId>(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check("settings_one_row", sql`${t.id} = 'workspace'`),
    check("settings_default_harness", sql`${t.defaultHarness} in (${HARNESS_LIST})`),
    check("settings_max_running", sql`${t.maxRunning} > 0`),
    check("settings_compute_rate", sql`${t.computeUsdPerHour} >= 0`),
  ],
);

/** Primary data: each recipe a repo's default branch has held, named by the sha256 of its canonical text. A row never changes. */
export const recipes = pgTable("recipes", {
  hash: text("hash").$type<RecipeHash>().primaryKey(),
  recipe: jsonb("recipe").$type<Recipe>().notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Primary data: the latest read of each repo's RECIPE_PATH on `branch`, its default branch then. An invalid file sets `error` and keeps the last good
 * `recipe_hash`; no file at all clears both.
 */
export const repoRecipes = pgTable("repo_recipes", {
  repo: text("repo")
    .$type<RepoFullName>()
    .primaryKey()
    .references(() => repos.fullName),
  recipeHash: text("recipe_hash")
    .$type<RecipeHash>()
    .references(() => recipes.hash),
  branch: text("branch").notNull().default(DEFAULT_BRANCH),
  mainSha: text("main_sha").notNull(),
  error: text("error"),
  readAt: timestamp("read_at", { withTimezone: true }).notNull(),
  /** sha256 of the `path:sha` lines of the files at `main_sha` the recipe's warm key names (`warmFileLines`), or `truncated:<main_sha>`; null without a recipe. */
  warmFiles: text("warm_files"),
});

/** Primary data: the owner's secrets for a repo's setup, each value sealed with its repo and name as associated data. */
export const repoSecrets = pgTable(
  "repo_secrets",
  {
    repo: text("repo")
      .$type<RepoFullName>()
      .notNull()
      .references(() => repos.fullName),
    name: text("name").notNull(),
    sealed: text("sealed").notNull(),
    /** The recipe's checks, which run the agent's code, get this secret too. Off until the owner turns it on. */
    checks: boolean("checks").notNull().default(false),
    updatedBy: text("updated_by").$type<ActorId>().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.repo, t.name] })],
);

/** Projection of the job streams; rebuilt from events by `bun run db:rebuild`. */
export const jobs = pgTable(
  "jobs",
  {
    id: text("id").primaryKey(),
    source: text("source").$type<Source>().notNull(),
    key: text("key").notNull(),
    title: text("title").notNull(),
    repo: text("repo")
      .notNull()
      .references(() => repos.fullName),
    stage: text("stage").$type<Stage>().notNull(),
    stageAt: timestamp("stage_at", { withTimezone: true }).notNull(),
    stageEventId: text("stage_event_id"),
    /** 0 until the first attempt starts. */
    attempt: integer("attempt").notNull(),
    /** Null for jobs claimed before job.claimed carried the task. */
    task: text("task"),
    prNumber: integer("pr_number"),
    prUrl: text("pr_url"),
    prHead: text("pr_head"),
    question: jsonb("question").$type<QuestionRow>(),
    /** When the one stop of the job was recorded (control.requested kind stop); the board shows Stopping until the job is terminal. */
    stopRequestedAt: timestamp("stop_requested_at", { withTimezone: true }),
    prState: text("pr_state").$type<"open" | "closed" | "merged">(),
    checks: jsonb("checks").$type<Readable<ChecksAtHead>>(),
    /** The latest checks.finished of the attempt, summarized for cards. */
    evidence: jsonb("evidence").$type<EvidenceSummary>(),
    prHeadOwned: boolean("pr_head_owned"),
    prMergeable: text("pr_mergeable").$type<"mergeable" | "conflicting" | "unknown">(),
    rounds: jsonb("rounds").$type<LoopRounds>().notNull().default(sql`'{"ciFix":0,"conflict":0,"review":0}'::jsonb`),
    decision: jsonb("decision").$type<DecisionRow>(),
    merging: text("merging"),
    retry: jsonb("retry").$type<RetryRow>(),
    dismissedItem: text("dismissed_item").$type<ItemKey>(),
    reactorFailure: jsonb("reactor_failure").$type<ReactorFailureRow>(),
    driver: text("driver"),
    driverSince: timestamp("driver_since", { withTimezone: true }),
    driverActiveAt: timestamp("driver_active_at", { withTimezone: true }),
    harness: text("harness").$type<HarnessId>().notNull().default("claude"),
    model: text("model"),
    harnessFrom: text("harness_from").$type<HarnessFrom>(),
    claimedAt: timestamp("claimed_at", { withTimezone: true }).notNull(),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    /** The transaction that wrote the job's job.claimed event. */
    claimTx: xid8("claim_tx"),
    /** The newest request, start or end of any of the job's turns. */
    turnActivityAt: timestamp("turn_activity_at", { withTimezone: true }),
    /** The job stream's version through which every event was folded into the card facts: a lower value than the stream's head means a build without the facts wrote the rest, and repairBoardFacts refolds it. */
    factsVersion: integer("facts_version").notNull().default(0),
  },
  (t) => [
    index("jobs_claimed").on(t.claimedAt.desc().nullsFirst(), t.id.desc().nullsFirst()),
    index("jobs_board").on(t.stageAt.desc().nullsFirst(), t.id).where(sql`${t.archivedAt} is null`),
    check("jobs_harness_from", sql`${t.harnessFrom} in (${HARNESS_FROM_LIST})`),
  ],
);

export const merges = pgTable(
  "merges",
  {
    job: text("job").notNull(),
    attempt: integer("attempt").notNull(),
    number: integer("number").notNull(),
    sha: text("sha"),
    via: text("via").$type<"human" | "factory">().notNull(),
    by: text("by"),
    at: timestamp("at", { withTimezone: true }).notNull(),
    headSha: text("head_sha"),
    method: text("method").$type<MergeMethod>(),
    trigger: text("trigger").$type<MergeTrigger>(),
    mainBefore: text("main_before"),
    watchState: text("watch_state").$type<WatchEnd | "reverting" | "retrying">(),
    watchDetail: text("watch_detail"),
    comparedSha: text("compared_sha"),
    revertNumber: integer("revert_number"),
    revertRetried: boolean("revert_retried").notNull().default(false),
  },
  (t) => [primaryKey({ columns: [t.job, t.attempt] })],
);

export const attempts = pgTable(
  "attempts",
  {
    job: text("job").notNull(),
    n: integer("n").notNull(),
    sandboxName: text("sandbox_name"),
    sandboxId: text("sandbox_id").$type<SandboxId>(),
    snapshotId: text("snapshot_id").$type<SnapshotId>(),
    workspacePath: text("workspace_path"),
    /** The branch the attempt works from, pinned when it reserved its sandbox. */
    baseBranch: text("base_branch").notNull().default(DEFAULT_BRANCH),
    baseSha: text("base_sha"),
    sessionId: text("session_id"),
    keepUntil: timestamp("keep_until", { withTimezone: true }),
    /** A sandbox.released named this attempt. */
    sandboxReleased: boolean("sandbox_released").notNull().default(false),
    /** The attempt dispatched a PR for some turn. */
    prDispatched: boolean("pr_dispatched").notNull().default(false),
    /** A person asked for a command in the attempt's sandbox. */
    hasCommands: boolean("has_commands").notNull().default(false),
    /** The step and exit code of the attempt's first failed workspace.set_up. */
    setupStep: text("setup_step"),
    setupExitCode: integer("setup_exit_code"),
    /** The attempt stream's version through which every event was folded into the card facts, as jobs.facts_version is for the job stream. */
    factsVersion: integer("facts_version").notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.job, t.n] })],
);

export const turns = pgTable(
  "turns",
  {
    id: text("id").$type<TurnId>().primaryKey(),
    job: text("job").notNull(),
    attempt: integer("attempt").notNull(),
    n: integer("n").notNull(),
    kind: text("kind").$type<TurnKind>().notNull(),
    prompt: text("prompt").notNull(),
    model: text("model"),
    state: text("state").$type<TurnState>().notNull(),
    runId: text("run_id"),
    generation: integer("generation"),
    sandboxId: text("sandbox_id").$type<SandboxId>(),
    deadline: timestamp("deadline", { withTimezone: true }),
    credential: text("credential").$type<CredentialSource>(),
    sessionId: text("session_id"),
    sessionCostUsd: doublePrecision("session_cost_usd"),
    outcome: text("outcome").$type<TurnOutcome>(),
    lastSeq: integer("last_seq"),
    costUsd: doublePrecision("cost_usd"),
    inputTokens: bigint("input_tokens", { mode: "number" }),
    outputTokens: bigint("output_tokens", { mode: "number" }),
    cacheReadTokens: bigint("cache_read_tokens", { mode: "number" }),
    cacheWriteTokens: bigint("cache_write_tokens", { mode: "number" }),
    requestedAt: timestamp("requested_at", { withTimezone: true }).notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    /** prStateOf's fold over the turn's PR facts (pr.dispatched, pr.pushing, pr.failed, pr.opened), so the board reads the turn's PR state and failure without the log. */
    prFold: jsonb("pr_fold").$type<PrFold>().notNull().default(sql`'{"state":"none","failure":null,"latest":null,"failedRuns":{},"dispatchedRuns":[]}'::jsonb`),
  },
  (t) => [
    unique("turns_job_attempt_n").on(t.job, t.attempt, t.n),
    check("turns_tokens_all_or_none", sql`num_nulls(${t.inputTokens}, ${t.outputTokens}, ${t.cacheReadTokens}, ${t.cacheWriteTokens}) in (0, 4)`),
  ],
);

/** Better Auth's user, session, account and verification models; property names are its field names. */
export const users = pgTable("users", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: boolean("email_verified").notNull().default(false),
  image: text("image"),
  githubLogin: text("github_login").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const sessions = pgTable(
  "sessions",
  {
    id: text("id").primaryKey(),
    token: text("token").notNull().unique(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("sessions_user").on(t.userId)],
);

export const accounts = pgTable(
  "accounts",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    providerId: text("provider_id").notNull(),
    accountId: text("account_id").notNull(),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: timestamp("access_token_expires_at", { withTimezone: true }),
    refreshTokenExpiresAt: timestamp("refresh_token_expires_at", { withTimezone: true }),
    scope: text("scope"),
    password: text("password"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique("accounts_provider_account").on(t.providerId, t.accountId), uniqueIndex("accounts_user_provider").on(t.userId, t.providerId)],
);

export const verifications = pgTable(
  "verifications",
  {
    id: text("id").primaryKey(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("verifications_identifier").on(t.identifier)],
);

/** A projection of the `member:<login>` streams: one row per invited login, kept after removal so it can be invited again. */
export const members = pgTable(
  "members",
  {
    login: text("login").primaryKey(),
    state: text("state").$type<SeatState>().notNull(),
    githubId: text("github_id"),
    githubLogin: text("github_login"),
    tokenHash: text("token_hash"),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    invitedBy: text("invited_by").$type<ActorId>().notNull(),
    invitedAt: timestamp("invited_at", { withTimezone: true }).notNull(),
    joinedAt: timestamp("joined_at", { withTimezone: true }),
    removedAt: timestamp("removed_at", { withTimezone: true }),
    version: integer("version").notNull(),
  },
  (t) => [
    uniqueIndex("members_active_github_id").on(t.githubId).where(sql`${t.state} = 'active'`),
    check("members_state", sql`${t.state} in (${SEAT_STATE_LIST})`),
    check("members_invited_has_token", sql`${t.state} <> 'invited' or (${t.tokenHash} is not null and ${t.expiresAt} is not null)`),
    check("members_active_has_account", sql`${t.state} <> 'active' or ${t.githubId} is not null`),
  ],
);

/** Better Auth's passkey model: `publicKey` is the base64 COSE key, `transports` a comma-separated list. */
export const passkeys = pgTable(
  "passkeys",
  {
    id: text("id").primaryKey(),
    name: text("name"),
    publicKey: text("public_key").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    credentialID: text("credential_id").notNull().unique(),
    counter: integer("counter").notNull(),
    deviceType: text("device_type").notNull(),
    backedUp: boolean("backed_up").notNull(),
    transports: text("transports"),
    aaguid: text("aaguid"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
  },
  (t) => [index("passkeys_user").on(t.userId)],
);

/** Logins can be reassigned on GitHub; ids cannot. */
export const ownerBinding = pgTable(
  "owner_binding",
  {
    singleton: boolean("singleton").primaryKey().default(true),
    githubId: text("github_id").notNull(),
    githubLogin: text("github_login").notNull(),
    boundAt: timestamp("bound_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check("owner_binding_one_row", sql`${t.singleton}`)],
);

export const githubApp = pgTable(
  "github_app",
  {
    singleton: boolean("singleton").primaryKey().default(true),
    appId: integer("app_id").notNull(),
    slug: text("slug").notNull(),
    htmlUrl: text("html_url").notNull(),
    ownerLogin: text("owner_login").notNull(),
    clientId: text("client_id").notNull(),
    secrets: text("secrets").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    /**
     * The App's first signed delivery: the setup page's proof that the webhook has worked. Retention
     * prunes `delivery.recorded` events, so the log alone cannot tell a quiet factory from one GitHub never reached.
     */
    firstDeliveryAt: timestamp("first_delivery_at", { withTimezone: true }),
  },
  (t) => [check("github_app_one_row", sql`${t.singleton}`)],
);

/**
 * How each Reset webhook press ended, keyed by the press's request id, so the setup page reads its own run's result
 * instead of guessing from the stored secret. `outcome` is configured, no_hook or failed; `detail` says why for the last two.
 */
export const webhookRuns = pgTable(
  "webhook_runs",
  {
    requestId: text("request_id").primaryKey(),
    outcome: text("outcome").notNull(),
    detail: text("detail"),
    finishedAt: timestamp("finished_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check("webhook_runs_outcome", sql`${t.outcome} in ('configured', 'no_hook', 'failed')`), index("webhook_runs_finished_at").on(t.finishedAt)],
);

export const connections = pgTable(
  "connections",
  {
    provider: text("provider").$type<ProviderId>().primaryKey(),
    method: text("method").$type<ConnectionMethod>().notNull(),
    secret: text("secret").notNull(),
    hint: text("hint").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    updatedBy: text("updated_by").$type<ActorId>().notNull(),
  },
  (t) => [check("connections_provider", sql`${t.provider} in ('claude', 'codex', 'cursor', 'grok')`), check("connections_method", sql`${t.method} in ('api_key', 'subscription')`)],
);

const CONNECTED_SOURCE_LIST = sql.raw(CONNECTED_SOURCES.map((source) => `'${source}'`).join(", "));

/** A Slack or Linear account a factory user proved they control. It names who acts, and never admits anyone: admission reads only `accounts`. */
export const identityLinks = pgTable(
  "identity_links",
  {
    provider: text("provider").$type<ConnectedSource>().notNull(),
    externalId: text("external_id").notNull(),
    workspaceId: text("workspace_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    displayName: text("display_name").notNull(),
    linkedAt: timestamp("linked_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.provider, t.externalId] }),
    unique("identity_links_user_provider").on(t.userId, t.provider),
    check("identity_links_provider", sql`${t.provider} in (${CONNECTED_SOURCE_LIST})`),
  ],
);

/** The factory's connection to Linear or Slack. The web app may unseal `inbound` (verifying and linking); only Workflow tasks unseal `outbound` (writing). */
export const sourceConnections = pgTable(
  "source_connections",
  {
    source: text("source").$type<ConnectedSource>().primaryKey(),
    config: jsonb("config").notNull(),
    inbound: text("inbound").notNull(),
    outbound: text("outbound").notNull(),
    candidate: text("candidate"),
    state: text("state").$type<SourceConnectionState>().notNull(),
    detail: text("detail"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    updatedBy: text("updated_by").$type<ActorId>().notNull(),
  },
  (t) => [
    check("source_connections_source", sql`${t.source} in (${CONNECTED_SOURCE_LIST})`),
    check("source_connections_state", sql`${t.state} in ('connecting', 'connected', 'failed')`),
  ],
);

export type SourceConnectionState = "connecting" | "connected" | "failed";

export const slackMessages = pgTable(
  "slack_messages",
  {
    id: text("id").primaryKey(),
    itemKey: text("item_key").$type<ItemKey>().notNull().unique(),
    job: text("job").$type<JobId>().notNull(),
    kind: text("kind").$type<SlackKind>().notNull(),
    channel: text("channel").notNull(),
    ts: text("ts"),
    state: text("state").$type<SlackMessageState>().notNull(),
    fingerprint: text("fingerprint").notNull(),
    resolution: text("resolution"),
    pendingAt: timestamp("pending_at", { withTimezone: true }),
    firstClaimedAt: timestamp("first_claimed_at", { withTimezone: true }).notNull(),
    claimedAt: timestamp("claimed_at", { withTimezone: true }).notNull(),
    claimedBy: text("claimed_by").notNull(),
    failures: integer("failures").notNull().default(0),
    lastError: text("last_error"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (t) => [check("slack_messages_state", sql`${t.state} in ('posting', 'open', 'resolved')`), index("slack_messages_unresolved").on(t.state).where(sql`${t.state} <> 'resolved'`), index("slack_messages_job").on(t.job)],
);

export const connectionLogins = pgTable(
  "connection_logins",
  {
    id: uuid("id").primaryKey(),
    provider: text("provider").$type<LoginProviderId>().notNull(),
    state: text("state").$type<LoginState>().notNull(),
    url: text("url"),
    userCode: text("user_code"),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    error: text("error"),
    sandboxId: text("sandbox_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check("connection_logins_state", sql`${t.state} in ('starting', 'waiting', 'approved', 'failed', 'expired', 'cancelled')`)],
);

export const BASE_SNAPSHOT_STATUSES = ["building", "ready", "failed", "gone"] as const;
export const baseSnapshotStatus = pgEnum("base_snapshot_status", BASE_SNAPSHOT_STATUSES);

export const baseSnapshots = pgTable(
  "base_snapshots",
  {
    id: text("id").$type<BaseSnapshotBuildId>().primaryKey(),
    provisionHash: text("provision_hash").$type<ProvisionHash>().notNull(),
    status: baseSnapshotStatus("status").notNull().default("building"),
    sandboxId: text("sandbox_id").$type<SandboxId>(),
    sandboxGroupId: text("sandbox_group_id").$type<SandboxGroupId>(),
    snapshotId: text("snapshot_id").$type<SnapshotId>(),
    error: text("error"),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    retiredAt: timestamp("retired_at", { withTimezone: true }),
    leaseOwner: text("lease_owner"),
    heartbeatAt: timestamp("heartbeat_at", { withTimezone: true }),
  },
  (t) => [
    check("base_snapshots_finished_iff_settled", sql`(${t.status} = 'building') = (${t.finishedAt} is null)`),
    check("base_snapshots_ready_has_snapshot", sql`${t.status} not in ('ready', 'gone') or (${t.snapshotId} is not null and ${t.sandboxGroupId} is not null)`),
    check("base_snapshots_retired_iff_gone", sql`(${t.status} = 'gone') = (${t.retiredAt} is not null)`),
    check("base_snapshots_failed_has_error", sql`${t.status} <> 'failed' or ${t.error} is not null`),
    check("base_snapshots_building_has_lease", sql`${t.status} <> 'building' or (${t.leaseOwner} is not null and ${t.heartbeatAt} is not null and ${t.sandboxGroupId} is not null)`),
    uniqueIndex("base_snapshots_one_building").on(t.provisionHash, t.sandboxGroupId).where(sql`${t.status} = 'building'`),
    index("base_snapshots_ready").on(t.provisionHash, t.sandboxGroupId, t.finishedAt.desc()).where(sql`${t.status} = 'ready'`),
  ],
);

/**
 * Primary data: one row per warm snapshot build of a repo, the base snapshot plus main's toolchains and caches after the
 * recipe's setup ran without secrets. The lease columns work as in `base_snapshots`; a repo builds one at a time per group.
 */
export const warmSnapshots = pgTable(
  "warm_snapshots",
  {
    id: text("id").$type<WarmSnapshotBuildId>().primaryKey(),
    repo: text("repo")
      .$type<RepoFullName>()
      .notNull()
      .references(() => repos.fullName),
    warmKey: text("warm_key").$type<WarmKey>().notNull(),
    recipeHash: text("recipe_hash")
      .$type<RecipeHash>()
      .notNull()
      .references(() => recipes.hash),
    provisionHash: text("provision_hash").$type<ProvisionHash>().notNull(),
    mainSha: text("main_sha").notNull(),
    status: baseSnapshotStatus("status").notNull().default("building"),
    sandboxId: text("sandbox_id").$type<SandboxId>(),
    sandboxGroupId: text("sandbox_group_id").$type<SandboxGroupId>().notNull(),
    snapshotId: text("snapshot_id").$type<SnapshotId>(),
    error: text("error"),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    retiredAt: timestamp("retired_at", { withTimezone: true }),
    /** When the sandbox host confirmed the retired snapshot deleted; null on a `gone` row means reconcile still owes the delete. */
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    leaseOwner: text("lease_owner"),
    heartbeatAt: timestamp("heartbeat_at", { withTimezone: true }),
  },
  (t) => [
    check("warm_snapshots_finished_iff_settled", sql`(${t.status} = 'building') = (${t.finishedAt} is null)`),
    check("warm_snapshots_ready_has_snapshot", sql`${t.status} not in ('ready', 'gone') or ${t.snapshotId} is not null`),
    check("warm_snapshots_retired_iff_gone", sql`(${t.status} = 'gone') = (${t.retiredAt} is not null)`),
    check("warm_snapshots_deleted_only_gone", sql`${t.deletedAt} is null or ${t.status} = 'gone'`),
    check("warm_snapshots_failed_has_error", sql`${t.status} <> 'failed' or ${t.error} is not null`),
    check("warm_snapshots_building_has_lease", sql`${t.status} <> 'building' or (${t.leaseOwner} is not null and ${t.heartbeatAt} is not null)`),
    uniqueIndex("warm_snapshots_one_building").on(t.repo, t.sandboxGroupId).where(sql`${t.status} = 'building'`),
    index("warm_snapshots_by_key").on(t.repo, t.warmKey, t.sandboxGroupId, t.startedAt.desc()),
    index("warm_snapshots_ready").on(t.repo, t.recipeHash, t.provisionHash, t.sandboxGroupId, t.finishedAt.desc()).where(sql`${t.status} = 'ready'`),
    index("warm_snapshots_undeleted").on(t.retiredAt).where(sql`${t.status} = 'gone' and ${t.deletedAt} is null`),
  ],
);

export const LLM_CALL_ENDS = ["complete", "upstream_status", "client_gone", "upstream_error", "timeout"] as const;
export type LlmCallEnd = (typeof LLM_CALL_ENDS)[number];

export const llmCalls = pgTable(
  "llm_calls",
  {
    id: text("id").primaryKey(),
    turnId: text("turn_id").$type<TurnId>().notNull(),
    endpoint: text("endpoint").$type<"messages" | "count_tokens">().notNull(),
    model: text("model").notNull(),
    costNanoUsd: bigint("cost_nano_usd", { mode: "number" }).notNull(),
    usage: jsonb("usage"),
    end: text("end_reason").$type<LlmCallEnd>(),
    upstreamStatus: integer("upstream_status"),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    settledAt: timestamp("settled_at", { withTimezone: true }),
  },
  (t) => [
    check("llm_calls_settled_iff_ended", sql`(${t.settledAt} is null) = (${t.end} is null)`),
    check("llm_calls_cost_nonnegative", sql`${t.costNanoUsd} >= 0`),
    index("llm_calls_turn").on(t.turnId),
  ],
);

/** A turn whose model access is closed: `end_turn` writes it before it sums the ledger, and admission refuses a turn that has one. Not a projection, so `db:rebuild` keeps it. */
export const llmClosedTurns = pgTable("llm_closed_turns", {
  turnId: text("turn_id").$type<TurnId>().primaryKey(),
  closedAt: timestamp("closed_at", { withTimezone: true }).notNull().defaultNow(),
});

export const authTables = { user: users, session: sessions, account: accounts, verification: verifications, passkey: passkeys };

/** Read and written by no code since `task_runs` counts attempts. It stays because migrations are additive. */
export const taskAttempts = pgTable(
  "task_attempts",
  {
    runId: text("run_id").primaryKey(),
    attempts: integer("attempts").notNull().default(1),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    lastAt: timestamp("last_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("task_attempts_last_at").on(t.lastAt)],
);

export const taskRunState = pgEnum("task_run_state", ["pending", "running", "succeeded", "failed", "canceled"]);

/**
 * The task queue. A run waits here until a worker claims it, so work past the worker cap is only a longer list of pending
 * rows. A running row is leased: a worker that stops renewing loses the run to the next claim.
 */
export const taskRuns = pgTable(
  "task_runs",
  {
    id: text("id").primaryKey(),
    task: text("task").notNull(),
    args: jsonb("args").$type<unknown[]>().notNull(),
    /** Cleared when a new run takes the key over after `TASK_KEY_MS`. */
    idempotencyKey: text("idempotency_key").unique("task_runs_idempotency_key"),
    state: taskRunState("state").notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    runAfter: timestamp("run_after", { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    leaseOwner: text("lease_owner"),
    leaseUntil: timestamp("lease_until", { withTimezone: true }),
    result: jsonb("result"),
    error: text("error"),
  },
  (t) => [
    index("task_runs_pending").on(t.runAfter, t.createdAt).where(sql`state = 'pending'`),
    index("task_runs_running").on(t.leaseUntil).where(sql`state = 'running'`),
    index("task_runs_finished").on(t.finishedAt).where(sql`finished_at is not null`),
    check("task_runs_lease", sql`(state = 'running') = (lease_owner is not null and lease_until is not null)`),
  ],
);

export const heartbeats = pgTable("heartbeats", {
  name: text("name").primaryKey(),
  at: timestamp("at", { withTimezone: true }).notNull(),
  detail: jsonb("detail").notNull(),
});

export const jobWakes = pgTable("job_wakes", {
  job: text("job").primaryKey(),
  wakeAt: timestamp("wake_at", { withTimezone: true }),
  hintedAt: timestamp("hinted_at", { withTimezone: true }),
  /** When reconcile last kicked the wake: a due wake kicked again and again sorts behind one never kicked. */
  kickedAt: timestamp("kicked_at", { withTimezone: true }),
  /** Since when the job, between turns of its attempt, waits for a slot: it queues as a follow-up ahead of new jobs. */
  slotWantedAt: timestamp("slot_wanted_at", { withTimezone: true }),
  version: bigint("version", { mode: "number" }).notNull(),
});

export const prunedJobs = pgTable(
  "pruned_jobs",
  {
    id: text("id").primaryKey(),
    source: text("source").$type<Source>().notNull(),
    repo: text("repo").$type<RepoFullName>().notNull(),
    title: text("title").notNull(),
    harness: text("harness").$type<HarnessId>().notNull(),
    model: text("model"),
    stage: text("stage").$type<Stage>().notNull(),
    attempts: integer("attempts").notNull(),
    prNumber: integer("pr_number"),
    prUrl: text("pr_url"),
    /** Why the last attempt was stopped, when it was; `stopReasonOf` reads it from the events this row outlives. */
    stopReason: text("stop_reason").$type<ControlReason>(),
    claimedAt: timestamp("claimed_at", { withTimezone: true }).notNull(),
    finishedAt: timestamp("finished_at", { withTimezone: true }).notNull(),
    archivedAt: timestamp("archived_at", { withTimezone: true }).notNull(),
    prunedAt: timestamp("pruned_at", { withTimezone: true }).notNull().defaultNow(),
    awake: jsonb("awake").notNull(),
    awakeUntil: timestamp("awake_until", { withTimezone: true }),
  },
  (t) => [index("pruned_jobs_awake_until").on(t.awakeUntil)],
);

export const prunedTurns = pgTable(
  "pruned_turns",
  {
    id: text("id").$type<TurnId>().primaryKey(),
    job: text("job").notNull(),
    attempt: integer("attempt").notNull(),
    n: integer("n").notNull(),
    kind: text("kind").$type<TurnKind>().notNull(),
    repo: text("repo").$type<RepoFullName>().notNull(),
    harness: text("harness").$type<HarnessId>().notNull(),
    model: text("model"),
    outcome: text("outcome").$type<TurnOutcome>(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    costUsd: doublePrecision("cost_usd"),
    inputTokens: bigint("input_tokens", { mode: "number" }),
    outputTokens: bigint("output_tokens", { mode: "number" }),
    cacheReadTokens: bigint("cache_read_tokens", { mode: "number" }),
    cacheWriteTokens: bigint("cache_write_tokens", { mode: "number" }),
  },
  (t) => [index("pruned_turns_job").on(t.job), index("pruned_turns_ended_at").on(t.endedAt)],
);

export const retentionCursor = pgTable(
  "retention_cursor",
  {
    id: text("id").primaryKey().default("retention"),
    afterAt: timestamp("after_at", { withTimezone: true }).notNull(),
    afterJob: text("after_job").$type<JobId>().notNull(),
  },
  (t) => [check("retention_cursor_one_row", sql`${t.id} = 'retention'`)],
);
