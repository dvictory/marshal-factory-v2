import { type GitHubAppInfo, recentDeliveries, storedGitHubApp, webhookSecret } from "@factory/db";
import { ingressOf, PERMISSION_LABELS } from "@factory/core";
import { type AppConfig, appManifest, type Installations, installUrl, MANIFEST_FORM_URL, missingPermissions, REQUIRED_APP_CONFIG } from "@factory/github";
import { randomBytes } from "node:crypto";
import { authConfig } from "../../../../auth";
import { MANIFEST_STATE_FLOW } from "../../../../github-app";
import { issueState } from "../../../../oauth-state";
import { requireCan } from "../../../../principal";
import { db, sealingKey } from "../../../../services";
import { webhookOrigin } from "../../../../webhook-origin";
import { WebhookSection } from "./webhook-section";
import { storedApp } from "../../../../github/app";
import { type HookState, readHookState } from "../../../../github/hook-state";
import { pageTitle } from "@/lib/page-title";
import { CheckMark, Unreachable } from "@/components/setup/setup-marks";
import { ConnectionCard, ConnectionHeader } from "@/components/kit/connection";
import { Page } from "@/components/shell/page";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";

export const metadata = pageTitle("GitHub App", "Setup");

export const dynamic = "force-dynamic";

const RESULTS: Record<string, { text: string; tone: "success" | "info" | "error" }> = {
  saved: { text: "The GitHub App was created and saved. Install it on repositories next.", tone: "success" },
  already_stored: { text: "This factory already has a GitHub App, shown below.", tone: "info" },
  bad_state: { text: "The callback did not come from this session's Create button, or that button was already used, so nothing was saved. Start again from this page.", tone: "error" },
  missing_code: { text: "GitHub sent no code back, so nothing was saved. Start again from this page.", tone: "error" },
  code_rejected: { text: "GitHub rejected the code. It is single-use and expires after an hour. Start again from this page.", tone: "error" },
  wrong_owner: { text: "The App GitHub created belongs to another account than the signed-in owner, so nothing was saved. Delete that App on GitHub and start again from this page.", tone: "error" },
};

const link = "underline underline-offset-4 hover:text-foreground";
/** The muted footer line's link keeps the underline every other link has, and a tap target tall enough on a phone. */
const footerLink = `${link} inline-block py-1`;

export default async function GitHubAppSetup({ searchParams }: { searchParams: Promise<{ result?: string | string[] }> }) {
  const owner = await requireCan("change_settings");
  const { result } = await searchParams;
  const notice = typeof result === "string" ? RESULTS[result] : undefined;
  const app = await storedGitHubApp(db().db);
  const installations = app ? await installationsOf() : null;
  const badge = !app ? ({ variant: "outline", text: "Not connected" } as const) : installations?.kind === "unreachable" ? ({ variant: "warning", text: "GitHub did not answer" } as const) : ({ variant: "success", text: "Connected" } as const);
  return (
    <Page
      parent={{ href: "/setup", label: "Setup" }}
      width="2xl"
      crumb="GitHub App"
      actions={
        <Badge variant={badge.variant} data-github-app={app ? "stored" : "none"}>
          {badge.text}
        </Badge>
      }
    >
      <h1 className="sr-only">GitHub App</h1>
      <p className="text-pretty text-muted-foreground text-sm">The factory pushes branches and opens PRs as its own GitHub App, and reads checks, statuses and Actions through it.</p>
      {notice ? (
        <Alert role="status" variant={notice.tone}>
          <AlertDescription className="text-foreground">{notice.text}</AlertDescription>
        </Alert>
      ) : null}
      {app && installations ? <StoredApp app={app} installations={installations} /> : <CreateApp state={await newManifestState(owner.sessionId)} />}
    </Page>
  );
}

async function newManifestState(sessionId: string): Promise<string> {
  return issueState(db().db, authConfig(process.env).secret, MANIFEST_STATE_FLOW, sessionId, Date.now());
}

function CreateApp({ state }: { state: string }) {
  const manifest = appManifest(authConfig(process.env).baseURL, randomBytes(3).toString("hex"), { webhookOrigin: ingressOf(process.env) === "webhook" ? webhookOrigin() : null });
  return (
    <ConnectionCard
      header={<ConnectionHeader heading="h2" label="Create the GitHub App" mark="GitHub" tone="off" status="Not connected" />}
      footer="Nothing is installed until you pick repositories in the next step."
      footerAction={
        <form method="post" action={`${MANIFEST_FORM_URL}?state=${encodeURIComponent(state)}`}>
          <input type="hidden" name="manifest" value={JSON.stringify(manifest)} />
          <Button type="submit">Create GitHub App</Button>
        </form>
      }
    >
      <p className="text-pretty text-muted-foreground text-sm">
        GitHub creates it under your account with read and write access to contents and pull requests, and read access to checks, commit statuses and Actions. You confirm on GitHub and come back here.
      </p>
    </ConnectionCard>
  );
}

type InstallationCheck = { kind: "listed"; app: AppConfig; installations: Installations; hook: HookState } | { kind: "unreachable"; error: string };

async function installationsOf(): Promise<InstallationCheck> {
  try {
    const app = await storedApp();
    if (!app) return { kind: "unreachable", error: "the App's credentials are missing" };
    const [config, installations, hook] = await Promise.all([app.config(), app.installations(), readHookState(app, webhookOrigin())]);
    return { kind: "listed", app: config, installations, hook };
  } catch (error) {
    return { kind: "unreachable", error: error instanceof Error ? error.message : String(error) };
  }
}

const installedOn = (installations: Installations) => installations.map((installation) => installation.account?.login ?? `installation ${installation.id}`).join(", ");

async function StoredApp({ app, installations }: { app: GitHubAppInfo; installations: InstallationCheck }) {
  const secretStored = (await webhookSecret(db().db, sealingKey())) !== null;
  const webhook = {
    origin: webhookOrigin(),
    slug: app.slug,
    secretStored,
    events: installations.kind === "listed" ? installations.app.events : null,
    hook: installations.kind === "listed" ? installations.hook : ({ kind: "unknown", error: installations.error } as const),
    firstDeliveryAt: app.firstDeliveryAt,
    deliveries: await recentDeliveries(db().db, "github", 10),
  };
  const listed = installations.kind === "listed" ? installations.installations : null;
  const tone = installations.kind === "unreachable" ? "failed" : listed && listed.length > 0 ? "on" : "partial";
  const status = installations.kind === "unreachable" ? "GitHub did not answer" : listed && listed.length > 0 ? `Installed on ${installedOn(listed)}` : "Not installed on any account yet";
  return (
    <>
      <ConnectionCard
        data-github-app-card
        header={
          <ConnectionHeader heading="h2" label={<span className="font-mono text-[13px]">{app.slug}</span>} mark="GitHub" tone={tone} status={status}>
            {/* Primary only when GitHub says the App is installed nowhere: then installing is the owner's next step. */}
            <Button variant={listed?.length === 0 ? "default" : "outline"} render={<a href={installUrl(app.slug)} />}>
              Install on repositories
            </Button>
          </ConnectionHeader>
        }
        footer={
          <>
            App id <span className="font-mono tabular-nums">{app.appId}</span>, created by {app.ownerLogin}.{" "}
            <a className={footerLink} href={app.htmlUrl}>
              Open on GitHub
            </a>
          </>
        }
      >
        {installations.kind === "unreachable" ? <Unreachable what="Could not ask GitHub where the App is installed." error={installations.error} /> : <Checklist app={installations.app} installations={installations.installations} slug={app.slug} />}
      </ConnectionCard>
      {ingressOf(process.env) === "webhook" ? <WebhookSection {...webhook} /> : <Polling />}
    </>
  );
}

const Polling = () => (
  <p className="text-pretty text-muted-foreground text-sm" data-ingress="poll">
    The factory reads GitHub every few minutes, so it needs no webhook. To have GitHub call it as well, give its webhook routes a public address in <code className="font-mono text-xs">FACTORY_WEBHOOK_URL</code> and set{" "}
    <code className="font-mono text-xs">FACTORY_INGRESS=webhook</code>.
  </p>
);

const permissionName = (name: string) => `${PERMISSION_LABELS[name] ?? name} ${REQUIRED_APP_CONFIG.permissions[name as keyof typeof REQUIRED_APP_CONFIG.permissions]}`;

/** GitHub adds a permission to the App at once, but an installation holds it only after its owner approves the change. */
function Checklist({ app, installations, slug }: { app: AppConfig; installations: Installations; slug: string }) {
  const onApp = missingPermissions(app.permissions);
  const pending = installations.map((i) => ({ who: i.account?.login ?? `installation ${i.id}`, missing: missingPermissions(i.permissions) })).filter((i) => i.missing.length > 0);
  const complete = onApp.length === 0 && pending.length === 0;
  return (
    <div data-checklist={complete ? "complete" : "missing"} className="flex flex-col gap-2">
      <h3 className="font-medium text-sm">Permissions</h3>
      <ul className="grid gap-x-4 gap-y-1 sm:grid-cols-2">
        {Object.keys(REQUIRED_APP_CONFIG.permissions).map((name) => {
          const missing = onApp.includes(name as (typeof onApp)[number]) || pending.some((i) => i.missing.includes(name as (typeof onApp)[number]));
          return (
            <li key={name} data-permission={name} data-state={missing ? "missing" : "present"} className="flex items-center gap-2 text-sm">
              <CheckMark ok={!missing} />
              <span className={missing ? undefined : "text-muted-foreground"}>{permissionName(name)}</span>
              <span className="sr-only">{missing ? "missing" : "present"}</span>
            </li>
          );
        })}
      </ul>
      {onApp.length > 0 ? (
        <p className="text-pretty text-sm">
          The App lacks {onApp.map(permissionName).join(", ")}. Add {onApp.length === 1 ? "it" : "them"} under{" "}
          <a className={link} href={`https://github.com/settings/apps/${encodeURIComponent(slug)}/permissions`}>
            Permissions & events
          </a>{" "}
          on GitHub.
        </p>
      ) : null}
      {pending.map((i) => (
        <p key={i.who} className="text-pretty text-sm">
          The installation on {i.who} has not approved {i.missing.map(permissionName).join(", ")}. Its owner approves the change from GitHub&apos;s installation settings.
        </p>
      ))}
      {complete ? <p className="text-muted-foreground text-xs">Every permission is on the App and on every installation.</p> : null}
    </div>
  );
}

