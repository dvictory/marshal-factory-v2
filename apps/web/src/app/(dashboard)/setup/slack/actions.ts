"use server";

import { connectSlackKey } from "@factory/core";
import { patchSourceConnection, recordSourceSaved, saveSourceConnection, sourceConfig, updateSourceConfig } from "@factory/db";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requireCan } from "../../../../principal";
import { db, sealingKey, tasks } from "../../../../services";
import { forgetSigningSecret } from "../../../../slack/signing-secret";

const SLACK_SETUP_PATH = "/setup/slack";

export type SlackField = "botToken" | "signingSecret" | "clientId" | "clientSecret" | "notify" | "channel";
/** `fields` holds every refused input's message, so one submit shows them all. */
type Refusal = { kind: "error"; message: string; field?: SlackField; fields?: Partial<Record<SlackField, string>> };
/** `checking`: saved, and connectSlack is asking Slack about the token. `not_started`: saved, but the check never started. */
export type SlackFormState = { kind: "idle" } | { kind: "checking" } | { kind: "not_started" } | { kind: "repeated" } | Refusal;
export type DestinationState = { kind: "idle" } | { kind: "saved" } | Refusal;

const BAD_CHANNEL = "A channel ID starts with C or G, as in C0123ABCDEF. Copy it from the channel's details in Slack.";

const Destination = z
  .object({ notify: z.enum(["owner_dm", "channel"]), channel: z.string().trim() })
  .transform(({ notify, channel }) => (notify === "owner_dm" ? ({ kind: "owner_dm" } as const) : { kind: "channel" as const, id: channel }))
  .refine((target) => target.kind === "owner_dm" || /^[CG][A-Z0-9]{2,20}$/.test(target.id), { message: BAD_CHANNEL, path: ["channel"] });

const Credentials = z.object({
  botToken: z.string().trim().regex(/^xoxb-[A-Za-z0-9-]{10,}$/, "The bot token is the Bot User OAuth Token, which starts with xoxb-."),
  signingSecret: z.string().trim().regex(/^[0-9a-f]{32}$/, "The signing secret is 32 hex characters, under Basic Information > App Credentials."),
  clientId: z.string().trim().regex(/^\d+\.\d+$/, "The client ID looks like 1234567890.1234567890, under Basic Information > App Credentials."),
  clientSecret: z.string().trim().regex(/^[0-9a-f]{32}$/, "The client secret is 32 hex characters, under Basic Information > App Credentials."),
});

const field = (form: FormData, name: string) => String(form.get(name) ?? "");
const destinationOf = (form: FormData) => Destination.safeParse({ notify: field(form, "notify"), channel: field(form, "channel") });
const refusalOf = (...errors: (z.ZodError | undefined)[]): Refusal => {
  const issues = errors.flatMap((error) => error?.issues ?? []);
  const fields: Partial<Record<SlackField, string>> = {};
  for (const issue of issues) fields[issue.path[0] as SlackField] ??= issue.message;
  const count = Object.keys(fields).length;
  const first = issues[0];
  return {
    kind: "error",
    message: count > 1 ? `Nothing was saved: ${count} fields need a fix.` : (first?.message ?? "Those values are not valid."),
    field: first?.path[0] as SlackField | undefined,
    fields,
  };
};

export async function saveSlack(_previous: SlackFormState, form: FormData): Promise<SlackFormState> {
  const me = await requireCan("change_settings");
  const requestId = z.uuid().safeParse(form.get("requestId"));
  if (!requestId.success) return { kind: "error", message: "The form is incomplete. Reload the page and save again. Nothing was saved." };
  const credentials = Credentials.safeParse({ botToken: field(form, "botToken"), signingSecret: field(form, "signingSecret"), clientId: field(form, "clientId"), clientSecret: field(form, "clientSecret") });
  const notify = destinationOf(form);
  if (!credentials.success || !notify.success) return refusalOf(credentials.error, notify.error);
  const database = db().db;
  const known = (await sourceConfig(database, "slack"))?.config;
  const { botToken, signingSecret, clientId, clientSecret } = credentials.data;
  const saved = await database.transaction(async (tx) => {
    if (!(await recordSourceSaved(tx, "slack", me.actor, requestId.data))) return null;
    return saveSourceConnection(
      tx,
      sealingKey(),
      "slack",
      {
        config: {
          teamId: known?.teamId ?? null,
          teamName: known?.teamName ?? null,
          botUserId: known?.botUserId ?? null,
          oauthClientId: clientId,
          notify: notify.data,
          notifyFrom: known?.notifyFrom ?? null,
          notifyProblem: null,
        },
        inbound: { signingSecret, oauthClientSecret: clientSecret },
        outbound: { botToken },
        state: "connecting",
      },
      me.actor,
    );
  });
  if (!saved) return { kind: "repeated" };
  const { updatedAt } = saved;
  forgetSigningSecret();
  revalidatePath(SLACK_SETUP_PATH);
  try {
    await (await tasks()).start("connectSlack", [{ savedAt: updatedAt.toISOString() }], connectSlackKey(updatedAt));
  } catch (error) {
    console.error(JSON.stringify({ level: "warn", component: "web", msg: "connectSlack did not start", error: String(error) }));
    // No check is running, so the connection must not read Checking until a check that never comes. A late start still wins: its result patches the same save.
    await patchSourceConnection(database, "slack", updatedAt, { state: "failed", detail: "The check did not start: the task queue could not be reached. Save again in a minute." });
    revalidatePath(SLACK_SETUP_PATH);
    return { kind: "not_started" };
  }
  return { kind: "checking" };
}

export async function changeSlackDestination(_previous: DestinationState, form: FormData): Promise<DestinationState> {
  await requireCan("change_settings");
  const notify = destinationOf(form);
  if (!notify.success) return refusalOf(notify.error);
  if (!(await sourceConfig(db().db, "slack"))) return { kind: "error", message: "Connect Slack first, then pick where notifications go." };
  await updateSourceConfig(db().db, "slack", { notify: notify.data, notifyProblem: null, notifyFailures: 0 });
  revalidatePath(SLACK_SETUP_PATH);
  return { kind: "saved" };
}
