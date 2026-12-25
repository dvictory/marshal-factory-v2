import { type ConnectedSource, localFactoryRequested } from "@factory/core";
import { z } from "zod";

export interface ProvedIdentity {
  externalId: string;
  workspaceId: string;
  displayName: string;
}

export interface CodeExchange {
  code: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

/** One provider's half of the link round trip. The access token lives only inside `exchange` and is never returned or stored. */
export interface LinkProvider {
  readonly source: ConnectedSource;
  authorizeUrl(input: { clientId: string; redirectUri: string; state: string; workspaceId: string }): URL;
  exchange(input: CodeExchange): Promise<ProvedIdentity>;
}

export type Fetch = (url: URL, init: RequestInit) => Promise<Response>;

/** `at` maps a provider's real endpoint to the URL to call, which differs only when the verify harness serves a fake provider. */
export interface ProviderHttp {
  fetch: Fetch;
  at: (url: string) => URL;
}

export class ProviderError extends Error {}

const TIMEOUT_MS = 10_000;

async function call<T>(http: ProviderHttp, url: string, init: RequestInit, shape: z.ZodType<T>): Promise<T> {
  const response = await http.fetch(http.at(url), { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  const parsed = shape.safeParse(await response.json().catch(() => null));
  if (!response.ok || !parsed.success) throw new ProviderError(`${url} answered ${response.status} with an unexpected body`);
  return parsed.data;
}

const FORM = { "content-type": "application/x-www-form-urlencoded" };
const codeForm = ({ code, clientId, clientSecret, redirectUri }: CodeExchange) =>
  new URLSearchParams({ code, client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri, grant_type: "authorization_code" }).toString();

const SlackToken = z.object({ ok: z.literal(true), access_token: z.string().min(1) });
const SlackUserInfo = z.object({ ok: z.literal(true), "https://slack.com/user_id": z.string().min(1), "https://slack.com/team_id": z.string().min(1), name: z.string() });

/** Sign in with Slack (OpenID Connect). The user info call proves the user and team with the token, so the id token needs no verification here. */
export function slackProvider(http: ProviderHttp): LinkProvider {
  return {
    source: "slack",
    authorizeUrl({ clientId, redirectUri, state, workspaceId }) {
      const url = http.at("https://slack.com/openid/connect/authorize");
      url.search = new URLSearchParams({ response_type: "code", scope: "openid profile", client_id: clientId, redirect_uri: redirectUri, state, team: workspaceId }).toString();
      return url;
    },
    async exchange(input) {
      const token = await call(http, "https://slack.com/api/openid.connect.token", { method: "POST", headers: FORM, body: codeForm(input) }, SlackToken);
      const info = await call(http, "https://slack.com/api/openid.connect.userInfo", { method: "POST", headers: { authorization: `Bearer ${token.access_token}` } }, SlackUserInfo);
      return { externalId: info["https://slack.com/user_id"], workspaceId: info["https://slack.com/team_id"], displayName: info.name };
    },
  };
}

const LinearToken = z.object({ access_token: z.string().min(1) });
const LinearViewer = z.object({ data: z.object({ viewer: z.object({ id: z.string().min(1), name: z.string(), displayName: z.string(), organization: z.object({ id: z.string().min(1) }) }) }) });
const VIEWER = "query { viewer { id name displayName organization { id } } }";

/** Linear OAuth with the read scope: one viewer query, then the token is revoked, so the factory holds nothing that acts as the person. */
export function linearProvider(http: ProviderHttp, log: (msg: string) => void = (msg) => console.warn(JSON.stringify({ level: "warn", msg }))): LinkProvider {
  return {
    source: "linear",
    authorizeUrl({ clientId, redirectUri, state }) {
      const url = http.at("https://linear.app/oauth/authorize");
      url.search = new URLSearchParams({ response_type: "code", scope: "read", client_id: clientId, redirect_uri: redirectUri, state, prompt: "consent" }).toString();
      return url;
    },
    async exchange(input) {
      const token = await call(http, "https://api.linear.app/oauth/token", { method: "POST", headers: FORM, body: codeForm(input) }, LinearToken);
      const authorization = `Bearer ${token.access_token}`;
      try {
        const { viewer } = (
          await call(http, "https://api.linear.app/graphql", { method: "POST", headers: { authorization, "content-type": "application/json" }, body: JSON.stringify({ query: VIEWER }) }, LinearViewer)
        ).data;
        return { externalId: viewer.id, workspaceId: viewer.organization.id, displayName: viewer.name || viewer.displayName };
      } finally {
        const revoked = await http.fetch(http.at("https://api.linear.app/oauth/revoke"), { method: "POST", headers: { authorization }, signal: AbortSignal.timeout(TIMEOUT_MS) }).catch(() => null);
        if (!revoked?.ok) log(`linear did not confirm revoking a link token (${revoked?.status ?? "no response"}); it expires on its own`);
      }
    },
  };
}

export const linkProviders = (http: ProviderHttp): Record<ConnectedSource, LinkProvider> => ({ slack: slackProvider(http), linear: linearProvider(http) });

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

/**
 * The verify harness serves a fake identity provider on a loopback port, under the real host as the first path segment.
 * FACTORY_LOCAL_IDENTITY_URL reaches it only off production, with a local factory requested, and at a loopback address, so a stray
 * value on a deploy leaves every link on the real provider.
 */
export function endpointsAt(env: Record<string, string | undefined>): (url: string) => URL {
  const local = env.FACTORY_LOCAL_IDENTITY_URL;
  if (!local || !localFactoryRequested(env) || !LOOPBACK.has(new URL(local).hostname)) return (url) => new URL(url);
  return (url) => {
    const real = new URL(url);
    return new URL(`/${real.host}${real.pathname}${real.search}`, local);
  };
}
