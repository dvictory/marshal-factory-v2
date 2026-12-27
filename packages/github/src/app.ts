// Adapted from render-examples/software-factory (MIT, © 2026 Render Services, Inc.), app/github/auth.ts@21ce196
import { RepoFullName } from "@factory/core";
import { createPrivateKey, createSign, type KeyObject } from "node:crypto";
import { z } from "zod";
import { type Fetch, GitHubError, gitHubCall, repoPath } from "./http";

export interface AppCredentials {
  appId: string;
  privateKey: string;
}

type Level = "read" | "write";
export type Permissions = Readonly<Partial<Record<"contents" | "pull_requests" | "checks" | "statuses" | "actions" | "issues", Level>>>;

export const GRANTS = {
  clone: { contents: "read" },
  push: { contents: "write" },
  // GitHub's permission table lists only pull_requests for POST /pulls, but on a private repo it answers 422 "not all refs are readable" without contents.
  pullRequests: { pull_requests: "write", contents: "read" },
  prRead: { pull_requests: "read", contents: "read" },
  checksRead: { checks: "read", statuses: "read" },
  logs: { actions: "read" },
  merge: { contents: "write" },
  comment: { pull_requests: "write" },
  issueRead: { issues: "read" },
  issueWrite: { issues: "write" },
  // revertPullRequest writes the revert branch and opens the PR. GitHub documents no permission for it; P2-17's spike proved this pair for merge, squash and rebase.
  revert: { contents: "write", pull_requests: "write" },
} as const satisfies Record<string, Permissions>;
export type Grant = keyof typeof GRANTS;

/** A mint the installation cannot grant: GitHub refused it, or granted less than the grant asked for. */
export class GrantMissing extends Error {
  override readonly name = "GrantMissing";
  constructor(
    readonly grant: Grant,
    readonly needs: readonly string[],
    readonly detail: string,
  ) {
    super(`the installation cannot grant ${grant} (needs ${needs.join(", ")}): ${detail}`);
  }
}

const IMPLIED: Readonly<Record<string, Level>> = { metadata: "read" };

/** GitHub also answers admin and other levels for permissions the factory never asks for. */
const Granted = z.record(z.string(), z.string());
const Installation = z.object({ id: z.number().int().positive(), permissions: Granted.default({}) });
const TokenResponse = z.object({
  token: z.string().min(1),
  expires_at: z.iso.datetime({ offset: true }),
  permissions: z.record(z.string(), z.enum(["read", "write"])),
});

const Installations = z.array(
  z.object({ id: z.number().int().positive(), account: z.object({ login: z.string() }).nullable(), permissions: Granted.default({}), events: z.array(z.string()).default([]), suspended_at: z.string().nullable().default(null) }),
);
export type Installations = z.infer<typeof Installations>;

const InstallationRepositories = z.object({
  total_count: z.number().int().nonnegative(),
  repositories: z.array(z.object({ full_name: RepoFullName, private: z.boolean(), default_branch: z.string() })),
});
const REPOS_PER_PAGE = 100;

/** A repo an installation of the App can reach right now. */
export interface ReachableRepo {
  fullName: RepoFullName;
  installationId: number;
  private: boolean;
  /** The branch GitHub calls the repo's default. */
  defaultBranch: string;
}

export interface InstallationToken {
  token: string;
  expiresAt: Date;
}

const AppInfo = z.object({ slug: z.string().min(1), permissions: Granted.default({}), events: z.array(z.string()).default([]) });
export type AppConfig = { permissions: Record<string, string>; events: string[] };

const HookConfig = z.object({ url: z.string(), content_type: z.string() });
export type HookConfig = z.infer<typeof HookConfig>;

/** GitHub answers 404 on /app/hook/config until the App's settings hold a webhook URL; no API creates one. */
export class HookMissing extends Error {
  override readonly name = "HookMissing";
  constructor(readonly detail: string) {
    super(`the App has no webhook yet: ${detail}`);
  }
}

const missingAs404 = async <T>(call: Promise<T>): Promise<T> => {
  try {
    return await call;
  } catch (error) {
    if (error instanceof GitHubError && error.status === 404) throw new HookMissing(error.message);
    throw error;
  }
};

export interface GitHubApp {
  /** The login of the bot user GitHub commits as when this App writes through the API: `<slug>[bot]`. */
  botLogin(): Promise<string>;
  /** The permissions and events the App itself has (GET /app); an installation holds them only once its owner approves. */
  config(): Promise<AppConfig>;
  installations(): Promise<Installations>;
  /** Every repo each installation can reach, sorted by name. Each installation is read with a metadata-only token that is revoked after. */
  installationRepos(): Promise<ReachableRepo[]>;
  /** PATCH /app/hook/config. GitHub answers the stored config with the secret masked. Active and the events stay in the App's settings UI. */
  setHook(hook: { url: string; secret: string }): Promise<HookConfig>;
  /** GET /app/hook/config; null when the App has no webhook yet. */
  hook(signal?: AbortSignal): Promise<HookConfig | null>;
  installationId(repo: RepoFullName): Promise<number>;
  token(repo: RepoFullName, grant: Grant, installationId?: number): Promise<InstallationToken>;
  revoke(token: string): Promise<void>;
}

export interface GitHubAppOptions {
  fetch?: Fetch;
  now?: () => number;
}

export function gitHubApp(credentials: AppCredentials, options: GitHubAppOptions = {}): GitHubApp {
  const fetchFn = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const key = createPrivateKey(credentials.privateKey);
  const asApp = () => `Bearer ${appJwt(credentials.appId, key, now())}`;

  const installationOf = (repo: RepoFullName) => gitHubCall(fetchFn, { method: "GET", path: `${repoPath(repo)}/installation`, authorization: asApp() }, Installation);
  const installationId = async (repo: RepoFullName) => (await installationOf(repo)).id;
  const installations = () => gitHubCall(fetchFn, { method: "GET", path: "/app/installations?per_page=100", authorization: asApp() }, Installations);
  const revoke = async (token: string) => {
    await gitHubCall(fetchFn, { method: "DELETE", path: "/installation/token", authorization: `token ${token}` }, z.undefined());
  };
  const reposOf = async (installationId: number): Promise<ReachableRepo[]> => {
    const minted = await gitHubCall(fetchFn, { method: "POST", path: `/app/installations/${installationId}/access_tokens`, authorization: asApp(), body: { permissions: { metadata: "read" } } }, TokenResponse);
    try {
      const found: ReachableRepo[] = [];
      for (let page = 1; ; page++) {
        const path = `/installation/repositories?per_page=${REPOS_PER_PAGE}&page=${page}`;
        const { total_count, repositories } = await gitHubCall(fetchFn, { method: "GET", path, authorization: `token ${minted.token}` }, InstallationRepositories);
        found.push(...repositories.map((repo) => ({ fullName: repo.full_name, installationId, private: repo.private, defaultBranch: repo.default_branch })));
        if (repositories.length < REPOS_PER_PAGE || found.length >= total_count) return found;
      }
    } finally {
      await revoke(minted.token);
    }
  };
  const appInfo = () => gitHubCall(fetchFn, { method: "GET", path: "/app", authorization: asApp() }, AppInfo);

  return {
    botLogin: async () => `${(await appInfo()).slug}[bot]`,
    config: async () => {
      const { permissions, events } = await appInfo();
      return { permissions, events };
    },
    installations,
    async installationRepos() {
      const perInstallation = await Promise.all((await installations()).filter((installation) => installation.suspended_at === null).map((installation) => reposOf(installation.id)));
      return perInstallation.flat().sort((a, b) => a.fullName.localeCompare(b.fullName));
    },
    setHook: ({ url, secret }) =>
      missingAs404(gitHubCall(fetchFn, { method: "PATCH", path: "/app/hook/config", authorization: asApp(), body: { url, content_type: "json", secret, insecure_ssl: "0" } }, HookConfig)),
    hook: (signal) =>
      missingAs404(gitHubCall(fetchFn, { method: "GET", path: "/app/hook/config", authorization: asApp(), ...(signal ? { signal } : {}) }, HookConfig)).catch((error: unknown) => {
        if (error instanceof HookMissing) return null;
        throw error;
      }),
    installationId,
    async token(repo, grant, installation) {
      const permissions = GRANTS[grant];
      const id = installation ?? (await installationId(repo));
      const name = repo.slice(repo.indexOf("/") + 1);
      let minted: z.output<typeof TokenResponse>;
      try {
        minted = await gitHubCall(
          fetchFn,
          { method: "POST", path: `/app/installations/${id}/access_tokens`, authorization: asApp(), body: { repositories: [name], permissions } },
          TokenResponse,
        );
      } catch (error) {
        // GitHub refuses a mint for a permission the installation was never approved for (422), rather than narrowing it.
        if (!(error instanceof GitHubError) || error.status !== 422) throw error;
        const held = (await installationOf(repo)).permissions;
        const lacking = Object.entries(permissions).filter(([perm, level]) => held[perm] !== level && held[perm] !== "write").map(([perm]) => perm);
        if (lacking.length === 0) throw error;
        throw new GrantMissing(grant, lacking, error.message);
      }
      assertGranted(grant, permissions, minted.permissions);
      return { token: minted.token, expiresAt: new Date(minted.expires_at) };
    },
    revoke,
  };
}

function assertGranted(grant: Grant, wanted: Permissions, granted: Record<string, Level>) {
  const allowed: Record<string, Level> = { ...IMPLIED, ...wanted };
  const extra = Object.entries(granted).filter(([name, level]) => allowed[name] !== level);
  const missing = Object.entries(wanted).filter(([name, level]) => granted[name] !== level);
  if (missing.length > 0 && extra.length === 0) {
    throw new GrantMissing(grant, missing.map(([name]) => name), `GitHub granted ${JSON.stringify(granted)}`);
  }
  if (extra.length > 0 || missing.length > 0) {
    throw new Error(`GitHub granted ${JSON.stringify(granted)} for the ${grant} grant, which asked for ${JSON.stringify(wanted)}`);
  }
}

/** GitHub rejects an exp more than 10 minutes out; iat is backdated for clock drift. */
export function appJwt(appId: string, key: KeyObject, nowMs: number): string {
  const seconds = Math.floor(nowMs / 1000);
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const unsigned = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({ iat: seconds - 60, exp: seconds + 540, iss: appId })}`;
  return `${unsigned}.${createSign("RSA-SHA256").update(unsigned).sign(key, "base64url")}`;
}

export interface CloneAccess {
  token: string;
  cloneUrl: string;
  expiresAt: Date;
}

export async function cloneAccess(app: GitHubApp, repo: RepoFullName): Promise<CloneAccess> {
  const { token, expiresAt } = await app.token(repo, "clone");
  return { token, expiresAt, cloneUrl: `https://github.com/${repo}.git` };
}
