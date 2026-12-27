import { ingressOf } from "@factory/core";
import { SLACK_SYNC } from "@factory/core";
import { type SlackDeliveryHealth, type SlackDestination, slackDeliveryHealth, slackDestination, sourceConfig, type SourceConnectionInfo } from "@factory/db";
import { slackManifest } from "@factory/sources";
import Link from "next/link";
import type { ReactNode } from "react";
import { ConnectionCard, ConnectionHeader, type ConnectionTone } from "@/components/kit/connection";
import { CopyButton } from "@/components/kit/copy-button";
import { LiveRefresh } from "@/components/kit/live-refresh";
import { LocalTime } from "@/components/local-time";
import { SlackCredentialsForm, SlackDestinationForm } from "@/components/setup/slack-forms";
import { Page } from "@/components/shell/page";
import { Badge } from "@/components/ui/badge";
import { authConfig } from "../../../../auth";
import { requireCan } from "../../../../principal";
import { db } from "../../../../services";
import { webhookOrigin } from "../../../../webhook-origin";
import { pageTitle } from "@/lib/page-title";

export const metadata = pageTitle("Slack", "Setup");

export const dynamic = "force-dynamic";

type Connection = SourceConnectionInfo<"slack">;

const STATE: Record<Connection["state"] | "none", { label: string; variant: "success" | "outline" | "error"; tone: ConnectionTone }> = {
  none: { label: "Not connected", variant: "outline", tone: "off" },
  connecting: { label: "Checking", variant: "outline", tone: "partial" },
  connected: { label: "Connected", variant: "success", tone: "on" },
  failed: { label: "Failed", variant: "error", tone: "failed" },
};

const link = "underline underline-offset-4 hover:text-foreground";

export default async function SlackSetup() {
  await requireCan("change_settings");
  const database = db().db;
  const connection = await sourceConfig(database, "slack");
  const [destination, health] = connection?.state === "connected" ? await Promise.all([slackDestination(database, connection.config), slackDeliveryHealth(database)]) : [null, null];
  const called = webhookOrigin();
  const manifest = JSON.stringify(slackManifest(authConfig(process.env).baseURL, called), null, 2);
  const state = STATE[connection?.state ?? "none"];
  return (
    <Page
      parent={{ href: "/setup", label: "Setup" }}
      width="2xl"
      crumb="Slack"
      actions={
        <Badge variant={state.variant} data-slack-badge={connection?.state ?? "none"}>
          {state.label}
        </Badge>
      }
    >
      <h1 className="sr-only">Slack</h1>
      <LiveRefresh active={connection?.state === "connecting"} />
      <p className="text-pretty text-muted-foreground text-sm">
        File jobs with <code className="font-mono text-[13px]">/factory</code> or a message&apos;s <em>Send to factory</em>, and get questions, reviews and failures as messages you can act on.
      </p>
      {ingressOf(process.env) === "poll" ? (
        <p className="text-pretty text-sm" data-slack-ingress="poll">
          This factory accepts no calls from the internet, so it can send Slack messages but <code className="font-mono text-[13px]">/factory</code> and message buttons do not work. They need a public address in <code className="font-mono text-[13px]">FACTORY_WEBHOOK_URL</code> and{" "}
          <code className="font-mono text-[13px]">FACTORY_INGRESS=webhook</code>.
        </p>
      ) : null}
      {connection ? <Status connection={connection} destination={destination} health={health} tone={state.tone} /> : null}
      <Step
        n={1}
        title="Create the Slack app"
        description={
          <>
            On{" "}
            <a className={link} href="https://api.slack.com/apps?new_app=1">
              api.slack.com/apps
            </a>
            , choose <em>From a manifest</em>, pick the workspace and paste this. It points Slack at {new URL(called).host}. Then click <em>Install to Workspace</em>.
          </>
        }
      >
        {/* Focusable, so a keyboard can scroll the manifest; the label names it for a screen reader. */}
        <pre data-manifest tabIndex={0} aria-label="Slack app manifest" className="max-h-72 overflow-auto rounded-lg border bg-muted/40 p-3 font-mono text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring">
          {manifest}
        </pre>
        <div className="flex flex-wrap items-center gap-3">
          <CopyButton text={manifest} label="Copy the manifest" />
          <a className={`${link} inline-flex min-h-6 w-fit items-center text-sm`} href="/setup/slack/manifest" download="factory-slack-manifest.json">
            Download the manifest
          </a>
        </div>
      </Step>
      <Step
        n={2}
        title="Paste the app's credentials"
        description={
          <>
            The bot token is on <em>OAuth & Permissions</em>, the rest on <em>Basic Information</em> under <em>App Credentials</em>. They are encrypted at rest. If <code className="font-mono">/factory</code> answers <code className="font-mono">dispatch_failed</code>, paste the signing secret again.
          </>
        }
        flush
      >
        <SlackCredentialsForm connected={connection !== null} clientId={connection?.config.oauthClientId ?? ""} notify={connection?.config.notify ?? null} />
      </Step>
      {connection ? (
        <Step title="Notifications" description="Where questions, reviews and failures go. Changing it keeps the credentials." flush>
          <SlackDestinationForm notify={connection.config.notify} />
        </Step>
      ) : null}
      <Step
        n={3}
        title="Everyone links their Slack account"
        description={
          <>
            Slack acts only as a linked factory user. Each owner or member opens{" "}
            <Link className={link} href="/settings/account">
              Account
            </Link>{" "}
            and clicks <em>Connect Slack</em>. Anyone else who runs <code className="font-mono">/factory</code> gets a link to do that first.
          </>
        }
      />
    </Page>
  );
}

/**
 * One numbered setup step as a card: the number and title in the header, then the explanation and the step's content in
 * the body, the same in every step. `flush` lets a form own the body's padding and footer under the explanation.
 */
function Step({ n, title, description, flush = false, children }: { n?: number; title: string; description?: ReactNode; flush?: boolean; children?: ReactNode }) {
  const explanation = description ? <p className="text-pretty text-muted-foreground text-sm">{description}</p> : null;
  return (
    <section className="overflow-hidden rounded-xl border bg-card shadow-xs/5">
      <header className="flex items-center gap-3 p-4">
        {n === undefined ? null : <span className="flex size-5 shrink-0 items-center justify-center rounded-full border text-[11px] text-muted-foreground tabular-nums">{n}</span>}
        <h2 className="min-w-0 font-medium text-sm">{title}</h2>
      </header>
      {flush ? (
        <div className="border-t">
          {explanation ? <div className="px-4 pt-4">{explanation}</div> : null}
          {children}
        </div>
      ) : (
        <div className="flex flex-col gap-3 border-t p-4">
          {explanation}
          {children}
        </div>
      )}
    </section>
  );
}

function Status({ connection, destination, health, tone }: { connection: Connection; destination: SlackDestination | null; health: SlackDeliveryHealth | null; tone: ConnectionTone }) {
  const lastError = health?.lastError;
  const where = connection.config.notify.kind === "channel" ? `Notifications in channel ${connection.config.notify.id}` : "Notifications in the owner's DM";
  const status = connection.state === "connecting" ? "Checking the token with Slack." : connection.state === "failed" ? (connection.detail ?? "Slack refused the credentials.") : where;
  const notes = [
    connection.state === "connected" && connection.detail ? (
      <p key="detail" className="text-muted-foreground text-sm">
        {connection.detail}
      </p>
    ) : null,
    destination?.kind === "blocked" ? (
      <p key="blocked" data-slack-blocked className="text-destructive-foreground text-sm">
        Notifications are off. {destination.why}
      </p>
    ) : null,
    health && health.stuck > 0 ? (
      <p key="stuck" data-slack-stuck className="text-destructive-foreground text-sm">
        {health.stuck === 1 ? "1 notification" : `${health.stuck} notifications`} stopped after {SLACK_SYNC.maxFailures} failed tries. Save and check again to retry.
      </p>
    ) : null,
    lastError ? (
      <p key="error" data-slack-last-error className="text-muted-foreground text-sm">
        Last delivery error, <LocalTime iso={lastError.at.toISOString()} />: {lastError.error}
      </p>
    ) : null,
  ].filter(Boolean);
  return (
    <ConnectionCard data-slack-state={connection.state} header={<ConnectionHeader heading="h2" label={connection.state === "connected" ? `Workspace ${connection.config.teamName || connection.config.teamId}` : "Slack"} mark="Slack" tone={tone} status={status} />}>
      {notes.length > 0 ? notes : null}
    </ConnectionCard>
  );
}
