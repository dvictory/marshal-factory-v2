import { can, type FailureStreak, HARNESSES, type HealthReadings, healthOf, type Source, type SweepGroup, type TickStep, worstLevel } from "@factory/core";
import { type BuildMark, newestBaseSnapshotOverview, snapshotHistory } from "@factory/db";
import { ChevronRightIcon, CheckIcon, CircleAlertIcon } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";
import { BaseSnapshotCard } from "@/components/base-snapshot-card";
import { type BarBuild, type BarImage, BuildBars, type ImageState } from "@/components/health/build-bars";
import { BUILD_SLOTS } from "@/components/health/build-slots";
import { type ConsoleCheck, HealthConsole } from "@/components/health/health-console";
import { Page } from "@/components/shell/page";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { healthReadings } from "../../../health-readings";
import { formatAgo, formatUtc, NEVER } from "../../../live/format";
import { tickSummary, warmLabel, warmLine } from "../../../health-view";
import { requirePrincipal } from "../../../principal";
import { db } from "../../../services";
import { pageTitle } from "@/lib/page-title";

export const metadata = pageTitle("Health");

export const dynamic = "force-dynamic";

const SOURCE_LABEL: Record<Source, string> = { dashboard: "Dashboard", github: "GitHub", linear: "Linear", slack: "Slack", onboarding: "Onboarding" };

/** Every other webhook state is a problem, which the detail already lists above its readings. */
const HOOK_HERE = "The GitHub App sends its webhooks to this factory.";

const METHOD = { api_key: "API key", subscription: "Subscription" } as const;
const METHOD_ON = { api_key: "an API key", subscription: "a subscription" } as const;

function When({ at, now }: { at: Date; now: Date }) {
  return (
    <time dateTime={at.toISOString()} title={formatUtc(at, now)}>
      {formatAgo(now.getTime() - at.getTime())}
    </time>
  );
}

const whenOr = (at: Date | null | undefined, now: Date) => (at ? <When at={at} now={now} /> : NEVER);

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

const Rows = ({ children }: { children: ReactNode }) => <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-muted-foreground tabular-nums [&_dd]:min-w-0 [&_dd]:text-foreground">{children}</dl>;

const FixLink = ({ href, children }: { href: string; children: ReactNode }) => (
  <Button className="press w-full justify-between" data-fix={href} render={<Link href={href} />} size="sm" variant="ghost">
    {children}
    <ChevronRightIcon className="text-muted-foreground" />
  </Button>
);

function Sources({ r, now }: { r: HealthReadings; now: Date }) {
  return (
    <>
      <ul className="flex flex-col gap-1.5">
        {r.sources.map((source) => (
          <li key={source.source} data-source={source.source} className="grid grid-cols-[4.5rem_minmax(0,1fr)] gap-x-3 tabular-nums">
            <span className="text-muted-foreground">{SOURCE_LABEL[source.source]}</span>
            {source.last ? (
              <span className="text-pretty">
                Last delivery <When at={source.last.at} now={now} />: <span className="font-mono text-xs">{source.last.event}</span>, {source.last.verdict}. {source.lastDay} in the last 24 hours.
              </span>
            ) : (
              <span>{r.ingress === "poll" ? "Polled every 5 minutes, no webhook." : "No delivery recorded yet."}</span>
            )}
          </li>
        ))}
      </ul>
      {r.hook === "not_asked" ? null : (
        <p className="text-muted-foreground empty:hidden" data-hook={r.hook}>
          {r.hook === "here" ? HOOK_HERE : null}
        </p>
      )}
    </>
  );
}

/** Which harnesses can run, and on what: the server key runs Claude Code with no saved connection. */
function connectionsReading(r: HealthReadings): string {
  const runs = [...(r.serverKey ? [`${HARNESSES.claude.label} on the server key`] : []), ...r.connections.map((c) => `${HARNESSES[c.provider].label} on ${METHOD_ON[c.method]}`)];
  return runs.length > 0 ? runs.join(" · ") : "No harness can run";
}

function Connections({ r, now }: { r: HealthReadings; now: Date }) {
  return (
    <Rows>
      <dt>Claude Code server key</dt>
      <dd data-server-key={r.serverKey}>{r.serverKey ? "Set" : "Not set"}</dd>
      {r.connections.map((c) => (
        <div key={c.provider} className="contents" data-provider={c.provider}>
          <dt>{HARNESSES[c.provider].label}</dt>
          <dd>
            {METHOD[c.method]}, saved <When at={c.updatedAt} now={now} />
            {c.login ? `, newest sign-in ${c.login}` : ""}
          </dd>
        </div>
      ))}
    </Rows>
  );
}

function groupLine(group: SweepGroup): string {
  if (group.state === "not_listed") return "Not found on the sandbox host";
  if (group.state === "list_failed") return "Unknown, the sandbox host did not answer";
  if (group.state === "invalid_id") return "Unknown, FACTORY_SANDBOX_GROUP_ID is not a group id";
  if (group.limit === "none") return `${group.inGroup} live. The host reported no limit for the group.`;
  if (group.limit === "unreadable") return `${group.inGroup} live. The host's limit for the group could not be read.`;
  return `${group.inGroup} of ${group.limit} live`;
}

function groupShort(group: SweepGroup): string {
  if (group.state !== "counted") return "Group count unknown";
  return typeof group.limit === "number" ? `${group.inGroup} of ${group.limit} live` : `${group.inGroup} live`;
}

function Sandboxes({ r, now }: { r: HealthReadings; now: Date }) {
  if (!r.sweep) return <p className="text-muted-foreground">Reconcile records the count every 10 minutes.</p>;
  const { listed, group } = r.sweep.reading;
  return (
    <Rows>
      <dt>Factory group</dt>
      <dd data-group={group.state} {...(group.state === "counted" ? { "data-in-group": group.inGroup, "data-limit": group.limit } : {})}>
        {groupLine(group)}
      </dd>
      <dt>Sandbox host</dt>
      <dd>{listed} live</dd>
      <dt>Counted</dt>
      <dd>
        <When at={r.sweep.at} now={now} />
      </dd>
    </Rows>
  );
}

const failureText = ({ kind, message }: FailureStreak, owner: boolean) => (owner && message ? `${kind}: ${message}` : kind);

function stepLine(step: TickStep, owner: boolean): string {
  if (step.state === "ran") return "ran";
  if (step.state === "failed") return `failed, ${failureText(step.failure, owner)}`;
  return step.failure ? `not this minute, last run failed, ${failureText(step.failure, owner)}` : "not this minute";
}

function Reconcile({ r, now, owner }: { r: HealthReadings; now: Date; owner: boolean }) {
  const swept = r.sweep ? Object.entries(r.sweep.reading.swept).map(([reason, n]) => `${n} ${reason.replaceAll("_", " ")}`) : [];
  return (
    <Rows>
      <dt>Last tick</dt>
      <dd data-tick={r.tick?.at.toISOString() ?? "never"}>{whenOr(r.tick?.at, now)}</dd>
      {r.tick?.steps.map((step) => (
        <div key={step.name} className="contents" data-step={step.name} data-state={step.state}>
          <dt>{step.name} step</dt>
          <dd className={cn("break-words", step.state === "failed" && "text-destructive-foreground!")}>{stepLine(step, owner)}</dd>
        </div>
      ))}
      <dt>Last sweep</dt>
      <dd data-sweep={r.sweep?.at.toISOString() ?? "never"}>
        {r.sweep ? (
          <>
            <When at={r.sweep.at} now={now} />, {swept.length > 0 ? `terminated ${swept.join(", ")}` : "terminated nothing"}
          </>
        ) : (
          NEVER
        )}
      </dd>
    </Rows>
  );
}

const BASE = { ready: "Ready", building: "Building", not_started: "Not built yet", failed: "Last build failed", exhausted: "3 builds failed in a row" } as const;

/** `base` replaces the plain Base row for an owner, who can see a failed build's error and start it again. */
function Snapshots({ r, base }: { r: HealthReadings; base: ReactNode }) {
  return (
    <>
      {base}
      {base && r.warm.length === 0 ? null : (
        <Rows>
          {base ? null : (
            <>
              <dt>Base</dt>
              <dd data-base={r.base}>{BASE[r.base]}</dd>
            </>
          )}
          {r.warm.map((w) => (
            <div key={w.repo} className="contents" data-warm={w.repo}>
              <dt>{w.repo}</dt>
              <dd data-warm-state={w.state}>{warmLine(w)}</dd>
            </div>
          ))}
        </Rows>
      )}
    </>
  );
}

const BASE_IMAGE: Record<HealthReadings["base"], ImageState> = { ready: "ready", building: "building", not_started: "waiting", failed: "failed", exhausted: "failed" };

const barsOf = (builds: readonly BuildMark[], owner: boolean): BarBuild[] =>
  builds.map((b) => ({ id: b.id, status: b.status, startedAt: b.startedAt, finishedAt: b.finishedAt, error: owner && b.error ? (b.error.split("\n", 1)[0] ?? null) : null }));

function imagesOf(r: HealthReadings, history: Awaited<ReturnType<typeof snapshotHistory>>, owner: boolean): BarImage[] {
  const warm = r.warm.map((w): BarImage => {
    return { id: w.repo, name: w.repo, detail: "warm snapshot", state: warmLabel(w.state), builds: barsOf(history.warm.find((h) => h.repo === w.repo)?.builds ?? [], owner) };
  });
  if (history.base.length === 0 && warm.length === 0) return [];
  return [{ id: "base", name: "Base image", detail: "every sandbox starts here", state: BASE_IMAGE[r.base], builds: barsOf(history.base, owner) }, ...warm];
}

const baseNotice = (base: string | string[] | undefined) => (base === "started" || base === "not_started" ? base : null);

export default async function HealthPage({ searchParams }: { searchParams: Promise<{ base?: string | string[] }> }) {
  const me = await requirePrincipal();
  const owner = can(me.role, "change_settings");
  const now = new Date();
  const [r, overview, history, { base }] = await Promise.all([healthReadings(now, { askGitHub: owner }), owner ? newestBaseSnapshotOverview(db().db) : null, snapshotHistory(db().db, BUILD_SLOTS), searchParams]);
  const health = healthOf(r, now);
  const levels = Object.values(health).map((section) => section.level);
  const overall = worstLevel(levels);
  const attention = levels.filter((level) => level !== "ok").length;
  const fix = (href: string, label: string) => (owner ? <FixLink href={href}>{label}</FixLink> : null);
  const lastDelivery = r.sources.reduce<Date | null>((newest, source) => (source.last && (!newest || source.last.at > newest) ? source.last.at : newest), null);
  const lastSaved = r.connections.reduce<Date | null>((newest, c) => (!newest || c.updatedAt > newest ? c.updatedAt : newest), null);
  const newestBase = history.base.at(-1);
  const warmReady = r.warm.filter((w) => w.ready).length;

  const checks: ConsoleCheck[] = [
    {
      id: "sources",
      title: "Sources",
      description: r.ingress === "poll" ? "Where jobs come from. The factory reads each one every 5 minutes." : "Where jobs come from, and the last delivery each one sent.",
      ...health.sources,
      reading: `${r.sources.map((source) => SOURCE_LABEL[source.source]).join(", ")} · ${r.ingress === "poll" ? "polled every 5 minutes" : `${plural(r.sources.reduce((n, source) => n + source.lastDay, 0), "delivery", "deliveries")} in 24h`}`,
      updated: whenOr(lastDelivery, now),
      detail: <Sources r={r} now={now} />,
      fix: fix("/setup/github-app", "Open the GitHub App setup"),
    },
    {
      id: "connections",
      title: "Provider connections",
      description: "The harnesses a job can run on.",
      ...health.connections,
      reading: connectionsReading(r),
      // Provider connections are configuration: with only the server's key nothing was ever saved, which is not a missing reading.
      updated: lastSaved ? <When at={lastSaved} now={now} /> : null,
      detail: <Connections r={r} now={now} />,
      fix: fix("/settings/harnesses", "Open Harnesses"),
    },
    {
      id: "sandboxes",
      title: "Sandboxes",
      description: "Live Incus sandboxes, from the last sweep.",
      ...health.sandboxes,
      reading: r.sweep ? `${groupShort(r.sweep.reading.group)} · ${r.sweep.reading.listed} on the host` : "No sweep yet",
      updated: whenOr(r.sweep?.at, now),
      detail: <Sandboxes r={r} now={now} />,
      fix: null,
    },
    {
      id: "reconcile",
      title: "Reconcile",
      description: "A queue task that a systemd timer starts when something is due, at least every 10 minutes. It kicks due jobs, builds snapshots and sweeps sandboxes.",
      ...health.reconcile,
      reading: tickSummary(r.tick?.steps ?? null),
      updated: whenOr(r.tick?.at, now),
      detail: <Reconcile r={r} now={now} owner={owner} />,
      fix: null,
    },
    {
      id: "snapshots",
      title: "Snapshots",
      description: "The base image, a ZFS snapshot every sandbox starts from, and each repo's warm snapshot.",
      ...health.snapshots,
      reading: `Base: ${BASE[r.base].toLowerCase()}${r.warm.length > 0 ? ` · ${warmReady} of ${plural(r.warm.length, "repo")} warm` : ""}`,
      updated: whenOr(newestBase?.finishedAt ?? newestBase?.startedAt, now),
      detail: <Snapshots r={r} base={owner ? <BaseSnapshotCard overview={overview} notice={baseNotice(base)} ticking={r.tick !== null} /> : null} />,
      // Repositories fixes a warm snapshot, never the base image, which the detail's own Build again restarts.
      fix: r.warm.some((w) => !w.ready) ? fix("/repos", "Open Repositories") : null,
    },
  ];

  return (
    <Page
      title="Health"
      width="6xl"
      actions={
        <span
          className={cn(
            "flex h-7 items-center gap-1.5 rounded-full border px-2.5 font-medium text-xs",
            overall === "ok" ? "border-success/30 bg-success/8 text-success-foreground" : overall === "warn" ? "border-warning/40 bg-warning/10 text-warning-foreground" : "border-destructive/30 bg-destructive/8 text-destructive-foreground",
          )}
          data-overall={overall}
        >
          {overall === "ok" ? <CheckIcon className="size-3.5" /> : <CircleAlertIcon className="size-3.5" />}
          {overall === "ok" ? (
            <>
              <span className="sm:hidden">All clear</span>
              <span className="hidden sm:inline">Everything is working</span>
            </>
          ) : (
            `${attention} need${attention === 1 ? "s" : ""} attention`
          )}
        </span>
      }
    >
      <HealthConsole checks={checks} opening={baseNotice(base) ? "snapshots" : null} history={<BuildBars images={imagesOf(r, history, owner)} ticking={r.tick !== null} />} />
    </Page>
  );
}
