import { AUTONOMY_LABEL, HARNESS_IDS, type HarnessId, jobPath, turnCredentialSource, type WarmSnapshotState, missingEnv, type OnboardingJobView, onboardingStateOf, type Recipe, RECIPE_PATH, type RepoFullName, SECRET_MIN_LENGTH } from "@factory/core";
import { listConnections, newestOnboardingJobs, listRepoPolicies, listRepoRecipes, listRepoSecrets, newestBaseSnapshotOverview, type RepoRecipe, type RepoRow, type RepoSecretInfo, type WarmSnapshotOverview, warmSnapshotOverviews } from "@factory/db";
import type { ReachableRepo } from "@factory/github";
import { PlugIcon } from "lucide-react";
import Link from "next/link";
import { randomUUID } from "node:crypto";
import type { ReactNode } from "react";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { RefreshButton } from "@/components/kit/refresh-button";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConnectionHeader, type ConnectionTone } from "@/components/kit/connection";
import { LiveRefresh } from "@/components/kit/live-refresh";
import { ScrollIntoView } from "@/components/kit/scroll-into-view";
import { RepoDisclosure, RepoDisclosureTrigger } from "@/components/repos/repo-disclosure";
import { SettingsSection } from "@/components/kit/settings";
import { LocalTime } from "@/components/local-time";
import { RepoPolicyForm } from "@/components/repos/repo-policy-form";
import { DeleteSecretButton, SecretChecksToggle, SecretForm, SecretNote, SecretNotes } from "@/components/repos/secret-form";
import { requireCan } from "../../../principal";
import { db } from "../../../services";
import { addRepository, rebuildWarmSnapshot, refreshRecipe, setRepositoryEnabled } from "./actions";
import { type Reach, reachableRepos, sameRepo } from "./reach";
import { noticeOf, noticeToneOf } from "./result";
import { Page } from "@/components/shell/page";
import { pageTitle } from "@/lib/page-title";

export const metadata = pageTitle("Repositories");

export const dynamic = "force-dynamic";

const listOf = (value: string | string[] | undefined): string[] => (value === undefined ? [] : Array.isArray(value) ? value : [value]);

export default async function RepositoriesPage({ searchParams }: { searchParams: Promise<{ result?: string | string[]; repo?: string | string[]; after?: string | string[]; since?: string | string[] }> }) {
  await requireCan("change_settings");
  const { result, repo, after, since } = await searchParams;
  const notice = noticeOf(result, repo);
  const warmOnCurrentBase = async () => warmSnapshotOverviews(db().db, (await newestBaseSnapshotOverview(db().db))?.newest ?? null);
  const [registered, recipes, secrets, warm, reach, onboarding, connections] = await Promise.all([
    listRepoPolicies(db().db),
    listRepoRecipes(db().db),
    listRepoSecrets(db().db),
    warmOnCurrentBase(),
    reachableRepos(),
    newestOnboardingJobs(db().db),
    listConnections(db().db),
  ]);
  const methods = Object.fromEntries(connections.map((row) => [row.provider, row.method]));
  const connected = HARNESS_IDS.filter((id) => turnCredentialSource(id, methods[id] ?? null, null) !== null);
  const actedOn = listOf(repo);
  // A notice about one registered repository shows in its card, where the owner clicked; any other at the top.
  const inCard = notice !== null && registered.some((row) => actedOn.includes(row.fullName));
  const card = inCard ? { repo: actedOn[0] ?? "", text: notice, tone: noticeToneOf(result), reading: result === "recipe_reading" ? { after: numberParam(after), since: numberParam(since) } : null } : null;
  return (
    <Page title="Repositories" width="2xl">
      <div>
        <p className="text-pretty text-muted-foreground text-sm">The New job form offers the enabled repositories. A disabled one keeps its settings, and jobs already running in it carry on.</p>
      </div>
      {notice && !inCard ? (
        <Alert role="status" variant={noticeToneOf(result)}>
          <AlertDescription className="text-foreground">{notice}</AlertDescription>
        </Alert>
      ) : null}
      <Registered repos={registered} recipes={recipes} secrets={secrets} warm={warm} reach={reach} onboarding={onboarding} acted={actedOn} connected={connected} notice={card} />
      <Available repos={registered} reach={reach} />
    </Page>
  );
}

function Registered({
  repos,
  recipes,
  secrets,
  warm,
  reach,
  onboarding,
  acted,
  connected,
  notice,
}: {
  acted: string[];
  connected: HarnessId[];
  notice: CardNotice | null;
  repos: (RepoRow & { revision: number })[];
  recipes: RepoRecipe[];
  secrets: RepoSecretInfo[];
  warm: WarmSnapshotOverview[];
  reach: Reach;
  onboarding: Map<RepoFullName, OnboardingJobView>;
}) {
  const lost = (repo: RepoRow) => reach.kind === "listed" && !reach.repos.some((r) => sameRepo(r.fullName, repo.fullName));
  const summaries = new Map(
    repos.map((repo) => {
      const read = recipes.find((r) => r.repo === repo.fullName) ?? null;
      return [repo.fullName, summaryOf(repo, read, onboarding.get(repo.fullName) ?? null, warm.find((w) => w.repo === repo.fullName) ?? null, secrets.filter((s) => s.repo === repo.fullName))] as const;
    }),
  );
  // Open while the URL names no `open` list: the repository an action just touched and the first one that needs attention.
  const firstAttention = repos.find((repo) => summaries.get(repo.fullName)?.attention)?.fullName;
  const fallbackOpen = firstAttention ? [...acted, firstAttention] : acted;
  return (
    <SettingsSection title="Registered" action={<span className="text-muted-foreground text-xs tabular-nums">{repos.filter((repo) => repo.enabled).length} of {repos.length} enabled</span>}>
      {repos.length === 0 ? (
        <p className="rounded-xl border bg-card px-4 py-6 text-center text-muted-foreground text-sm">No repository is registered yet. Add one from the list below.</p>
      ) : (
        <ul aria-label="Registered repositories" className="flex flex-col gap-4">
          {repos.map((repo) => {
            const recipe = recipes.find((r) => r.repo === repo.fullName) ?? null;
            const noAccess = lost(repo);
            const summary = summaries.get(repo.fullName) ?? { parts: [], tone: "off" as const, attention: false };
            return (
              <li key={repo.fullName} aria-label={repo.fullName}>
                <RepoDisclosure
                  repo={repo.fullName}
                  fallbackOpen={fallbackOpen}
                  header={
                    <>
                    <ConnectionHeader
                      label={<span className="font-mono text-[13px]">{repo.fullName}</span>}
                      mark={repo.fullName}
                      tone={noAccess ? "failed" : summary.tone}
                      dim={!repo.enabled}
                      status={<SummaryLine enabled={repo.enabled} noAccess={noAccess} parts={summary.parts} />}
                    >
                      <form action={setRepositoryEnabled}>
                        <input type="hidden" name="repo" value={repo.fullName} />
                        <input type="hidden" name="enabled" value={String(!repo.enabled)} />
                        <input type="hidden" name="requestId" value={randomUUID()} />
                        <Button type="submit" variant="outline" size="sm" aria-label={`${repo.enabled ? "Disable" : "Enable"} ${repo.fullName}`}>
                          {repo.enabled ? "Disable" : "Enable"}
                        </Button>
                      </form>
                      <RepoDisclosureTrigger repo={repo.fullName} />
                    </ConnectionHeader>
                    {notice?.repo === repo.fullName ? <CardNoticeLine notice={notice} readAt={recipe?.readAt ?? null} /> : null}
                    </>
                  }
                >
                  <Field
                    title="Recipe"
                    action={
                      <form action={refreshRecipe}>
                        <input type="hidden" name="repo" value={repo.fullName} />
                        <input type="hidden" name="requestId" value={randomUUID()} />
                        <Button type="submit" variant="ghost" size="xs" aria-label={`Refresh recipe of ${repo.fullName}`}>
                          Refresh
                        </Button>
                      </form>
                    }
                  >
                    <Onboarding repo={repo.fullName} read={recipe} job={onboarding.get(repo.fullName) ?? null} />
                  </Field>
                  <WarmState repo={repo.fullName} hasRecipe={Boolean(recipe?.recipe)} invalid={Boolean(recipe?.error)} overview={warm.find((w) => w.repo === repo.fullName) ?? null} />
                  <RepoPolicyForm repo={repo.fullName} policy={repo.policy} revision={repo.revision} connected={connected} />
                  <Secrets repo={repo.fullName} recipe={recipe?.recipe?.recipe ?? null} invalid={Boolean(recipe?.error)} saved={secrets.filter((s) => s.repo === repo.fullName)} />
                </RepoDisclosure>
              </li>
            );
          })}
        </ul>
      )}
    </SettingsSection>
  );
}

/** `reading.after` is the read recorded when the owner asked for a new one, `reading.since` when they asked, both in epoch ms. */
type CardNotice = { repo: string; text: string; tone: ReturnType<typeof noticeToneOf>; reading: { after: number; since: number } | null };

const numberParam = (value: string | string[] | undefined) => Number(typeof value === "string" ? value : 0) || 0;

const READ_WAIT_MS = 45_000;

/** The notice for a recipe read: under way while the page polls, then landed, or a nudge once it has taken too long. */
function readingNotice({ after, since }: { after: number; since: number }, readAt: Date | null, now: number): { text: string; tone: CardNotice["tone"]; polling: boolean } | null {
  if (readAt !== null && readAt.getTime() > after) return { text: "Recipe read from main.", tone: "success", polling: false };
  if (now - since > READ_WAIT_MS) return { text: "The read has not landed yet. GitHub may be slow or unreachable: click Refresh to try again.", tone: "error", polling: false };
  return null;
}

/** The result of the last action on this card, under its header, scrolled into view. A recipe read keeps the card live until it lands. */
function CardNoticeLine({ notice, readAt }: { notice: CardNotice; readAt: Date | null }) {
  const reading = notice.reading ? readingNotice(notice.reading, readAt, Date.now()) : null;
  const text = reading?.text ?? notice.text;
  return (
    <div className="px-4 pb-3" data-card-notice={notice.reading ? (reading ? (reading.tone === "success" ? "read" : "late") : "reading") : "result"}>
      <ScrollIntoView />
      <Alert role="status" variant={reading?.tone ?? notice.tone}>
        <AlertDescription className="text-foreground">{text}</AlertDescription>
      </Alert>
      <LiveRefresh active={notice.reading !== null && reading === null} forMs={READ_WAIT_MS + 15_000} />
    </div>
  );
}

type SummaryPart = { text: string; warn?: true };

const RECIPE_SUMMARY: Record<ReturnType<typeof onboardingStateOf>["kind"], SummaryPart> = {
  unread: { text: "Recipe not read" },
  ready: { text: "Recipe ready" },
  invalid: { text: "Recipe invalid", warn: true },
  needs_recipe: { text: "Needs a recipe", warn: true },
  writing: { text: "Writing the recipe" },
  needs_answer: { text: "Onboarding needs you", warn: true },
  pr_open: { text: "Recipe PR open" },
  landing: { text: "Recipe PR merged" },
  failed: { text: "Onboarding failed", warn: true },
};

const WARM_SUMMARY: Record<WarmSnapshotState, SummaryPart | null> = {
  none: null,
  building: { text: "snapshot building" },
  ready: { text: "warm snapshot ready" },
  stale: { text: "snapshot stale" },
  failed: { text: "snapshot failed", warn: true },
};

/** The one line a folded repository card shows: recipe, warm snapshot, autonomy and secrets, with what needs the owner marked. */
function summaryOf(repo: RepoRow, read: RepoRecipe | null, job: OnboardingJobView | null, overview: WarmSnapshotOverview | null, saved: RepoSecretInfo[]): { parts: SummaryPart[]; tone: ConnectionTone; attention: boolean } {
  const recipe = onboardingStateOf(read && { hash: read.recipe?.hash ?? null, error: read.error, readAt: read.readAt }, job);
  const missing = missingEnv(read?.recipe?.recipe ?? undefined, saved.map((s) => s.name));
  const parts = [
    RECIPE_SUMMARY[recipe.kind],
    WARM_SUMMARY[overview?.state ?? "none"],
    { text: AUTONOMY_LABEL[repo.policy.autonomy] },
    missing.length > 0 ? ({ text: `${missing.length} ${missing.length === 1 ? "secret" : "secrets"} missing`, warn: true } as const) : saved.length > 0 ? { text: `${saved.length} ${saved.length === 1 ? "secret" : "secrets"}` } : null,
  ].filter((part): part is SummaryPart => part !== null);
  // Warnings lead, so a clamped line never hides what needs the owner.
  parts.sort((a, b) => Number(Boolean(b.warn)) - Number(Boolean(a.warn)));
  const attention = parts.some((part) => part.warn);
  return { parts, attention, tone: attention ? "partial" : repo.enabled ? "on" : "off" };
}

/** "Enabled" never sits next to a lost App: the problem takes its place. */
function SummaryLine({ enabled, noAccess, parts }: { enabled: boolean; noAccess: boolean; parts: SummaryPart[] }) {
  return (
    <>
      {noAccess && enabled ? null : <span className="text-foreground">{enabled ? "Enabled" : "Disabled"}</span>}
      {noAccess ? <span className="text-destructive-foreground">{enabled ? "" : " · "}GitHub App has no access</span> : null}
      {parts.map((part) => (
        <span key={part.text} className={part.warn ? "text-warning-foreground" : undefined}>
          {" · "}
          {part.text}
        </span>
      ))}
    </>
  );
}

/** One field of a repository card: a title with an optional quiet control on the right, then its content. */
function Field({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex min-h-6 items-center justify-between gap-2">
        <h3 className="font-medium text-sm">{title}</h3>
        {action}
      </div>
      {children}
    </div>
  );
}

/**
 * Names, purposes and times only: the page never holds a value, so none can reach the HTML. A value is typed into a
 * password field and posted once.
 */
/** `invalid`: main's recipe did not parse; `recipe` is then the last good one kept, if any. */
function Secrets({ repo, recipe, invalid, saved }: { repo: RepoFullName; recipe: Recipe | null; invalid: boolean; saved: RepoSecretInfo[] }) {
  const listed = recipe?.env ?? [];
  const savedOf = (name: string) => saved.find((s) => s.name === name) ?? null;
  const unlisted = saved.filter((s) => !listed.some((env) => env.name === s.name));
  const missing = missingEnv(recipe ?? undefined, saved.map((s) => s.name));
  return (
    <section aria-label={`Secrets of ${repo}`} className="flex flex-col gap-1.5">
      <SecretNotes>
      <h3 className="flex min-h-6 items-center font-medium text-sm">Secrets</h3>
      <p className="text-pretty text-muted-foreground text-xs">
        {listed.length > 0
          ? "Setup gets the secrets the recipe lists as environment variables."
          : recipe
            ? "The recipe lists no env names, so setup gets every secret saved here."
            : invalid
              ? "The recipe is invalid, so no setup runs until it is fixed. Then setup gets the secrets saved here."
              : "No recipe yet, so no setup runs. Once one is read, setup gets the secrets saved here."}{" "}
        Values are encrypted, never shown again, kept from the agent, and [redacted] in setup logs once {SECRET_MIN_LENGTH} or more characters long. Recipe checks run the agent&apos;s code, so they
        get a secret only when you turn on Also available to recipe checks for it.
      </p>
      {missing.length > 0 ? (
        <p className="text-xs text-warning-foreground">
          Missing required: {missing.join(", ")}. Jobs in this repository fail setup until each is saved.
        </p>
      ) : null}
      <ul aria-label={`Secret names of ${repo}`} className="mt-1 flex flex-col divide-y overflow-hidden rounded-lg border bg-background empty:hidden">
        {listed.map((env) => (
          <SecretRow key={env.name} repo={repo} name={env.name} saved={savedOf(env.name)} required={env.required} purpose={env.purpose} inRecipe />
        ))}
        {unlisted.map((s) => (
          <SecretRow key={s.name} repo={repo} name={s.name} saved={s} required={false} purpose={listed.length > 0 ? "Not in the recipe, so setup does not get it." : ""} inRecipe={listed.length === 0} />
        ))}
      </ul>
      <SecretNote />
      {listed.length === 0 ? <SecretForm repo={repo} name={null} /> : null}
      </SecretNotes>
    </section>
  );
}

/** `inRecipe`: setup gets it, so checks can too; a secret the recipe leaves out reaches neither, and has no checks box. */
function SecretRow({ repo, name, saved, required, purpose, inRecipe }: { repo: RepoFullName; name: string; saved: RepoSecretInfo | null; required: boolean; purpose: string; inRecipe: boolean }) {
  return (
    <li aria-label={name} className="flex flex-col gap-1.5 px-3 py-2.5">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium font-mono text-xs">{name}</span>
        {required ? <Badge variant="secondary">Required</Badge> : null}
        {saved ? <Badge variant="success">Set</Badge> : required ? <Badge variant="warning">Missing</Badge> : <Badge variant="outline">Not set</Badge>}
        {saved ? (
          <span className="text-xs text-muted-foreground">
            Updated <LocalTime iso={saved.updatedAt.toISOString()} />.
          </span>
        ) : null}
      </div>
      {purpose ? <p className="text-xs text-muted-foreground">{purpose}</p> : null}
      <div className="flex flex-wrap items-center gap-2">
        <SecretForm repo={repo} name={name} />
        {saved ? <DeleteSecretButton repo={repo} name={name} /> : null}
      </div>
      {saved && inRecipe ? <SecretChecksToggle repo={repo} name={name} checks={saved.checks} /> : null}
    </li>
  );
}

const shortHash = (hash: string) => hash.slice(0, 12);

/** A recipe error read before errors ended as sentences still ends before the read time that follows it. */
const sentence = (text: string) => (/[.!?]$/.test(text) ? text : `${text}.`);

/** A recipe error marks field names with backticks, as markdown does; here they read as code, not as characters. */
const withCode = (text: string): ReactNode[] => text.split("`").map((part, index) => (index % 2 === 1 ? <code key={index} className="font-mono text-[0.92em]">{part}</code> : part));

const jobLink = (job: string, label = "Open the job") => (
  <Link href={jobPath(job)} className="underline underline-offset-4">
    {label}
  </Link>
);

function Onboarding({ repo, read, job }: { repo: RepoFullName; read: RepoRecipe | null; job: OnboardingJobView | null }) {
  const state = onboardingStateOf(read && { hash: read.recipe?.hash ?? null, error: read.error, readAt: read.readAt }, job);
  const at = read ? (
    <>
      Read <LocalTime iso={read.readAt.toISOString()} /> at main <span className="font-mono">{read.mainSha.slice(0, 7)}</span>.
    </>
  ) : null;
  let tone = "text-muted-foreground";
  let line: ReactNode;
  switch (state.kind) {
    case "unread":
      line = "Recipe not read yet.";
      break;
    case "ready":
      line = (
        <>
          Ready. Recipe <span className="font-mono">{shortHash(state.hash)}</span>. {at}
        </>
      );
      break;
    case "invalid":
      // Only the error is red: the kept recipe and the read time that follow it are facts, not part of the error.
      line = (
        <>
          <span className="text-destructive-foreground">Recipe invalid: {withCode(sentence(state.error))}</span>{" "}
          {state.kept ? (
            <>
              Last good recipe kept (<span className="font-mono">{shortHash(state.kept)}</span>).{" "}
            </>
          ) : null}
          {at}
        </>
      );
      break;
    case "needs_recipe":
      line = (
        <>
          Needs a recipe: main has no {RECIPE_PATH}. {at}
        </>
      );
      break;
    case "writing":
      line = <>The factory is writing the recipe. {jobLink(state.job)}.</>;
      break;
    case "needs_answer":
      line = <>The onboarding job needs your answer. {jobLink(state.job)}.</>;
      break;
    case "pr_open":
      line = (
        <>
          Recipe{" "}
          <a href={state.pr.url} className="underline underline-offset-4">
            PR #{state.pr.number}
          </a>{" "}
          open for your review. {jobLink(state.job)}.
        </>
      );
      break;
    case "landing":
      line = <>Recipe PR merged; reading main. {jobLink(state.job)}.</>;
      break;
    case "failed":
      tone = "text-destructive-foreground";
      line = (
        <>
          {state.pruned ? (
            <>
              Onboarding failed and its job was pruned. Commit <span className="font-mono">{RECIPE_PATH}</span> by hand.
            </>
          ) : (
            <>
              Onboarding failed. {jobLink(state.job)} to retry it, or commit <span className="font-mono">{RECIPE_PATH}</span> by hand.
            </>
          )}
        </>
      );
      break;
    default:
      state satisfies never;
  }
  return (
    <section aria-label={`Onboarding of ${repo}`} data-onboarding={state.kind}>
      <p className={`text-xs ${tone}`}>{line}</p>
    </section>
  );
}

const ON_BASE = "Jobs start from the base snapshot.";

/**
 * The repo's newest warm snapshot build and, when that is not the one jobs use, the ready one they do. A ready snapshot
 * built on an older base is shown as stale, since jobs never start from it. Jobs run setup either way, so a warm snapshot
 * only makes setup faster.
 */
function WarmState({ repo, hasRecipe, invalid, overview }: { repo: RepoFullName; hasRecipe: boolean; invalid: boolean; overview: WarmSnapshotOverview | null }) {
  const newest = overview?.newest ?? null;
  const ready = overview?.ready ?? null;
  const stale = overview?.stale ?? null;
  const readyLine = ready ? (
    <>
      Ready: key <span className="font-mono">{shortHash(ready.warmKey)}</span>, built <LocalTime iso={ready.finishedAt.toISOString()} /> at main <span className="font-mono">{ready.mainSha.slice(0, 7)}</span>.
    </>
  ) : null;
  const staleLine = stale ? (
    <>
      Key <span className="font-mono">{shortHash(stale.warmKey)}</span> was built on an older base, so jobs start from the base snapshot until a rebuild finishes.
    </>
  ) : null;
  const inUse = readyLine ?? staleLine ?? ON_BASE;
  const state = overview?.state ?? "none";
  let line: ReactNode = hasRecipe ? `No warm snapshot yet. ${ON_BASE}` : invalid ? `The recipe is invalid, so no warm snapshot. ${ON_BASE}` : `No recipe, so no warm snapshot. ${ON_BASE}`;
  if (newest?.status === "building") {
    line = (
      <>
        Building since <LocalTime iso={newest.startedAt.toISOString()} /> at main <span className="font-mono">{newest.mainSha.slice(0, 7)}</span>. {inUse}
      </>
    );
  } else if (newest?.status === "failed") {
    line = (
      <>
        Last build failed <LocalTime iso={newest.finishedAt.toISOString()} />. {inUse}
      </>
    );
  } else if (state === "ready") {
    line = readyLine;
  } else if (state === "stale") {
    line = staleLine;
  }
  return (
    <section aria-label={`Warm snapshot of ${repo}`} data-warm-snapshot={state} className="flex flex-col gap-1.5">
      <div className="flex min-h-6 items-center justify-between gap-2">
        <h3 className="font-medium text-sm">Warm snapshot</h3>
        {hasRecipe ? (
          <form action={rebuildWarmSnapshot}>
            <input type="hidden" name="repo" value={repo} />
            <input type="hidden" name="requestId" value={randomUUID()} />
            <Button type="submit" variant="ghost" size="xs" aria-label={`Rebuild warm snapshot of ${repo}`}>
              Rebuild
            </Button>
          </form>
        ) : null}
      </div>
      <p className={`text-xs ${state === "failed" ? "text-destructive-foreground" : "text-muted-foreground"}`}>{line}</p>
      {newest?.status === "failed" ? <pre className="max-h-32 overflow-auto rounded-md bg-muted px-2 py-1.5 font-mono text-xs whitespace-pre-wrap break-words">{newest.error}</pre> : null}
    </section>
  );
}

function Available({ repos, reach }: { repos: RepoRow[]; reach: Reach }) {
  if (reach.kind === "no_app") {
    return (
      <SettingsSection title="Available to add">
        <div className="flex items-center gap-3 rounded-xl border bg-card px-4 py-3 text-sm">
          <PlugIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
          <p className="min-w-0 flex-1 text-pretty text-muted-foreground">No GitHub App yet. The factory adds repositories its App is installed on.</p>
          <Button size="sm" variant="outline" className="press shrink-0" render={<Link href="/setup/github-app" />}>
            Create GitHub App
          </Button>
        </div>
      </SettingsSection>
    );
  }
  if (reach.kind === "unreachable") {
    return (
      <SettingsSection title="Available to add">
        <Alert variant="error">
          <AlertTitle>GitHub did not answer</AlertTitle>
          <AlertDescription>
            <p>The repositories the App can reach could not be listed, so none can be added right now.</p>
            <p className="text-muted-foreground text-xs">Details: {reach.error}</p>
          </AlertDescription>
          <AlertAction>
            <RefreshButton />
          </AlertAction>
        </Alert>
      </SettingsSection>
    );
  }
  const addable = reach.repos.filter((candidate) => !repos.some((repo) => sameRepo(repo.fullName, candidate.fullName)));
  return (
    <SettingsSection
      title="Available to add"
      description={
        <>
          Repositories the GitHub App is installed on. To reach another, <Link href="/setup/github-app" className="underline underline-offset-4">install the App on it</Link>.
        </>
      }
    >
      {addable.length === 0 ? (
        <p className="rounded-xl border bg-card px-4 py-6 text-center text-muted-foreground text-sm">
          {reach.repos.length === 0 ? "The GitHub App is not installed on any repository yet." : "Every repository the GitHub App can reach is registered."}
        </p>
      ) : (
        <ul aria-label="Repositories available to add" className="divide-y overflow-hidden rounded-xl border bg-card">
          {addable.map((repo) => (
            <AddRow key={repo.fullName} repo={repo} />
          ))}
        </ul>
      )}
    </SettingsSection>
  );
}

function AddRow({ repo }: { repo: ReachableRepo }) {
  return (
    <li aria-label={repo.fullName} className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
      <div className="flex min-w-0 items-center gap-2">
        <span className="truncate font-mono text-[13px]">{repo.fullName}</span>
        {repo.private ? <Badge variant="secondary">Private</Badge> : null}
      </div>
      <form action={addRepository}>
        <input type="hidden" name="repo" value={repo.fullName} />
        <input type="hidden" name="requestId" value={randomUUID()} />
        <Button type="submit" variant="outline" size="sm" aria-label={`Add ${repo.fullName}`}>
          Add
        </Button>
      </form>
    </li>
  );
}
