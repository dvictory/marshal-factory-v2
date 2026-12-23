import { can, repoHarness, resolveHarness, setupRemaining, workspaceHarness } from "@factory/core";
import { listConnections, listRepos, loadSettings } from "@factory/db";
import { GitBranchIcon } from "lucide-react";
import Link from "next/link";
import { randomUUID } from "node:crypto";
import { Greeting } from "@/components/home/greeting";
import { homeSetupStep } from "@/components/home/home-model";
import { NeedsYouLink } from "@/components/home/needs-you-link";
import { SetupNudgeLink } from "@/components/home/setup-nudge";
import { Page } from "@/components/shell/page";
import { EmptyPane } from "@/components/empty-pane";
import { requirePrincipal } from "../../principal";
import { db } from "../../services";
import { setupSteps } from "../../setup-steps";
import { NewJobForm } from "./new-job-form";
import { pageTitle } from "@/lib/page-title";

export const metadata = pageTitle("Home");

export const dynamic = "force-dynamic";

export default async function Home() {
  const me = await requirePrincipal();
  const mayChangeSettings = can(me.role, "change_settings");
  const [connections, repos, settings, steps] = await Promise.all([listConnections(db().db), listRepos(db().db), loadSettings(db().db), mayChangeSettings ? setupSteps() : []]);
  const next = homeSetupStep(steps);
  const required = steps.filter((step) => !step.optional).length;
  const notice = next?.href ? <SetupNudgeLink step={{ ...next, href: next.href }} done={required - setupRemaining(steps)} total={required} /> : null;
  const connected = Object.fromEntries(connections.map((row) => [row.provider, row.method]));
  const enabled = repos.filter((repo) => repo.enabled).map((repo) => ({ fullName: repo.fullName, preset: resolveHarness([{ from: "repo", value: repoHarness(repo.policy) }, { from: "workspace", value: workspaceHarness(settings) }]) }));
  return (
    <Page title="Home" width="2xl" center actions={<NeedsYouLink />}>
      <section aria-label="New job" className="flex flex-col">
        {enabled.length > 0 ? (
          <>
            <NewJobForm submissionId={randomUUID()} login={me.login} repos={enabled} connected={connected} preset={workspaceHarness(settings)} configure={mayChangeSettings} notice={notice} />
            <p className="mt-8 self-center text-center text-[11px] text-muted-foreground">Agents run in Incus sandboxes on this factory&apos;s own host.</p>
          </>
        ) : (
          <>
            <Greeting login={me.login} />
            {notice}
            <EmptyPane icon={GitBranchIcon} title="No repository to work on" body={mayChangeSettings ? <>Add one on the <Link href="/repos" className="text-foreground underline underline-offset-4">Repositories</Link> page.</> : "Ask the owner to add one."} />
          </>
        )}
      </section>
    </Page>
  );
}
