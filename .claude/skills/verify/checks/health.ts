import { createDatabase, recordHeartbeat, schema } from "@factory/db";
import { webhookUrl } from "@factory/github";
import { webhookRequest } from "@factory/testing";
import { $ } from "bun";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { type Dashboard, openDashboard } from "../scripts/drive";
import { freshSeat } from "../scripts/fresh-state";
import { serveFakeGitHub } from "../scripts/fake-github";

const REPO_ROOT = join(import.meta.dir, "../../../..");
const RUN_DIR = realpathSync(process.env.VERIFY_RUN_DIR ?? join(REPO_ROOT, ".verify/current"));
const env = Object.fromEntries([...readFileSync(join(RUN_DIR, "env"), "utf8").matchAll(/^([A-Z_]+)=(.*)$/gm)].map((m) => [m[1]!, m[2]!]));
const signInScript = join(import.meta.dir, "../scripts/sign-in.ts");
const db = join(import.meta.dir, "../scripts/db.sh");
const rows = async (query: string) => (await $`${db} rows ${query}`.text()).trim();

async function signIn(who: string, out: string, invite: string | null): Promise<{ ok: boolean; output: string }> {
  const args = invite === null ? [out, who] : [out, who, invite];
  const result = await $`env -i HOME=${process.env.HOME ?? ""} PATH=${process.env.PATH ?? ""} sh -c ${'set -a; . "$0"; set +a; exec bun --no-env-file "$@"'} ${join(RUN_DIR, "env")} ${signInScript} ${args}`.nothrow().quiet();
  return { ok: result.exitCode === 0, output: `${result.stdout.toString()}${result.stderr.toString()}`.trim() };
}

const database = createDatabase(env.DATABASE_URL ?? "", 1);
const served = await serveFakeGitHub({});
await freshSeat("hubot");
const owner = await openDashboard("health");
const failures: string[] = [];
const expect = (ok: boolean, what: string, fact: Record<string, unknown> = {}) => {
  owner.note({ check: what, ok, ...fact });
  if (!ok) failures.push(what);
};

const row = (d: Dashboard, name: string) => d.page.getByRole("listbox", { name: "Checks" }).getByRole("option", { name: new RegExp(`^${name},`) });
/** Selects the check's row, so its detail region is the one on screen. */
async function section(d: Dashboard, name: string) {
  await row(d, name).click();
  const region = d.page.getByRole("region", { name });
  await region.waitFor();
  return region;
}
const level = (d: Dashboard, name: string) => row(d, name).getAttribute("data-level");
const reasons = async (d: Dashboard, name: string) => (await (await section(d, name)).locator("[data-reasons] li").allInnerTexts()).join(" | ");

let member: Dashboard | undefined;
try {
  await database.db.delete(schema.heartbeats);
  await owner.page.goto("/");
  await owner.page.getByRole("complementary", { name: "Sidebar" }).getByRole("link", { name: "Health" }).click();
  await owner.page.waitForURL(/\/health$/);
  await owner.page.getByRole("heading", { level: 1, name: "Health" }).waitFor();
  await owner.capture("01-owner-no-readings", "main");
  expect((await level(owner, "Reconcile")) === "error", "reconcile is a problem before any tick", { reasons: await reasons(owner, "Reconcile") });
  expect((await (await section(owner, "Reconcile")).locator("[data-tick]").getAttribute("data-tick")) === "never", "the last tick reads never");
  expect((await level(owner, "Sandboxes")) === "warn", "sandboxes warn with no sweep reading");
  expect((await (await section(owner, "Sources")).locator("[data-hook]").getAttribute("data-hook")) === "missing", "the owner sees the App's webhook is missing");
  expect((await level(owner, "Sources")) === "error", "a missing webhook is a problem", { reasons: await reasons(owner, "Sources") });
  expect((await level(owner, "Provider connections")) === "ok", "the server key alone makes connections ok");
  const fixes = await owner.page.locator("[data-fix]").evaluateAll((links) => links.map((link) => link.getAttribute("data-fix")));
  const warmPending = (await owner.page.locator("[data-warm-state]:not([data-warm-state=ready])").count()) > 0;
  expect(fixes.includes("/setup/github-app") && fixes.includes("/settings/harnesses") && fixes.includes("/repos") === warmPending, "the owner sees the Sources and Harnesses fix links, and Repositories only while a warm snapshot is not ready", { fixes, warmPending });

  served.github.hookConfig = { url: webhookUrl(owner.base), content_type: "json", secret: null, insecure_ssl: "0" };
  const delivery = randomUUID();
  const answer = await fetch(webhookRequest(served.webhookSecret, "discussion", JSON.stringify({ action: "created", repository: { full_name: "acme/web", default_branch: "main" } }), { delivery, url: `${owner.base}/api/github/webhook` }));
  expect(answer.status === 202, "GitHub's delivery is accepted", { status: answer.status });
  const stored = await rows(`select (payload->>'event') || '|' || (payload->>'verdict') from events where stream = 'delivery:github:${delivery}'`);

  const now = Date.now();
  const stale = new Date(now - 5 * 60_000);
  const sweepFailure = (since: Date, lastAt: Date) => ({ kind: "DrizzleQueryError", message: "Failed query: select name from sandboxes", since: since.toISOString(), lastAt: lastAt.toISOString() });
  const failedSweep = (since: Date, lastAt: Date) => ({ name: "sweep", state: "failed" as const, failure: sweepFailure(since, lastAt) });
  await recordHeartbeat(database.db, { name: "sweep", detail: { listed: 6, group: { state: "counted", inGroup: 4, limit: 4 }, swept: { orphan: 1 } } }, stale);
  await recordHeartbeat(database.db, { name: "reconcile", detail: [{ name: "kicks", state: "ran" }, failedSweep(new Date(stale.getTime() - 10 * 60_000), stale), { name: "poll", state: "skipped" }] }, stale);
  await owner.page.reload();
  await owner.capture("02-owner-stale-and-full", "main");
  const github = (await section(owner, "Sources")).locator('[data-source="github"]');
  expect((await github.innerText()).includes("discussion.created"), "the GitHub row shows the delivery just sent", { row: await github.innerText(), stored });
  expect((await level(owner, "Sources")) === "ok", "the webhook pointed here and a recorded delivery make sources ok", { reasons: await reasons(owner, "Sources") });
  expect((await level(owner, "Sandboxes")) === "error", "a full group is a problem", { reasons: await reasons(owner, "Sandboxes") });
  const reconcileReasons = await reasons(owner, "Reconcile");
  expect(
    (await level(owner, "Reconcile")) === "error" && reconcileReasons.includes("The last tick was 5 minutes ago.") && reconcileReasons.includes("The sweep step has failed on every run for 10 minutes (DrizzleQueryError)."),
    "a stale tick warns and a step that keeps failing is a problem",
    { reasons: reconcileReasons },
  );
  const ownerStep = await (await section(owner, "Reconcile")).locator('[data-step="sweep"]').innerText();
  expect(ownerStep.includes("Failed query: select name from sandboxes"), "the owner sees the failed step's message", { row: ownerStep });

  const fresh = new Date(now);
  await recordHeartbeat(database.db, { name: "sweep", detail: { listed: 2, group: { state: "counted", inGroup: 1, limit: 4 }, swept: {} } }, fresh);
  await recordHeartbeat(database.db, { name: "reconcile", detail: [{ name: "kicks", state: "ran" }, { name: "sweep", state: "ran" }, { name: "poll", state: "skipped" }] }, fresh);
  await recordHeartbeat(database.db, { name: "sweep", detail: { listed: 9, group: { state: "counted", inGroup: 4, limit: 4 }, swept: {} } }, stale);
  await owner.page.reload();
  await owner.capture("03-owner-fresh", "main");
  expect((await level(owner, "Sandboxes")) === "ok", "one of four live is ok, and the older write did not replace it", { text: await (await section(owner, "Sandboxes")).innerText() });
  expect((await level(owner, "Reconcile")) === "ok", "a fresh tick with no failed step is ok", { reasons: await reasons(owner, "Reconcile") });

  const invite = await (async () => {
    await owner.page.goto("/settings/members");
    await owner.page.getByRole("textbox", { name: "GitHub login" }).fill("hubot");
    await owner.page.getByRole("button", { name: "Invite", exact: true }).click();
    return new URL(await owner.page.getByTestId("invite-link").inputValue()).pathname.split("/").at(-1) ?? "";
  })();
  const joined = await signIn("hubot", join(RUN_DIR, "hubot.json"), invite);
  expect(joined.ok, "hubot joins through the invite link", { output: joined.output });
  member = await openDashboard("health-hubot", { as: "hubot" });
  await member.page.goto("/");
  await member.page.getByRole("complementary", { name: "Sidebar" }).getByRole("link", { name: "Health" }).click();
  await member.page.waitForURL(/\/health$/);
  await member.page.getByRole("heading", { level: 1, name: "Health" }).waitFor();
  await member.capture("04-member", "main");
  expect((await member.page.locator("[data-fix]").count()) === 0, "a member sees no fix links");
  expect((await member.page.locator("[data-hook]").count()) === 0, "a member's page does not ask GitHub for the webhook");
  expect((await (await section(member, "Sources")).locator('[data-source="github"]').innerText()).includes("discussion.created"), "a member sees the last delivery");
  expect((await level(member, "Sandboxes")) === "ok" && (await level(member, "Reconcile")) === "ok", "a member sees the same readings");

  const later = new Date(Date.now());
  await recordHeartbeat(database.db, { name: "sweep", detail: { listed: 2, group: { state: "not_listed" }, swept: {} } }, later);
  await recordHeartbeat(database.db, { name: "reconcile", detail: [{ name: "kicks", state: "ran" }, failedSweep(later, later), { name: "poll", state: "skipped" }] }, later);
  await member.page.reload();
  await member.capture("05-member-failed-step", "main");
  const memberStep = await (await section(member, "Reconcile")).locator('[data-step="sweep"]').innerText();
  expect(memberStep.includes("DrizzleQueryError") && !memberStep.includes("Failed query"), "a member sees the failed step's kind but not its message", { row: memberStep });
  expect((await level(member, "Reconcile")) === "warn", "a step's first failure warns", { reasons: await reasons(member, "Reconcile") });
  expect((await level(member, "Sandboxes")) === "warn" && (await reasons(member, "Sandboxes")).includes("not on the sandbox host"), "a missing group warns instead of reading as ok", { reasons: await reasons(member, "Sandboxes") });

  const skippedAfter = new Date(later.getTime() + 60_000);
  const firstFailure = new Date(later.getTime() - 10 * 60_000);
  await recordHeartbeat(database.db, { name: "reconcile", detail: [{ name: "kicks", state: "ran" }, { name: "sweep", state: "skipped", failure: sweepFailure(firstFailure, later) }, { name: "poll", state: "skipped" }] }, skippedAfter);
  await member.page.reload();
  const skippedStep = await (await section(member, "Reconcile")).locator('[data-step="sweep"]').innerText();
  expect(skippedStep.includes("last run failed, DrizzleQueryError") && !skippedStep.includes("Failed query"), "a skipped minute still shows the step's last failure by kind", { row: skippedStep });
  expect(
    (await level(member, "Reconcile")) === "error" && (await reasons(member, "Reconcile")).includes("The sweep step has failed on every run for 10 minutes (DrizzleQueryError)."),
    "a step that failed on its last two runs stays a problem in the minutes it skips",
    { reasons: await reasons(member, "Reconcile") },
  );

  await owner.page.goto("/health?base=not_started");
  const opened = await owner.page.getByRole("listbox", { name: "Checks" }).getByRole("option", { selected: true }).getAttribute("aria-label");
  const notice = owner.page.getByRole("region", { name: "Snapshots" }).getByRole("status");
  expect(opened?.startsWith("Snapshots,") === true && (await notice.isVisible()) && (await notice.innerText()).includes("could not start"), "a base build notice opens the page on Snapshots, with the notice on screen", { opened });
  await owner.capture("06-owner-base-notice", "main");

  const browserLog = [owner.evidence, member.evidence].map((dir) => join(dir, "browser.log")).map((file) => (existsSync(file) ? readFileSync(file, "utf8") : "")).join("");
  expect(!/pageerror|http 5\d\d/.test(browserLog), "no page error and no 5xx in either browser log", { browserLog: browserLog.slice(0, 2_000) });
  if (failures.length > 0) throw new Error(`failed: ${failures.join("; ")}`);
  console.log(JSON.stringify({ ok: true, evidence: [owner.evidence, member.evidence] }));
} finally {
  await member?.close();
  await owner.close();
  await served.stop();
  await database.end();
  await freshSeat("hubot");
}
