import { $ } from "bun";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { composerPreset, type Dashboard, openDashboard, repoPill, reposPath } from "../scripts/drive";
import { serveFakeGitHub } from "../scripts/fake-github";
import { freshSeat } from "../scripts/fresh-state";

const REPO_ROOT = join(import.meta.dir, "../../../..");
const RUN_DIR = realpathSync(process.env.VERIFY_RUN_DIR ?? join(REPO_ROOT, ".verify/current"));
const db = join(import.meta.dir, "../scripts/db.sh");
const signInScript = join(import.meta.dir, "../scripts/sign-in.ts");
const HUBOT_STATE = join(RUN_DIR, "hubot.json");
const repo = `acme/policy-${randomUUID().slice(0, 6)}`;
const POLICY_FORM = `form[aria-label="Policy of ${repo}"]`;

const rows = async (query: string) => (await $`${db} rows ${query}`.text()).trim();
const policyRow = () => rows(`select autonomy || '|' || coalesce(max_running::text, '-') || '|' || coalesce(default_harness, '-') || '|' || coalesce(default_model, '-') || '|' || require_bugbot::text from repos where full_name = '${repo}'`);
const policyFacts = async () => Number(await rows(`select count(*) from events where stream = 'repo:${repo}' and type = 'repo.policy_changed'`));

async function signIn(who: string, out: string, invite: string): Promise<{ ok: boolean; output: string }> {
  const env = join(RUN_DIR, "env");
  const result = await $`env -i HOME=${process.env.HOME ?? ""} PATH=${process.env.PATH ?? ""} sh -c ${'set -a; . "$0"; set +a; exec bun --no-env-file "$@"'} ${env} ${signInScript} ${out} ${who} ${invite}`.nothrow().quiet();
  return { ok: result.exitCode === 0, output: `${result.stdout.toString()}${result.stderr.toString()}`.trim() };
}

type ActionPost = { action: string; contentType: string; body: string };

/** Starts from a fresh /repos, so no earlier save's message is read as this one's. Returns the status and the action post the page sent. */
async function save(owner: Dashboard, values: { autonomy?: string; maxRunning?: string; harness?: string; model?: string; bugbot?: boolean; branch?: string }): Promise<{ outcome: string; post: ActionPost | null }> {
  const { page } = owner;
  await page.goto(reposPath(repo));
  const form = page.locator(POLICY_FORM);
  if (values.autonomy !== undefined) await form.getByRole("combobox", { name: "Autonomy" }).selectOption(values.autonomy);
  if (values.maxRunning !== undefined) await form.getByRole("spinbutton", { name: "Max running jobs" }).fill(values.maxRunning);
  if (values.harness !== undefined) await form.getByRole("combobox", { name: "Default harness" }).selectOption(values.harness);
  if (values.model !== undefined) await form.getByRole("combobox", { name: "Default model" }).selectOption(values.model);
  if (values.branch !== undefined) await form.getByRole("textbox", { name: "Default branch" }).fill(values.branch);
  if (values.bugbot !== undefined) await form.getByRole("checkbox", { name: "Require Bugbot review" }).setChecked(values.bugbot);
  let post: ActionPost | null = null;
  const listen = (request: { method(): string; headers(): Record<string, string>; postData(): string | null }) => {
    const action = request.headers()["next-action"];
    if (request.method() === "POST" && action) post = { action, contentType: request.headers()["content-type"] ?? "", body: request.postData() ?? "" };
  };
  page.on("request", listen);
  await form.getByRole("button", { name: `Save policy of ${repo}` }).click();
  // The status reads Unsaved changes before the click and Saving… during it; the outcome is what follows.
  const outcome = form.locator("[role=status]:not(svg), [role=alert]").filter({ hasNotText: /^(Saving…|Unsaved changes)$/ }).first();
  await outcome.waitFor();
  page.off("request", listen);
  const text = await outcome.innerText();
  const focused = await page.evaluate("document.activeElement?.getAttribute('aria-label')");
  if (text === "Saved." && focused !== `Save policy of ${repo}`) throw new Error(`a policy save dropped focus from its Save button to ${String(focused)}`);
  return { outcome: text, post };
}

/** The policy revision a page loaded now would send: the stream version of the newest policy change. */
const policyRevision = async () => rows(`select coalesce(max(stream_version), 0) from events where stream = 'repo:${repo}' and type = 'repo.policy_changed'`);

/** Sends the page's own action post again from `who`'s browser context, with a new request id, the current revision and another autonomy. */
const replay = async (who: Dashboard, post: ActionPost, autonomy: string) => {
  const revision = await policyRevision();
  return who.page.request.post(new URL("/repos", who.base).toString(), {
    headers: { "next-action": post.action, "content-type": post.contentType, accept: "text/x-component" },
    data: post.body
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/, randomUUID())
      .replace(/"trial"|\btrial\b/, autonomy)
      .replace(/(revision"\r\n\r\n)\d+/, `$1${revision}`),
  });
};

const served = await serveFakeGitHub({ [repo]: { installation: 7 } });
await freshSeat("hubot");
const owner = await openDashboard("repo-policy");
const failures: string[] = [];
const expect = (ok: boolean, what: string, fact: Record<string, unknown> = {}) => {
  owner.note({ check: what, ok, ...fact });
  if (!ok) failures.push(what);
};
let member: Dashboard | undefined;
try {
  const { page } = owner;
  await page.goto(reposPath(repo));
  await page.getByRole("button", { name: `Add ${repo}` }).click();
  await page.getByRole("status").getByText(`${repo} added.`).waitFor();
  expect((await policyRow()) === "auto|-|-|-|false", "a new repo starts at auto with no cap, the workspace's harness and no Bugbot requirement", { row: await policyRow() });
  await owner.capture("01-policy-defaults", POLICY_FORM);

  const codex = page.locator(POLICY_FORM).getByRole("combobox", { name: "Default harness" }).locator('option[value="codex"]');
  expect((await codex.isDisabled()) && (await codex.innerText()).includes("(not connected)"), "a harness with no credential is marked not connected and cannot be picked as the repo's default", { label: await codex.innerText() });

  const saved = await save(owner, { autonomy: "trial", maxRunning: "1", harness: "claude", model: "claude-sonnet-5-5" });
  expect(saved.outcome === "Saved.", "saving autonomy, cap and default harness says Saved.", { outcome: saved.outcome });
  await owner.capture("02-policy-saved", POLICY_FORM);
  expect((await policyRow()) === "trial|1|claude|claude-sonnet-5-5|false", "the row holds the new policy", { row: await policyRow() });
  expect((await policyFacts()) === 1, "the save appended one repo.policy_changed");
  const fact = await rows(`select payload->'changes' from events where stream = 'repo:${repo}' and type = 'repo.policy_changed' order by seq desc limit 1`);
  expect(
    Bun.deepEquals(JSON.parse(fact), { autonomy: { from: "auto", to: "trial" }, max_running: { from: null, to: 1 }, default_harness: { from: null, to: "claude" }, default_model: { from: null, to: "claude-sonnet-5-5" } }),
    "repo.policy_changed names the changed fields as from and to",
    { fact },
  );
  const form = page.locator(POLICY_FORM);
  const shown = [await form.getByRole("combobox", { name: "Autonomy" }).inputValue(), await form.getByRole("combobox", { name: "Default model" }).inputValue()];
  expect(Bun.deepEquals(shown, ["trial", "claude-sonnet-5-5"]), "after the save the form shows the saved policy", { shown });

  const unchanged = await save(owner, {});
  expect(unchanged.outcome === "Nothing changed.", "a save with nothing changed says so", { outcome: unchanged.outcome });
  expect((await policyFacts()) === 1, "a save with nothing changed appends nothing");

  const bugbot = await save(owner, { bugbot: true });
  expect(bugbot.outcome === "Saved.", "turning on Require Bugbot review says Saved.", { outcome: bugbot.outcome });
  await owner.capture("02b-bugbot-saved", POLICY_FORM);
  expect((await policyRow()) === "trial|1|claude|claude-sonnet-5-5|true", "the row requires Bugbot", { row: await policyRow() });
  const bugbotFact = await rows(`select payload->'changes' from events where stream = 'repo:${repo}' and type = 'repo.policy_changed' order by seq desc limit 1`);
  expect(Bun.deepEquals(JSON.parse(bugbotFact), { require_bugbot: { from: false, to: true } }), "repo.policy_changed names only require_bugbot", { fact: bugbotFact });
  expect(await form.getByRole("checkbox", { name: "Require Bugbot review" }).isChecked(), "after the save the toggle shows the saved requirement");
  await form.getByRole("button", { name: "Learn more" }).click();
  const bugbotHelp = await form.getByText(/If Bugbot never reviews a PR/).innerText();
  expect(bugbotHelp.includes("hands it to you 10 minutes after its latest commit"), "the toggle's help says a PR Bugbot never reviews is handed over after 10 minutes", { bugbotHelp });

  const branchRow = () => rows(`select r.default_branch || '|' || coalesce(p.branch, '-') || '|' || coalesce(p.main_sha, '-') from repos r left join repo_recipes p on p.repo = r.full_name where r.full_name = '${repo}'`);
  const branchField = form.getByRole("textbox", { name: "Default branch" });
  expect((await branchField.inputValue()) === "main", "the form shows main as the default branch");
  const missing = await save(owner, { branch: "develop" });
  const refusal = await form.getByText(/has no branch/).innerText();
  expect(missing.outcome === "Not saved." && refusal.includes(`${repo} has no branch develop`), "a branch GitHub does not have is refused under its field", { outcome: missing.outcome, refusal });
  expect((await branchRow()).startsWith("main|"), "the refused branch wrote nothing", { row: await branchRow() });
  await owner.capture("02e-branch-missing", POLICY_FORM);
  const recipe = { ".factory/setup.json": JSON.stringify({ setup: ["true"], checks: {} }) };
  // The action post replayed below was sent while the default was still main, so main has to exist by then.
  served.github.pushAsHuman(repo, "main", recipe);
  const develop = served.github.pushAsHuman(repo, "develop", { ...recipe, "DEVELOP.md": "develop\n" });
  const moved = await save(owner, { branch: "develop" });
  expect(moved.outcome === "Saved.", "a branch GitHub has is saved as the repo's default", { outcome: moved.outcome });
  await owner.capture("02f-branch-saved", POLICY_FORM);
  const readBy = Date.now() + 30_000;
  while ((await branchRow()) !== `develop|develop|${develop}` && Date.now() < readBy) await Bun.sleep(500);
  expect((await branchRow()) === `develop|develop|${develop}`, "the save started a recipe read that recorded develop's commit", { row: await branchRow() });
  await page.goto(reposPath(repo));
  await page.locator(`[data-repo-card="${repo}"]`).getByText(`on develop at ${develop.slice(0, 7)}`).waitFor();
  await owner.capture("02g-recipe-on-develop", `[data-repo-card="${repo}"]`);

  const tabB = await page.context().newPage();
  await tabB.goto(new URL(reposPath(repo), owner.base).toString());
  const inA = await save(owner, { autonomy: "auto" });
  expect(inA.outcome === "Saved.", "tab A saves a new autonomy", { outcome: inA.outcome });
  const formB = tabB.locator(POLICY_FORM);
  await formB.getByRole("spinbutton", { name: "Max running jobs" }).fill("9");
  await formB.getByRole("button", { name: `Save policy of ${repo}` }).click();
  const staleAlert = formB.getByRole("alert");
  await staleAlert.waitFor();
  const staleText = await staleAlert.innerText();
  expect(staleText.includes("changed in another tab"), "tab B, which still shows the old autonomy, is refused as stale", { staleText });
  await tabB.screenshot({ path: join(owner.evidence, "02c-policy-stale.png") });
  expect((await policyRow()).startsWith("auto|1|"), "the stale save wrote nothing, so tab A's autonomy stands", { row: await policyRow() });
  await formB.getByRole("button", { name: "Reload" }).click();
  await staleAlert.waitFor({ state: "detached" });
  const reloaded = [await formB.getByRole("combobox", { name: "Autonomy" }).inputValue(), await formB.getByRole("spinbutton", { name: "Max running jobs" }).inputValue()];
  expect(Bun.deepEquals(reloaded, ["auto", "9"]), "Reload shows tab A's autonomy and keeps tab B's typed cap over it", { reloaded });
  await formB.getByRole("button", { name: `Save policy of ${repo}` }).click();
  await formB.getByRole("status").filter({ hasText: /^Saved\.$/ }).waitFor();
  expect((await policyRow()).startsWith("auto|9|"), "the save after Reload writes the kept cap on top of tab A's autonomy", { row: await policyRow() });
  await tabB.screenshot({ path: join(owner.evidence, "02d-policy-reloaded-saved.png") });
  await tabB.close();

  const presetFor = async () => {
    await page.goto("/");
    await repoPill(page, repo).click();
    return composerPreset(page);
  };
  const preset = await presetFor();
  expect(Bun.deepEquals(preset, ["claude", "claude-sonnet-5-5"]), "the New job form switches to the repo's default harness and model", { preset });
  await owner.capture("03-new-job-repo-preset", "main");

  await page.goto("/activity");
  const activity = (await page.getByRole("list", { name: "Activity" }).innerText()).split("\n");
  expect(activity.some((line) => line.startsWith(`octocat changed the policy of ${repo}`)), "activity shows octocat changed the policy of the repo");
  expect(
    activity.some((line) => line.includes("Autonomy: Auto → Trial; Max running jobs: No repo cap → 1; Default harness: Workspace default → Claude Code; Default model: Harness default → Sonnet 5.5")),
    "the activity row says what changed",
  );
  expect(activity.some((line) => line.includes("Require Bugbot review: Off → On")), "the activity row says the Bugbot requirement turned on");
  expect(activity.some((line) => line.includes("Default branch: main → develop")), "the activity row says the default branch moved");
  await owner.capture("04-activity", "main");

  if (!saved.post) throw new Error("the save sent no server action post to replay");
  const ownerReplay = await replay(owner, saved.post, "off");
  expect((await policyRow()).startsWith("off|"), "the replayed action post works for the owner", { status: ownerReplay.status(), row: await policyRow() });
  const factsBeforeMember = await policyFacts();

  await page.goto("/settings/members");
  await page.getByRole("textbox", { name: "GitHub login" }).fill("hubot");
  await page.getByRole("button", { name: "Invite", exact: true }).click();
  const link = await page.getByTestId("invite-link").inputValue();
  const joined = await signIn("hubot", HUBOT_STATE, new URL(link).pathname.split("/").at(-1) ?? "");
  expect(joined.ok, "hubot joins as a member through an invite", { output: joined.output });

  member = await openDashboard("repo-policy-hubot", { as: "hubot" });
  const response = await member.page.goto(reposPath(repo));
  expect(response?.status() === 404, "/repos answers 404 to a member", { status: response?.status() });
  await member.capture("05-member-repos-404");
  const refused = await replay(member, saved.post, "auto");
  member.note({ replay: "member", status: refused.status() });
  expect((await policyRow()).startsWith("off|"), "the action refuses the member and leaves the row as it was", { status: refused.status(), row: await policyRow() });
  expect((await policyFacts()) === factsBeforeMember, "the member's post appends nothing");

  const reset = await save(owner, { autonomy: "auto", maxRunning: "", harness: "", bugbot: false });
  expect(reset.outcome === "Saved." && (await policyRow()) === "auto|-|-|-|false", "the check puts the defaults back", { row: await policyRow() });
  await page.getByRole("button", { name: `Disable ${repo}` }).click();
  await page.getByRole("status").getByText(`${repo} disabled.`).waitFor();

  await page.goto("/settings/members");
  const seat = page.getByRole("region", { name: "People with access" }).locator('li[data-login="hubot"]');
  await seat.getByRole("button", { name: "Actions for hubot" }).click();
  await page.getByRole("menuitem", { name: "Remove" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Remove" }).click();
  await page.getByRole("region", { name: "People with access" }).locator('li[data-login="hubot"][data-state="removed"]').waitFor();

  const rebuild = await $`${db} rebuild-check`.nothrow().quiet();
  await Bun.write(join(owner.evidence, "rebuild-check.txt"), `${rebuild.stdout}${rebuild.stderr}`);
  expect(rebuild.exitCode === 0, "db.sh rebuild-check is clean");
  await Bun.write(join(owner.evidence, "db-repo.txt"), await $`${db} sql ${`select * from repos where full_name = '${repo}'`}`.text());
  await Bun.write(join(owner.evidence, "db-repo-events.txt"), await $`${db} sql ${`select seq, stream, stream_version, type, idempotency_key, payload from events where stream = 'repo:${repo}' order by seq`}`.text());

  if (failures.length) throw new Error(`failed:\n${failures.join("\n")}`);
  console.log(JSON.stringify({ ok: true, evidence: [owner.evidence, member.evidence] }));
} finally {
  await member?.close();
  await owner.close();
  await served.stop();
  await freshSeat("hubot");
}
