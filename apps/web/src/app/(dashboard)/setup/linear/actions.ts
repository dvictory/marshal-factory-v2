"use server";

import { connectLinearKey, RepoFullName } from "@factory/core";
import { isEnabledRepo, lockSourceConnection, patchSourceConnection, recordSourceSaved, saveSourceCandidate, sourceConfig } from "@factory/db";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requireCan } from "../../../../principal";
import { db, sealingKey, tasks } from "../../../../services";

export type LinearField = "apiKey" | "defaultRepo" | "oauthClientId" | "oauthClientSecret";
/** `field` names the input a refusal is about. */
export type LinearFormState = { kind: "idle" } | { kind: "checking" } | { kind: "saved" } | { kind: "error"; message: string; field?: LinearField; fields?: Partial<Record<LinearField, string>> };

/** Linear's personal API keys start lin_api_. Checking the shape here saves a round trip to Linear for a pasted typo. */
const API_KEY = /^lin_api_[A-Za-z0-9]{4,}$/;

const NOT_STARTED = "The check did not start: the task queue could not be reached. Click Check again in a minute.";

const field = (form: FormData, name: string) => String(form.get(name) ?? "").trim();

async function startCheck(savedAt: Date, recheckedAt: Date | null): Promise<LinearFormState> {
  try {
    await (await tasks()).start("connectLinear", [{ savedAt: savedAt.toISOString() }], connectLinearKey(savedAt, recheckedAt));
  } catch (error) {
    console.error(JSON.stringify({ level: "warn", component: "web", msg: "connectLinear did not start", error: String(error) }));
    // No check is running, so the connection must not read Checking until a check that never comes. A late start still wins: its result patches the same save.
    await patchSourceConnection(db().db, "linear", savedAt, { state: "failed", detail: NOT_STARTED });
    revalidatePath("/setup/linear");
    return { kind: "error", message: `Saved, but ${NOT_STARTED.charAt(0).toLowerCase()}${NOT_STARTED.slice(1)}` };
  }
  return { kind: "checking" };
}

export async function saveLinear(_previous: LinearFormState, form: FormData): Promise<LinearFormState> {
  const owner = await requireCan("change_settings");
  const requestId = z.uuid().safeParse(form.get("requestId"));
  if (!requestId.success) return { kind: "error", message: "The form is incomplete. Reload the page." };
  const apiKey = field(form, "apiKey");
  const oauthClientId = field(form, "oauthClientId") || null;
  const oauthClientSecret = field(form, "oauthClientSecret") || null;
  const repo = field(form, "defaultRepo");
  const defaultRepo = repo ? RepoFullName.safeParse(repo) : null;
  // Both shape checks run before either refuses, so one submit names every field to fix.
  const fields: Partial<Record<LinearField, string>> = {};
  if (apiKey && !API_KEY.test(apiKey)) fields.apiKey = "A Linear API key starts with lin_api_. Copy it from Linear's Settings, Security and access.";
  if (defaultRepo && (!defaultRepo.success || !(await isEnabledRepo(db().db, defaultRepo.data)))) fields.defaultRepo = "Pick an enabled repository as the default.";
  const refused = Object.entries(fields) as [LinearField, string][];
  if (refused.length > 0) {
    const [[first, message]] = refused as [[LinearField, string], ...[LinearField, string][]];
    return { kind: "error", message: refused.length > 1 ? `Nothing was saved: ${refused.length} fields need a fix.` : message, field: first, fields };
  }
  const saved = await db().db.transaction(async (tx): Promise<LinearFormState | Date> => {
    const current = await lockSourceConnection(tx, sealingKey(), "linear");
    const sameClient = oauthClientId === (current?.config.oauthClientId ?? null);
    if (!apiKey) {
      if (!current) return { kind: "error", message: "Paste a Linear API key.", field: "apiKey" };
      if (!sameClient || oauthClientSecret) return { kind: "error", message: "Paste the API key again to change the OAuth client.", field: "apiKey" };
      await patchSourceConnection(tx, "linear", null, { config: { defaultRepo: defaultRepo?.data ?? null } });
      return { kind: "saved" };
    }
    const clientSecret = oauthClientId ? (oauthClientSecret ?? (sameClient ? (current?.inbound.oauthClientSecret ?? null) : null)) : null;
    if (oauthClientId && !clientSecret) return { kind: "error", message: "Paste the OAuth client secret that goes with the client ID.", field: "oauthClientSecret" };
    if (!(await recordSourceSaved(tx, "linear", owner.actor, requestId.data))) return { kind: "saved" };
    const config = current?.config;
    const { updatedAt } = await saveSourceCandidate(
      tx,
      sealingKey(),
      "linear",
      {
        config: {
          organizationId: config?.organizationId ?? null,
          organizationName: config?.organizationName ?? null,
          urlKey: config?.urlKey ?? null,
          webhookId: config?.webhookId ?? null,
          webhookUrl: config?.webhookUrl ?? null,
          defaultRepo: defaultRepo?.data ?? null,
          oauthClientId,
        },
        inbound: { webhookSecret: current?.inbound.webhookSecret ?? null, oauthClientSecret: clientSecret },
        outbound: { apiKey },
        state: "connecting",
      },
      owner.actor,
    );
    return updatedAt;
  });
  revalidatePath("/setup/linear");
  return saved instanceof Date ? startCheck(saved, null) : saved;
}

export async function checkLinearAgain(): Promise<LinearFormState> {
  await requireCan("change_settings");
  const info = await sourceConfig(db().db, "linear");
  if (!info) return { kind: "error", message: "Paste a Linear API key." };
  await patchSourceConnection(db().db, "linear", info.updatedAt, { state: "connecting", detail: null });
  revalidatePath("/setup/linear");
  return startCheck(info.updatedAt, new Date());
}
