import { parseRecipe, RECIPE_PATH } from "@factory/core";
import { recipeHashOf } from "@factory/db";
import { webhookRequest } from "@factory/testing";
import { $ } from "bun";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { Locator, Page } from "playwright";
import { openDashboard, reposPath } from "../scripts/drive";
import { serveFakeGitHub } from "../scripts/fake-github";

const db = join(import.meta.dir, "../scripts/db.sh");
const repo = `acme/recipe-${randomUUID().slice(0, 6)}`;
const recipeText = JSON.stringify({ runtimes: { bun: "1.4.4" }, setup: ["bun install --frozen-lockfile"], checks: { test: "bun test" }, hosts: ["npm.pkg.github.com"] });
const parsed = parseRecipe(recipeText);
if (!parsed.ok) throw new Error(`the check's recipe must parse: ${parsed.error}`);
const hash = recipeHashOf(parsed.recipe);
const short = hash.slice(0, 12);
const fixedText = JSON.stringify({ setup: ["bun install"], checks: { test: "bun test", lint: "bun run lint" } });
const fixedParsed = parseRecipe(fixedText);
if (!fixedParsed.ok) throw new Error(`the check's fixed recipe must parse: ${fixedParsed.error}`);
const fixedHash = recipeHashOf(fixedParsed.recipe);
const fixedShort = fixedHash.slice(0, 12);

const rows = async (query: string) => (await $`${db} rows ${query}`.text()).trim();
const pointer = () => rows(`select coalesce(recipe_hash, '-') || '|' || main_sha || '|' || coalesce(error, '-') from repo_recipes where repo = '${repo}'`);
const check = (ok: boolean, message: string) => {
  if (!ok) throw new Error(message);
};

/** syncRepo runs on the local workflow server after the action redirects, so the page shows its result on a later load. */
async function reloadUntil(page: Page, row: Locator, text: string, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    await page.goto(reposPath(repo));
    if (await row.getByText(text).isVisible()) return;
    if (Date.now() > deadline) throw new Error(`${repo} never showed ${JSON.stringify(text)}; the row reads ${JSON.stringify(await row.textContent())}`);
    await Bun.sleep(1_000);
  }
}

const served = await serveFakeGitHub({ [repo]: { installation: 7, files: { "README.md": "recipe check\n", [RECIPE_PATH]: recipeText } } });
const dashboard = await openDashboard("recipe");
const { page, note, capture } = dashboard;
try {
  const first = served.github.refs.get(`${repo}#main`) ?? "";
  await page.goto(reposPath(repo));
  await page.getByRole("button", { name: `Add ${repo}` }).click();
  await page.getByRole("status").getByText(`${repo} added.`).waitFor();
  const row = page.getByRole("list", { name: "Registered repositories" }).getByRole("listitem", { name: repo });
  await capture("01-added", "main");
  await reloadUntil(page, row, `Recipe ${short}.`);
  check((await pointer()) === `${hash}|${first}|-`, `repo_recipes after Add reads ${await pointer()}`);
  check((await rows(`select count(*) from recipes where hash = '${hash}'`)) === "1", "the recipe is not stored under its hash");
  await capture("02-recipe-ok", "main");
  note({ step: "added and read", pointer: await pointer() });

  const broken = served.github.pushAsHuman(repo, "main", { [RECIPE_PATH]: "{ not json" });
  await page.getByRole("button", { name: `Refresh recipe of ${repo}` }).click();
  await page.getByRole("status").getByText("Reading the recipe on the default branch.").waitFor();
  await capture("03-refresh-started", "main");
  await reloadUntil(page, row, `Recipe invalid: ${RECIPE_PATH} is not valid JSON.`);
  await row.getByText(`Last good recipe kept (${short}).`).waitFor();
  check((await pointer()) === `${hash}|${broken}|${RECIPE_PATH} is not valid JSON.`, `repo_recipes after the broken edit reads ${await pointer()}`);
  await capture("04-recipe-invalid", "main");
  note({ step: "invalid edit keeps the last good recipe", pointer: await pointer() });

  const fixed = served.github.pushAsHuman(repo, "main", { [RECIPE_PATH]: fixedText });
  const push = JSON.stringify({
    ref: "refs/heads/main",
    after: fixed,
    repository: { full_name: repo, default_branch: "main" },
    commits: [{ added: [], modified: ["README.md"], removed: [] }],
  });
  const answer = await fetch(webhookRequest(served.webhookSecret, "push", push, { delivery: randomUUID(), url: `${dashboard.base}/api/github/webhook` }));
  check(answer.status === 202, `the push webhook answered ${answer.status}`);
  await reloadUntil(page, row, `Recipe ${fixedShort}.`);
  check((await pointer()) === `${fixedHash}|${fixed}|-`, `repo_recipes after the push reads ${await pointer()}`);
  await capture("05-push-read", "main");
  note({ step: "a push to main reads the recipe again, though its file list leaves the recipe out", pointer: await pointer() });

  await Bun.write(
    join(dashboard.evidence, "db-recipes.txt"),
    (await $`${db} sql ${`select repo, recipe_hash, main_sha, error, read_at from repo_recipes where repo = '${repo}'`}`.text()) +
      (await $`${db} sql ${`select hash, recipe from recipes where hash in ('${hash}', '${fixedHash}')`}`.text()),
  );
  await page.getByRole("button", { name: `Disable ${repo}` }).click();
  await row.getByText("Disabled", { exact: true }).waitFor();
  note({ step: "disabled the repo so the New job form keeps one default for later checks" });
  console.log(JSON.stringify({ ok: true, evidence: dashboard.evidence }));
} finally {
  await dashboard.close();
  await served.stop();
}
