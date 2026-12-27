import { jobPath, onboardingJobId, RepoFullName } from "@factory/core";
import { $ } from "bun";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { Locator, Page } from "playwright";
import { openDashboard, reposPath } from "../scripts/drive";
import { serveFakeGitHub } from "../scripts/fake-github";

const db = join(import.meta.dir, "../scripts/db.sh");
const repo = RepoFullName.parse(`acme/onboard-${randomUUID().slice(0, 6)}`);
const job = onboardingJobId(repo, 1);

const rows = async (query: string) => (await $`${db} rows ${query}`.text()).trim();
const onboardingJobs = () => rows(`select id || '|' || stage || '|' || attempt from jobs where repo = '${repo}' order by id`);
const check = (ok: boolean, message: string) => {
  if (!ok) throw new Error(message);
};

async function reloadUntil(page: Page, state: Locator, kind: string, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    await page.goto(reposPath(repo));
    if ((await state.getAttribute("data-onboarding")) === kind) return;
    if (Date.now() > deadline) throw new Error(`${repo} never reached ${kind}; the line reads ${JSON.stringify(await state.textContent())}`);
    await Bun.sleep(1_000);
  }
}

const served = await serveFakeGitHub({ [repo]: { installation: 7, files: { "README.md": "no recipe here\n" } } });
const dashboard = await openDashboard("onboarding");
const { page, note, capture } = dashboard;
try {
  await page.goto(reposPath(repo));
  await page.getByRole("button", { name: `Add ${repo}` }).click();
  await page.getByRole("status").getByText(`${repo} added.`).waitFor();
  const state = page.getByRole("region", { name: `Onboarding of ${repo}` });
  await reloadUntil(page, state, "writing");
  await state.getByText("The factory is writing the recipe.").waitFor();
  check((await state.getByRole("link", { name: "Open the job" }).getAttribute("href")) === jobPath(job), "the writing line links the onboarding job");
  check((await onboardingJobs()).startsWith(`${job}|`), `jobs after Add read ${await onboardingJobs()}`);
  check((await rows(`select title from jobs where id = '${job}'`)) === `Add the factory recipe to ${repo}`, "the job's title is the onboarding task's first line");
  await capture("01-writing", "main");
  note({ step: "a recipe-less main filed the onboarding job", jobs: await onboardingJobs() });

  const readAt = () => rows(`select read_at from repo_recipes where repo = '${repo}'`);
  const firstRead = await readAt();
  await page.getByRole("button", { name: `Refresh recipe of ${repo}` }).click();
  await page.locator(`[data-repo-card="${repo}"] [data-card-notice]`).getByRole("status").getByText(/Reading the recipe on the default branch|Recipe read\./).waitFor();
  const deadline = Date.now() + 60_000;
  while ((await readAt()) === firstRead) {
    check(Date.now() < deadline, "Refresh recipe never recorded a second read");
    await Bun.sleep(500);
  }
  await Bun.sleep(2_000);
  check((await rows(`select count(*) from jobs where repo = '${repo}'`)) === "1", `a second read filed another job: ${await onboardingJobs()}`);
  note({ step: "Refresh recipe converged on the same job", jobs: await onboardingJobs() });

  await page.goto(jobPath(job));
  await page.getByRole("button", { name: "Stop job" }).click();
  await page.getByRole("alertdialog", { name: "Stop this job?" }).getByRole("button", { name: "Stop job" }).click();
  await reloadUntil(page, state, "failed");
  await state.getByText("Onboarding failed. Open the job to retry it, or commit .factory/setup.json by hand.").waitFor();
  check((await state.getByRole("link", { name: "Open the job" }).getAttribute("href")) === jobPath(job), "the failed line links the job, which holds the Retry");
  check((await state.getByRole("button").count()) === 0, "the failed line carries no retry form of its own");
  await capture("02-failed", "main");
  note({ step: "a stopped onboarding job reads failed", jobs: await onboardingJobs() });

  await state.getByRole("link", { name: "Open the job" }).click();
  await page.waitForURL((url) => url.pathname === jobPath(job));
  const retry = page.getByRole("region", { name: "Retry job" });
  await retry.getByRole("button", { name: "Retry job" }).click();
  await reloadUntil(page, state, "writing");
  check((await onboardingJobs()).endsWith("|2"), `the retry did not open attempt 2: ${await onboardingJobs()}`);
  await capture("03-retried", "main");
  note({ step: "Retry on the job page opened attempt 2, and /repos reads writing again", jobs: await onboardingJobs() });

  await page.getByRole("button", { name: `Disable ${repo}` }).click();
  console.log(JSON.stringify({ ok: true, evidence: dashboard.evidence }));
} finally {
  await dashboard.close();
  await served.stop();
}
