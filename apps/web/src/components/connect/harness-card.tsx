import { type HarnessSpec, isLiveLogin, isLoginProviderId, isOpenLoginState, loginDeadline, loginStateAt, type LoginProviderId, type ProviderId } from "@factory/core";
import type { ConnectionInfo, LoginRow } from "@factory/db";
import { HarnessLogo } from "@/components/brand/harness-logo";
import { ConnectionCard, ConnectionHeader, type ConnectionTone } from "@/components/kit/connection";
import { LocalTime } from "@/components/local-time";
import { Button } from "@/components/ui/button";
import { CredentialForm } from "./credential-form";
import { startLogin } from "../../app/(dashboard)/settings/harnesses/actions";
import { DisconnectButton } from "./disconnect-button";
import { LoginPanel } from "./login-panel";

/** The account each sign-in asks for, which for Codex is ChatGPT's. */
const ACCOUNT: Record<LoginProviderId, string> = { codex: "ChatGPT", cursor: "Cursor", grok: "Grok" };

const VENDOR: Record<ProviderId, string> = { claude: "Anthropic", codex: "OpenAI", cursor: "Cursor", grok: "xAI" };

const SIGN_IN_NOTE: Partial<Record<LoginProviderId, string>> = { codex: "Device code sign-in must be turned on in ChatGPT under Settings, Security." };

const ENDED_SHOWN_MS = 15 * 60_000;

const METHOD_LABEL = { api_key: "API key", subscription: "Subscription" } as const;

function SignIn({ provider, label, login, now }: { provider: LoginProviderId; label: string; login: LoginRow | null; now: Date }) {
  const note = SIGN_IN_NOTE[provider] ?? null;
  if (login && isLiveLogin(login, now)) {
    return <LoginPanel login={{ id: login.id, url: login.url, userCode: login.userCode, expiresAt: login.expiresAt?.toISOString() ?? null }} providerLabel={label} note={note} />;
  }
  const state = login ? loginStateAt(login, now) : null;
  const endedAt = login ? (isOpenLoginState(login.state) ? loginDeadline(login) : login.updatedAt) : null;
  const ended = login && endedAt && (state === "failed" || state === "expired") && now.getTime() - endedAt.getTime() < ENDED_SHOWN_MS ? { state, error: login.error } : null;
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="flex min-w-0 flex-1 basis-44 flex-col gap-0.5">
          <span className="font-medium text-sm">Subscription</span>
          <span className="text-pretty text-muted-foreground text-xs">
            Sign in once with your {ACCOUNT[provider]} account in a sign-in sandbox.{note ? ` ${note}` : null}
          </span>
        </div>
        <form action={startLogin}>
          <input type="hidden" name="provider" value={provider} />
          <Button type="submit" variant="outline">
            Sign in with {ACCOUNT[provider]}
          </Button>
        </form>
      </div>
      {ended ? (
        <p role="status" className="text-destructive-foreground text-xs">
          {ended.state === "expired" ? "The last sign-in expired." : "The last sign-in failed:"} {ended.error}
        </p>
      ) : null}
    </div>
  );
}

/** The factory's server key runs jobs as well as a saved credential does, so it reads as on. */
function toneOf(serverKey: boolean, connection: ConnectionInfo | null): ConnectionTone {
  return connection || serverKey ? "on" : "off";
}

/** Two letters, since three of the harnesses start with C. */
const MARK: Record<ProviderId, string> = { claude: "Cl", codex: "Cx", cursor: "Cu", grok: "Gk" };

function statusOf(serverKey: boolean, connection: ConnectionInfo | null) {
  if (connection) {
    return (
      <>
        {METHOD_LABEL[connection.method]} · <span className="font-mono">{connection.hint}</span>
      </>
    );
  }
  return serverKey ? <span data-server-key>Runs on the factory&apos;s server key, metered by the model proxy</span> : "Not connected";
}

export function ProviderCard({ spec, serverKey, provider, connection, login, now }: { spec: HarnessSpec; serverKey: boolean; provider: ProviderId; connection: ConnectionInfo | null; login: LoginRow | null; now: Date }) {
  const replacing = connection !== null;
  const titleId = `${provider}-harness`;
  return (
    <ConnectionCard
      aria-labelledby={titleId}
      data-harness={provider}
      data-connected={connection ? connection.method : "none"}
      header={<ConnectionHeader heading="h2" id={titleId} label={spec.label} mark={MARK[provider]} icon={<HarnessLogo harness={provider} className="size-5" />} tone={toneOf(serverKey, connection)} status={statusOf(serverKey, connection)} />}
      footer={
        connection ? (
          <>
            Saved <LocalTime iso={connection.updatedAt.toISOString()} />
          </>
        ) : serverKey ? (
          "No credential saved, so jobs use the server key"
        ) : (
          "No credential saved"
        )
      }
      footerAction={connection ? <DisconnectButton provider={provider} label={spec.label} /> : undefined}
    >
      <CredentialForm kind="api_key" provider={provider} label={spec.label} replacing={replacing} />
      {spec.signIn === "setup_token" ? <CredentialForm kind="setup_token" provider={provider} label={spec.label} replacing={replacing} /> : null}
      {spec.signIn === "device" && isLoginProviderId(provider) ? <SignIn provider={provider} label={spec.label} login={login} now={now} /> : null}
      {spec.signIn ? (
        <p data-subscription-terms className="-mt-2 text-pretty text-muted-foreground text-xs">
          A subscription is licensed to one person. Check {VENDOR[provider]}&apos;s terms before the team shares one login.
        </p>
      ) : null}
    </ConnectionCard>
  );
}
