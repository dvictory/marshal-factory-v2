import { BaseSnapshotBuildId, ProvisionHash, type SetupStepId, type SetupStepState } from "@factory/core";
import { createDatabase, saveGitHubApp, schema, sealingKeysFrom, setWebhookSecret } from "@factory/db";
import { sql } from "drizzle-orm";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { openDashboard } from "../scripts/drive";

const runDir = process.env.VERIFY_RUN_DIR ?? join(import.meta.dir, "../../../../.verify/current");
const env = Object.fromEntries(
  readFileSync(join(runDir, "env"), "utf8")
    .split("\n")
    .flatMap((line) => (line.includes("=") ? [[line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]] : [])),
);
if (!env.DATABASE_URL) throw new Error(`${runDir}/env has no DATABASE_URL`);
const database = createDatabase(env.DATABASE_URL, 2);
const keys = sealingKeysFrom(env);
const WEBHOOK_SECRET = "verify-setup";

const [seeded] = (await database.db.execute<{ count: number }>(sql`select (select count(*) from github_app) + (select count(*) from jobs) + (select count(*) from base_snapshots) as count`)).rows;
if (Number(seeded?.count) !== 0) throw new Error("the setup check needs a fresh run: down.sh, then up.sh, then run it before any other check");

const dashboard = await openDashboard("setup");
const { page, note, capture } = dashboard;

async function statesOnSetup(): Promise<Record<SetupStepId, SetupStepState>> {
  await page.goto("/setup");
  const rows = await page.locator("[data-step]").evaluateAll((items) => items.map((item) => [item.getAttribute("data-step"), item.getAttribute("data-state")]));
  return Object.fromEntries(rows) as Record<SetupStepId, SetupStepState>;
}

function expectStates(step: string, actual: Record<string, string>, expected: Record<SetupStepId, SetupStepState>) {
  note({ step, states: actual });
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`${step}: expected ${JSON.stringify(expected)}, page shows ${JSON.stringify(actual)}`);
}

const FRESH = { sign_in: "done", passkey: "todo", backup_key: "todo", github_app: "todo", install_app: "todo", provider: "done", base_snapshot: "todo", repo: "done", first_job: "todo", linear: "todo", slack: "todo" } as const;

try {
  await page.goto("/");
  const setupCard = page.locator("[data-setup-card]");
  await setupCard.waitFor();
  note({ step: "sidebar setup card", name: await setupCard.getAttribute("aria-label") });
  await capture("01-home-fresh");
  await setupCard.click();
  await page.waitForURL(/\/setup$/);
  expectStates("fresh", await statesOnSetup(), FRESH);
  await capture("02-setup-fresh");

  await page.goto("/settings/harnesses");
  await page.getByRole("link", { name: "Setup" }).click();
  await page.waitForURL(/\/setup$/);
  note({ step: "header link reaches /setup", ok: true });

  const cdp = await dashboard.context.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
  await page.goto("/setup");
  const next = page.locator('li[data-next]');
  if ((await next.getAttribute("data-step")) !== "passkey") throw new Error(`the next step is ${await next.getAttribute("data-step")}, not passkey`);
  await next.getByRole("link", { name: "Add passkey" }).click();
  await page.waitForURL((url) => url.pathname === "/settings/account");
  note({ step: "the passkey step links to /account", ok: true });
  await page.getByRole("button", { name: "Add passkey" }).click();
  await page.getByRole("list", { name: "Passkeys" }).waitFor();
  const passkeyRows = Number((await database.db.execute<{ count: number }>(sql`select count(*) as count from passkeys`)).rows[0]?.count);
  if (passkeyRows !== 1) throw new Error(`expected one passkey row after adding one, found ${passkeyRows}`);
  await capture("02b-account-passkey-added", "main");
  expectStates("passkey added", await statesOnSetup(), { ...FRESH, passkey: "done" });
  await capture("02c-setup-passkey-done");

  const keyStep = page.locator("li[data-next]");
  if ((await keyStep.getAttribute("data-step")) !== "backup_key") throw new Error(`the next step is ${await keyStep.getAttribute("data-step")}, not backup_key`);
  await keyStep.getByRole("link", { name: "Back up key" }).click();
  await page.waitForURL((url) => url.pathname === "/setup/encryption-key");
  await page.locator('[data-key-backup="none"]').waitFor();
  const keyPage = await page.locator("main").innerText();
  if (!keyPage.includes("factory.env") || keyPage.includes(env.FACTORY_ENCRYPTION_KEY ?? "no key in the run env")) throw new Error("the key page must name factory.env and never show the key");
  await capture("02d-key-not-backed-up", "main");
  await page.getByRole("button", { name: "I've saved it" }).click();
  await page.locator('[data-key-backup="confirmed"]').waitFor();
  await capture("02e-key-backed-up", "main");
  const confirmations = (await database.db.execute<{ stream: string; payload: unknown }>(sql`select stream, payload from events where type = 'key_backup.confirmed'`)).rows;
  if (confirmations.length !== 1 || JSON.stringify(confirmations[0]?.payload).includes(env.FACTORY_ENCRYPTION_KEY ?? "no key in the run env")) throw new Error(`expected one key_backup.confirmed without the key, found ${JSON.stringify(confirmations)}`);
  note({ step: "key backup confirmed through the page", events: confirmations });
  const started = { ...FRESH, passkey: "done", backup_key: "done" } as const;
  expectStates("key backed up", await statesOnSetup(), started);
  await capture("02f-setup-key-done");

  await database.db.insert(schema.baseSnapshots).values({
    id: BaseSnapshotBuildId.parse(`base_${randomUUID()}`),
    provisionHash: ProvisionHash.parse(randomBytes(32).toString("hex")),
    status: "failed",
    error: "verify: seeded failure",
    finishedAt: sql`now()`,
  });
  const failed = await statesOnSetup();
  expectStates("base snapshot failed", failed, started);
  const failedDetail = await page.locator('[data-step="base_snapshot"]').innerText();
  if (!failedDetail.includes("The last build failed")) throw new Error(`base snapshot step reads ${failedDetail}`);
  await capture("03-setup-base-failed");

  await page.goto("/");
  await page.getByRole("textbox", { name: "Task" }).fill(`verify setup ${new Date().toISOString()}`);
  await page.getByRole("button", { name: "Start job" }).click();
  await page.waitForURL(/\/jobs\/[^/]+$/);
  note({ step: "filed the first job through the form", job: decodeURIComponent(page.url().split("/").at(-1) ?? "") });
  const deadline = Date.now() + 120_000;
  let afterJob = await statesOnSetup();
  while (afterJob.base_snapshot !== "done" && Date.now() < deadline) {
    await page.waitForTimeout(2_000);
    afterJob = await statesOnSetup();
  }
  expectStates("job filed, base snapshot ready", afterJob, { ...started, base_snapshot: "done", first_job: "done" });
  await capture("04-setup-job-filed");

  await saveGitHubApp(
    database.db,
    keys,
    { appId: 1, slug: "marshal-factory-verify", htmlUrl: "https://github.com/apps/marshal-factory-verify", ownerLogin: "octocat", clientId: "Iv1.verify" },
    { clientSecret: "verify", webhookSecret: null, privateKey: "verify" },
  );
  await setWebhookSecret(database.db, keys, WEBHOOK_SECRET);
  expectStates("app created, secret stored", await statesOnSetup(), { ...started, github_app: "done", install_app: "done", base_snapshot: "done", first_job: "done" });
  const summary = await page.locator("[data-setup-remaining]").getAttribute("data-setup-remaining");
  if (summary !== "0") throw new Error(`setup reports ${summary} steps left`);
  await capture("06-setup-complete");

  await page.goto("/");
  await page.getByRole("button", { name: "Start job" }).waitFor();
  if ((await page.locator("[data-setup-card]").count()) !== 0) throw new Error("the sidebar still shows the setup card after every step is done");
  await capture("07-home-complete");
  note({ step: "the sidebar drops the setup card once complete", ok: true });

  await page.goto("/settings/account");
  await page.getByRole("button", { name: /^Remove / }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Remove" }).click();
  await page.getByText("No passkeys yet.").waitFor();
  expectStates("passkey removed", await statesOnSetup(), { ...started, passkey: "todo", github_app: "done", install_app: "done", base_snapshot: "done", first_job: "done" });
  await capture("08-setup-passkey-removed");
  console.log(JSON.stringify({ ok: true, evidence: dashboard.evidence }));
} finally {
  await dashboard.close();
  await database.end();
}
