import { z } from "zod";
import { REQUIRED_APP_CONFIG } from "./config";
import { type Fetch, gitHubCall } from "./http";

export const MANIFEST_FORM_URL = "https://github.com/settings/apps/new";
export const SETUP_PATH = "/setup/github-app";
export const CALLBACK_PATH = `${SETUP_PATH}/callback`;
export const WEBHOOK_PATH = "/api/github/webhook";

export const webhookUrl = (publicUrl: string) => new URL(WEBHOOK_PATH, publicUrl).toString();

/** What the operator does first on an App created without a webhook: no API creates the hook. */
export const noHookStep = (slug: string, publicUrl: string) =>
  `The App has no webhook yet. In the App's settings (https://github.com/settings/apps/${encodeURIComponent(slug)}) set the Webhook URL to ${webhookUrl(publicUrl)}, tick Active, save, then press Reset webhook on the GitHub App setup page.`;

/** Without a webhook the App subscribes to nothing, so GitHub accepts an address it cannot reach. The factory then polls. */
export function appManifest(baseUrl: string, suffix: string, { webhook }: { webhook: boolean }) {
  const origin = new URL(baseUrl).origin;
  return {
    name: `Marshal Factory ${suffix}`,
    url: origin,
    redirect_url: `${origin}${CALLBACK_PATH}`,
    setup_url: `${origin}${SETUP_PATH}`,
    setup_on_update: true,
    public: false,
    default_permissions: REQUIRED_APP_CONFIG.permissions,
    ...(webhook ? { default_events: REQUIRED_APP_CONFIG.events, hook_attributes: { url: `${origin}${WEBHOOK_PATH}`, active: true } } : {}),
  } as const;
}

export const AppRegistration = z.object({
  id: z.number().int().positive(),
  slug: z.string().min(1),
  html_url: z.url(),
  owner: z.object({ login: z.string().min(1) }),
  client_id: z.string().min(1),
  client_secret: z.string().min(1),
  webhook_secret: z.string().nullable(),
  pem: z.string().includes("PRIVATE KEY"),
});
export type AppRegistration = z.infer<typeof AppRegistration>;

export const convertManifest = (code: string, fetchFn: Fetch = fetch): Promise<AppRegistration> =>
  gitHubCall(fetchFn, { method: "POST", path: `/app-manifests/${encodeURIComponent(code)}/conversions` }, AppRegistration);

export const installUrl = (slug: string) => `https://github.com/apps/${encodeURIComponent(slug)}/installations/new`;

