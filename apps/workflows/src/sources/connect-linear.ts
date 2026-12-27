import type { TaskAttempt } from "@factory/core";
import { type Db, ensureLinearWebhookSecret, patchSourceConnection, type SealingKeys, type SourcePatch, sourceConfig, sourceOutbound } from "@factory/db";
import { LINEAR_FAILED_LABEL, LINEAR_FACTORY_LABEL, linearLabelId, linearUnreachedDetail } from "@factory/sources";
import { type Fetch, type LinearClient, linearClient, LinearError, pollTargets, REPOSITORY_GROUP } from "@factory/sources/link";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { Refused } from "../failure";

export const ConnectLinearInput = z.strictObject({ savedAt: z.iso.datetime({ offset: true }) });
export type ConnectLinearInput = z.infer<typeof ConnectLinearInput>;

export interface ConnectLinearDeps {
  db: Db;
  keys: SealingKeys;
  /** Where Linear sends its webhooks. Null on a factory that polls, which asks Linear for none. */
  webhookOrigin: string | null;
  fetch?: Fetch;
  endpoint?: string;
}

export type ConnectLinearResult = { kind: "connected"; organization: string; webhookId: string | null } | { kind: "failed"; detail: string } | { kind: "superseded" };

const WEBHOOK_LABEL = "Marshal Factory";

const LABELS = [
  { name: LINEAR_FACTORY_LABEL, color: "#5e6ad2", isGroup: false },
  { name: LINEAR_FAILED_LABEL, color: "#eb5757", isGroup: false },
  { name: REPOSITORY_GROUP, color: "#95a2b3", isGroup: true },
] as const;

export const linearWebhookUrl = (publicUrl: string) => new URL("/api/linear/webhook", publicUrl).toString();

async function ensureLabels(client: LinearClient, organizationId: string): Promise<void> {
  for (const label of LABELS) {
    const named = await client.labelsNamed(label.name);
    if (named.some((l) => !l.archived)) continue;
    if (named.length > 0) throw new LinearError(`the ${label.name} label is archived in Linear; restore it in Linear's label settings`, "refused");
    const id = linearLabelId(organizationId, label.name);
    try {
      await client.createLabel({ id, ...label });
    } catch (error) {
      if (!(error instanceof LinearError) || !(await client.labelExists(id))) throw error;
    }
  }
}

async function publishWebhook(client: LinearClient, url: string, secret: string): Promise<{ id: string; duplicates: number }> {
  const existing = (await client.webhooks()).filter((hook) => hook.url === url);
  if (existing.length === 0) return { id: (await client.createWebhook({ url, secret, label: WEBHOOK_LABEL })).id, duplicates: 0 };
  for (const hook of existing) await client.updateWebhook(hook.id, { secret, label: WEBHOOK_LABEL });
  return { id: existing[0]!.id, duplicates: existing.length - 1 };
}

const NO_WEBHOOK = { id: null, url: null, duplicates: 0 };

/** Null when a newer save replaced this one. */
async function signedWebhook(deps: ConnectLinearDeps, client: LinearClient, url: string, savedAt: Date): Promise<{ id: string; url: string; duplicates: number } | null> {
  const secret = await ensureLinearWebhookSecret(deps.db, deps.keys, savedAt, randomBytes(32).toString("hex"));
  return secret ? { url, ...(await publishWebhook(client, url, secret)) } : null;
}

const failureDetail = (error: LinearError) => (error.kind === "auth" ? `Linear refused the API key: ${error.message}` : `Linear refused the setup: ${error.message}`);

const duplicateDetail = (duplicates: number, url: string | null) =>
  `Linear has ${duplicates + 1} webhooks for ${url}, so each event arrives more than once. Delete all but one in Linear's API settings.`;

const unreachedDetail = (error: unknown) => linearUnreachedDetail(error instanceof Error ? error.message : String(error));

/**
 * Settles the saved key as connected or failed. An outage throws so the queue retries the run, except on its last attempt,
 * which records the failure: a check nobody will retry must not read as Checking for good.
 */
export async function connectLinear(deps: ConnectLinearDeps, input: ConnectLinearInput, attempt: TaskAttempt): Promise<ConnectLinearResult> {
  const savedAt = new Date(input.savedAt);
  const [info, outbound] = await Promise.all([sourceConfig(deps.db, "linear"), sourceOutbound(deps.db, deps.keys, "linear", "candidate")]);
  if (!info || !outbound) throw new Refused("Linear is not saved; save it on /setup/linear");
  if (info.updatedAt.getTime() !== savedAt.getTime()) return { kind: "superseded" };
  const settle = (patch: SourcePatch<"linear">) => patchSourceConnection(deps.db, "linear", savedAt, patch);
  const fail = async (detail: string): Promise<ConnectLinearResult> => ((await settle({ state: "failed", detail })) ? { kind: "failed", detail } : { kind: "superseded" });
  const client = linearClient(outbound.apiKey, { ...(deps.fetch && { fetch: deps.fetch }), ...(deps.endpoint && { endpoint: deps.endpoint }) });
  try {
    const { organization } = await client.viewer();
    const previous = info.config.organizationId;
    if (previous && previous !== organization.id && (await pollTargets(deps.db, "linear")).open.length > 0) {
      return fail(`This key belongs to the ${organization.name} workspace, but jobs from the workspace the factory was connected to are still open, so the factory keeps using the key it had. Stop or finish them first, or paste a key from that workspace.`);
    }
    const webhook = deps.webhookOrigin === null ? NO_WEBHOOK : await signedWebhook(deps, client, linearWebhookUrl(deps.webhookOrigin), savedAt);
    if (!webhook) return { kind: "superseded" };
    await ensureLabels(client, organization.id);
    const config = { organizationId: organization.id, organizationName: organization.name, urlKey: organization.urlKey, webhookId: webhook.id, webhookUrl: webhook.url };
    if (!(await settle({ state: "connected", detail: webhook.duplicates > 0 ? duplicateDetail(webhook.duplicates, webhook.url) : null, config, promoteCandidate: true }))) return { kind: "superseded" };
    return { kind: "connected", organization: organization.name, webhookId: webhook.id };
  } catch (error) {
    if (error instanceof LinearError && error.kind !== "outage") return fail(failureDetail(error));
    if (attempt.last) return fail(unreachedDetail(error));
    throw error;
  }
}
