"use server";

import { type WebhookRunResult, webhookRunResult } from "@factory/db";
import { z } from "zod";
import { requireCan } from "../../../../principal";
import { db, tasks } from "../../../../services";

/**
 * `started`: the task runs for `requestId`, under which it records how it ended; `rotate` says a secret was already
 * stored. The page stays where it is either way.
 */
export type WebhookState = { kind: "idle" } | { kind: "started"; rotate: boolean; requestId: string } | { kind: "error"; message: string };

export async function configureWebhook(_previous: WebhookState, form: FormData): Promise<WebhookState> {
  await requireCan("change_settings");
  const requestId = z.uuid().safeParse(form.get("requestId"));
  if (!requestId.success) return { kind: "error", message: "The webhook form is incomplete. Reload the page." };
  try {
    await (await tasks()).start("configureWebhook", [{ requestId: requestId.data }], `configureWebhook:${requestId.data}`);
    return { kind: "started", rotate: form.get("rotate") === "true", requestId: requestId.data };
  } catch (error) {
    console.error(JSON.stringify({ level: "warn", component: "web", msg: "configureWebhook did not start", error: String(error) }));
    return { kind: "error", message: "The task queue could not be reached, so nothing changed. Try again in a minute." };
  }
}

/** How the run a press started ended, read by the press's own request id; null while it has not ended. */
export async function webhookRunOf(requestId: string): Promise<WebhookRunResult | null> {
  await requireCan("change_settings");
  const id = z.uuid().safeParse(requestId);
  return id.success ? webhookRunResult(db().db, id.data) : null;
}
