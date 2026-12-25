import { slackManifest } from "@factory/sources";
import { authConfig } from "../../../../../auth";
import { requireCan } from "../../../../../principal";
import { webhookOrigin } from "../../../../../webhook-origin";

export async function GET(): Promise<Response> {
  await requireCan("change_settings");
  return new Response(JSON.stringify(slackManifest(authConfig(process.env).baseURL, webhookOrigin()), null, 2), {
    headers: { "content-type": "application/json", "content-disposition": 'attachment; filename="factory-slack-manifest.json"' },
  });
}
