import { decideSignIn, describeRefusal, type GitHubAccount, type OwnerBinding, type Principal, principalOf, type SignInDecision, type SignInRefusal } from "@factory/core";
import { passkey } from "@better-auth/passkey";
import { type Db, endAccessOf, hashInviteToken, joinMember, schema, seatFor } from "@factory/db";
import { betterAuth } from "better-auth";
import { APIError, getOAuthState } from "better-auth/api";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { nextCookies } from "better-auth/next-js";
import { and, eq, sql } from "drizzle-orm";
import { db } from "./services";

const REQUIRED = ["BETTER_AUTH_SECRET", "GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET"] as const;

export interface AuthConfig {
  secret: string;
  baseURL: string;
  github: { clientId: string; clientSecret: string };
  ownerLogin: string | undefined;
  ownerId: string | undefined;
}

export function authConfig(env: Record<string, string | undefined>): AuthConfig {
  const baseURL = env.BETTER_AUTH_URL || env.FACTORY_PUBLIC_URL;
  const missing: string[] = REQUIRED.filter((name) => !env[name]);
  if (!baseURL) missing.push("BETTER_AUTH_URL or FACTORY_PUBLIC_URL");
  if (missing.length > 0) throw new Error(`Sign-in is not configured: set ${missing.join(", ")}.`);
  const value = (name: (typeof REQUIRED)[number]) => env[name] ?? "";
  return {
    secret: value("BETTER_AUTH_SECRET"),
    baseURL: baseURL ?? "",
    github: { clientId: value("GITHUB_CLIENT_ID"), clientSecret: value("GITHUB_CLIENT_SECRET") },
    ownerLogin: env.FACTORY_OWNER_GITHUB_LOGIN,
    ownerId: env.FACTORY_OWNER_GITHUB_ID,
  };
}

const DECIDE_ATTEMPTS = 3;

export type Authorized = Extract<SignInDecision, { kind: "allow" | "refuse" }>;

export type OwnerSettings = Pick<AuthConfig, "ownerLogin" | "ownerId">;

export async function decideAndRecordSignIn(database: Db, owner: OwnerSettings, account: GitHubAccount, presentedTokenHash: string | null): Promise<Authorized> {
  for (let attempt = 1; ; attempt++) {
    const [binding = null] = await database
      .select({ githubId: schema.ownerBinding.githubId, githubLogin: schema.ownerBinding.githubLogin })
      .from(schema.ownerBinding);
    const seat = await seatFor(database, account);
    const decision = decideSignIn({ account, ownerLogin: owner.ownerLogin, pinnedOwnerId: owner.ownerId, binding, seat, presentedTokenHash, now: new Date() });
    if (decision.kind === "refuse") {
      const loud = decision.refusal.reason === "owner_account_mismatch";
      const line = { level: loud ? "error" : "warn", msg: "sign-in refused", reason: decision.refusal.reason, githubId: account.id, githubLogin: account.login, boundGithubId: binding?.githubId };
      (loud ? console.error : console.warn)(JSON.stringify(line));
    }
    if (decision.kind === "allow" || decision.kind === "refuse") return decision;
    if (decision.kind === "join" && (await joinMember(database, decision)) === "joined") {
      console.warn(JSON.stringify({ level: "info", msg: "member joined", login: decision.login, githubId: decision.githubId }));
      return { kind: "allow", role: decision.role };
    }
    if (decision.kind === "bind" && (await compareAndSetBinding(database, binding, decision.binding))) {
      if (binding) console.warn(JSON.stringify({ level: "warn", msg: "owner rebound", from: binding, to: decision.binding }));
      if (binding && binding.githubId !== decision.binding.githubId) await endAccessOf(database, binding.githubId);
      return { kind: "allow", role: decision.role };
    }
    if (attempt === DECIDE_ATTEMPTS) throw new Error("The owner binding or the seat kept changing while signing in.");
  }
}

async function compareAndSetBinding(database: Db, current: OwnerBinding | null, next: OwnerBinding): Promise<boolean> {
  const t = schema.ownerBinding;
  const written = await database
    .insert(t)
    .values(next)
    .onConflictDoUpdate({
      target: t.singleton,
      set: { ...next, boundAt: sql`now()` },
      setWhere: current ? sql`${t.githubId} = ${current.githubId} and ${t.githubLogin} = ${current.githubLogin}` : sql`false`,
    })
    .returning({ githubId: t.githubId });
  return written.length > 0;
}

function githubAccount(profile: Record<string, unknown> | undefined): GitHubAccount | null {
  const id = profile?.id;
  const login = profile?.login;
  return (typeof id === "number" || typeof id === "string") && typeof login === "string" ? { id: String(id), login } : null;
}

export type UserAdmission = { kind: "admitted"; principal: Principal } | { kind: "refused"; refusal: SignInRefusal };

export type Admission = { kind: "admitted"; principal: Principal; sessionId: string } | { kind: "signed_out" } | { kind: "refused"; refusal: SignInRefusal };

export type NotAdmitted = Exclude<Admission, { kind: "admitted" }>;

export function deniedPath(denial: NotAdmitted): string {
  return denial.kind === "signed_out" ? "/sign-in" : `/sign-in/error?error=${denial.refusal.reason}`;
}

export const HTTP_AUTH_ROUTES: readonly string[] = [
  "/api/auth/callback/github",
  "/api/auth/passkey/generate-register-options",
  "/api/auth/passkey/verify-registration",
  "/api/auth/passkey/generate-authenticate-options",
  "/api/auth/passkey/verify-authentication",
];

export const PASSKEY_SIGN_IN_RATE = { window: 60, max: 10 } as const;
const PASSKEY_SIGN_IN_RULES = { "/passkey/generate-authenticate-options": PASSKEY_SIGN_IN_RATE, "/passkey/verify-authentication": PASSKEY_SIGN_IN_RATE };

const INVITE_STATE_KEY = "invite";

const SHA256_HEX = /^[0-9a-f]{64}$/;

/**
 * The `additionalData` that carries an invite through the OAuth state. Better Auth stores that state in `verifications`, so
 * it carries the token's hash and the token itself is never written. Only the server starts a GitHub sign-in, so only the
 * server sets it.
 */
export const inviteData = (token: string): Record<string, string> => ({ [INVITE_STATE_KEY]: hashInviteToken(token) });

async function presentedInviteHash(): Promise<string | null> {
  const invite: unknown = (await getOAuthState())?.[INVITE_STATE_KEY];
  return typeof invite === "string" && SHA256_HEX.test(invite) ? invite : null;
}

const WITHOUT_TOKENS = { accessToken: null, refreshToken: null, idToken: null, accessTokenExpiresAt: null, refreshTokenExpiresAt: null };
const discardOAuthTokens = async <A extends object>(account: A) => ({ data: { ...account, ...WITHOUT_TOKENS } });

export function createAuth(config: AuthConfig, database: Db) {
  const { hostname, origin } = new URL(config.baseURL);

  async function decide(user: { id: string; githubLogin: string }): Promise<UserAdmission> {
    const [github] = await database
      .select({ id: schema.accounts.accountId })
      .from(schema.accounts)
      .where(and(eq(schema.accounts.userId, user.id), eq(schema.accounts.providerId, "github")));
    const decision: Authorized = github
      ? await decideAndRecordSignIn(database, config, { id: github.id, login: user.githubLogin }, null)
      : { kind: "refuse", refusal: { reason: "not_invited", githubLogin: user.githubLogin } };
    if (decision.kind === "allow") return { kind: "admitted", principal: principalOf(user, decision.role) };
    await (await betterAuthInstance.$context).internalAdapter.deleteUserSessions(user.id);
    return { kind: "refused", refusal: decision.refusal };
  }

  async function admitUser(userId: string): Promise<UserAdmission> {
    const [user] = await database.select({ id: schema.users.id, githubLogin: schema.users.githubLogin }).from(schema.users).where(eq(schema.users.id, userId));
    if (!user) throw new Error(`No user ${userId} to admit.`);
    return decide(user);
  }

  const betterAuthInstance = betterAuth({
    secret: config.secret,
    baseURL: config.baseURL,
    database: drizzleAdapter(database, { provider: "pg", schema: schema.authTables }),
    telemetry: { enabled: false },
    onAPIError: { errorURL: "/sign-in/error" },
    // Admission reads one GitHub account per user, so a sign-in never attaches a second account to a user by a shared email.
    account: { accountLinking: { disableImplicitLinking: true } },
    // The passkey sign-in routes are the only ones a stranger can call repeatedly.
    rateLimit: { enabled: true, storage: "memory", customRules: PASSKEY_SIGN_IN_RULES },
    user: {
      additionalFields: { githubLogin: { type: "string", required: true } },
      // Gates creating, linking and signing in a user, so a refusal leaves no user and no session behind.
      validateUserInfo: async ({ source }) => {
        const account = source.oauth?.providerId === "github" ? githubAccount(source.oauth.profile) : null;
        if (!account) return { error: "github_profile_invalid", errorDescription: "GitHub returned no account id and login." };
        const decision = await decideAndRecordSignIn(database, config, account, await presentedInviteHash());
        if (decision.kind === "allow") return;
        return { error: decision.refusal.reason, errorDescription: describeRefusal(decision.refusal) };
      },
    },
    socialProviders: {
      github: {
        clientId: config.github.clientId,
        clientSecret: config.github.clientSecret,
        overrideUserInfoOnSignIn: true,
        mapProfileToUser: (profile) => ({ githubLogin: profile.login }),
      },
    },
    databaseHooks: {
      account: {
        create: { before: discardOAuthTokens },
        update: { before: discardOAuthTokens },
      },
      // Better Auth re-validates only OAuth sign-ins, so any other way to a session must pass the same admission rule here.
      session: {
        create: {
          before: async (session) => {
            const admission = await admitUser(session.userId);
            if (admission.kind === "refused") throw new APIError("FORBIDDEN", { code: admission.refusal.reason, message: describeRefusal(admission.refusal) });
          },
        },
      },
    },
    plugins: [
      passkey({
        rpID: hostname,
        rpName: "Marshal Factory",
        origin,
        // A passkey replaces GitHub's sign-in, so it must prove the person (PIN or biometric), not only a touch.
        authenticatorSelection: { userVerification: "required", residentKey: "required" },
      }),
      nextCookies(),
    ],
  });

  const handler = (request: Request): Promise<Response> =>
    HTTP_AUTH_ROUTES.includes(new URL(request.url).pathname) ? betterAuthInstance.handler(request) : Promise.resolve(new Response("Not found.", { status: 404 }));

  async function admit(headers: Headers): Promise<Admission> {
    const session = await betterAuthInstance.api.getSession({ headers });
    if (!session) return { kind: "signed_out" };
    const admission = await decide(session.user);
    return admission.kind === "admitted" ? { ...admission, sessionId: session.session.id } : admission;
  }

  return { ...betterAuthInstance, handler, admit, admitUser };
}

export type Auth = ReturnType<typeof createAuth>;

let instance: Auth | undefined;

export function auth(): Auth {
  instance ??= createAuth(authConfig(process.env), db().db);
  return instance;
}
