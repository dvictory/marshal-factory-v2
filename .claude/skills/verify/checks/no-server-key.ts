import { jobPath, onboardingJobId, RepoFullName } from "@factory/core";
import { $ } from "bun";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { openDashboard, reposPath } from "../scripts/drive";
import { serveFakeGitHub } from "../scripts/fake-github";

const db = join(import.meta.dir, "../scripts/db.sh");
const repo = RepoFullName.parse(`acme/nokey-${randomUUID().slice(0, 6)}`);
const job = onboardingJobId(repo, 1);
const TOKEN = `sk-ant-oat01-${"a".repeat(40)}`;

const rows = async (query: string) => (await $`${db} rows ${query}`.text()).trim();
const jobRow = () => rows(`select stage || '|' || attempt || '|' || harness from jobs where id = '${job}'`);
const outcomes = () => rows(`select coalesce(string_agg(payload->>'outcome', ',' order by created_at), '') from events where job = '${job}' and type = 'turn.ended'`);
const check = (ok: boolean, message: string) => {
  if (!ok) throw new Error(message);
};
async function until(what: string, ready: () => Promise<boolean>) {
  const deadline = Date.now() + 90_000;
  while (!(await ready())) {
    if (Date.now() > deadline) throw new Error(`never happened: ${what}; the job reads ${await jobRow()}, its turns ${await outcomes()}`);
    await Bun.sleep(500);
  }
}

const served = await serveFakeGitHub({ [repo]: { installation: 7, files: { "README.md": "no recipe here\n" } } });
const dashboard = await openDashboard("no-server-key");
const { page, note, capture } = dashboard;
const claude = page.locator('[data-harness="claude"]');
try {
  await page.goto("/settings/harnesses");
  check((await claude.locator("[data-server-key]").count()) === 0, "this check needs a factory started with VERIFY_SERVER_KEY= (empty)");
  await claude.getByText("Not connected").waitFor();
  await capture("01-not-connected", "main");
  note({ step: "Claude reads Not connected" });

  await page.goto(reposPath(repo));
  await page.getByRole("button", { name: `Add ${repo}` }).click();
  await page.getByRole("status").getByText(`${repo} added.`).waitFor();
  await until("the onboarding job fails", async () => (await jobRow()) === "failed|1|claude");
  check((await outcomes()) === "failed_not_connected", `the turn ended ${await outcomes()}`);
  check((await rows(`select count(*) from events where job = '${job}' and type = 'sandbox.attached'`)) === "0", "a sandbox was made for a job that cannot run");
  await page.goto(jobPath(job));
  const retry = page.getByRole("region", { name: "Retry job" });
  await retry.getByText("the harness is not connected; connect it under Settings, Harnesses").waitFor();
  await capture("02-refused", "main");
  note({ step: "a Claude job with no credential failed before a sandbox was made", job: await jobRow() });

  await page.goto("/settings/harnesses");
  await claude.locator("#claude-setup-token").fill(TOKEN);
  await claude.locator('form[data-credential-form="setup_token"]').getByRole("button", { name: "Save" }).click();
  await page.getByRole("status").getByText("Claude Code subscription token saved.").waitFor();
  await page.goto(jobPath(job));
  await retry.getByRole("button", { name: "Retry job" }).click();
  await until("attempt 2 runs on the token", async () => (await rows(`select count(*) from events where job = '${job}' and type = 'turn.started' and payload->>'credential' = 'subscription'`)) === "1");
  check((await jobRow()).endsWith("|2|claude"), `the retry reads ${await jobRow()}`);
  await capture("03-retried", "main");
  note({ step: "once Claude is connected, Retry runs the job on it", job: await jobRow() });
  console.log(JSON.stringify({ ok: true, evidence: dashboard.evidence }));
} finally {
  await page.goto("/settings/harnesses");
  const disconnect = claude.getByRole("button", { name: /Disconnect/ });
  if ((await disconnect.count()) > 0) {
    await disconnect.click();
    await page.getByRole("alertdialog").getByRole("button", { name: /Disconnect/ }).click();
  }
  await dashboard.close();
  await served.stop();
}
