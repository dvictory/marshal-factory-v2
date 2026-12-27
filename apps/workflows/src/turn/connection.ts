import { type CredentialSource, type HarnessId, HARNESSES, isLoginProviderId, type LoginProviderId, recipeEgress, type SandboxId, turnCredentialSource, type TurnProgress } from "@factory/core";
import { type ConnectionSecret, loadPinnedRecipe } from "@factory/db";
import { CREDS_ROOT, driverHost, FACTORY_ROOT, handedLoginSha256, LOGIN_FILE_ABSENT, loginSha256, LoginText, readLoginFileCommand, type TurnAuth, turnPaths } from "@factory/driver/host";
import type { NetworkPolicy } from "@factory/sandbox";
import { z } from "zod";
import type { TurnDeps } from "./deps";

const q = (arg: string) => `'${arg.replaceAll("'", `'\\''`)}'`;

export const authOf = (secret: ConnectionSecret): TurnAuth =>
  secret.method === "api_key" ? { kind: "api_key", value: secret.apiKey } : "oauthToken" in secret ? { kind: "oauth_token", value: secret.oauthToken } : { kind: "file", text: secret.authFile };

const onServerKey = async (deps: TurnDeps, harness: HarnessId) => HARNESSES[harness].serverKey && (await deps.llm.serverKey());

export type JobPolicy = { kind: "ready"; policy: NetworkPolicy; credential: CredentialSource } | { kind: "not_connected" };

export async function jobPolicy(deps: TurnDeps, p: TurnProgress): Promise<JobPolicy> {
  const { harness } = p.job;
  const credential = turnCredentialSource(harness, await deps.connections.method(harness), null, await onServerKey(deps, harness));
  if (!credential) return { kind: "not_connected" };
  const recipeHosts = p.setup.state === "none" ? [] : recipeEgress(await loadPinnedRecipe(deps.db, p.setup.recipe));
  return { kind: "ready", policy: withHosts(deps.networkPolicy, [...HARNESSES[harness].egress[credential], ...recipeHosts]), credential };
}

/** An allow-list widened by the hosts; an allow-all policy stays as it is. */
export const withHosts = (base: NetworkPolicy, hosts: readonly string[]): NetworkPolicy => (base.type === "allow-list" ? { type: "allow-list", hosts: [...new Set([...base.hosts, ...hosts])] } : base);

export type TurnCredential = { kind: "ready"; source: CredentialSource; auth: TurnAuth; loginSignedInAt: Date | null } | { kind: "not_connected" };

export async function turnCredential(deps: TurnDeps, p: TurnProgress): Promise<TurnCredential> {
  const { harness } = p.job;
  const opened = await deps.connections.open(harness);
  const stored = opened?.secret.method ?? null;
  const source = turnCredentialSource(harness, stored, p.sandbox.state === "attached" ? p.sandbox.credential : null, await onServerKey(deps, harness));
  switch (source) {
    case null:
      return { kind: "not_connected" };
    case "proxy":
      if (stored) deps.log("the stored credential needs hosts this attempt's sandbox cannot reach; the turn runs on the server key", { turn: p.turn.id, harness, stored });
      return { kind: "ready", source, auth: { kind: "proxy", base_url: deps.llm.baseUrl, token: deps.llm.tokenFor(p.turn.id) }, loginSignedInAt: null };
    case "api_key":
    case "subscription":
      if (!opened) throw new Error(`turn ${p.turn.id} chose its stored ${source} with no connection open`);
      return { kind: "ready", source, auth: authOf(opened.secret), loginSignedInAt: "authFile" in opened.secret ? opened.updatedAt : null };
  }
}

const SignIn = z.strictObject({ updated_at: z.iso.datetime({ offset: true }) });

const root = (deps: TurnDeps) => deps.driver.root ?? FACTORY_ROOT;
const signInPath = (deps: TurnDeps, p: TurnProgress) => `${turnPaths(root(deps), p.turn.id).dir}/sign-in.json`;

export async function recordSignIn(deps: TurnDeps, p: TurnProgress, sandboxId: SandboxId, signedInAt: Date): Promise<void> {
  await deps.sandboxes.writeFile(sandboxId, signInPath(deps, p), JSON.stringify(SignIn.parse({ updated_at: signedInAt.toISOString() })));
}

async function readIfPresent(deps: TurnDeps, sandboxId: SandboxId, path: string): Promise<string | null> {
  if ((await deps.sandboxes.exec(sandboxId, `test -f ${q(path)}`)).exitCode !== 0) return null;
  return new TextDecoder().decode(await deps.sandboxes.readFile(sandboxId, path));
}

async function readLoginFile(deps: TurnDeps, sandboxId: SandboxId, provider: LoginProviderId): Promise<string | null> {
  const read = await deps.sandboxes.exec(sandboxId, readLoginFileCommand(deps.driver.credsRoot ?? CREDS_ROOT, provider, deps.workspace.user));
  if (read.exitCode === LOGIN_FILE_ABSENT) return null;
  if (read.exitCode !== 0) throw new Error(`reading the login file exited ${read.exitCode}: ${read.stderr.trim()}`);
  return LoginText.parse(read.stdout);
}

/** Codex, Cursor and Grok refresh their login files during a turn (contract §5). */
export async function writeBackLogin(deps: TurnDeps, p: TurnProgress): Promise<void> {
  const { harness } = p.job;
  if (!isLoginProviderId(harness) || p.sandbox.state !== "attached") return;
  const { sandboxId } = p.sandbox;
  try {
    const signIn = await readIfPresent(deps, sandboxId, signInPath(deps, p));
    if (signIn === null) return;
    const input = await driverHost(deps.sandboxes, sandboxId, deps.driver).input(p.turn.id);
    const handed = input ? handedLoginSha256(input.auth) : null;
    const now = await readLoginFile(deps, sandboxId, harness);
    if (handed === null || now === null || loginSha256(now) === handed) return;
    const result = await deps.connections.writeBack(harness, now, new Date(SignIn.parse(JSON.parse(signIn)).updated_at));
    deps.log(result === "written" ? "the refreshed login file was sealed back" : "the login file changed, but a newer sign-in replaced the connection; kept the newer one", { turn: p.turn.id, provider: harness });
  } catch (error) {
    deps.log("could not write the login file back", { turn: p.turn.id, provider: harness, error: String(error) });
  }
}
