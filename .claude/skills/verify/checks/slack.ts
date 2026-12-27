import { ItemKey, JobId, RepoFullName, SLACK_SYNC } from "@factory/core";
import { createDatabase, linkIdentity, schema, sealingKeysFrom, seedRepo, updateSourceConfig } from "@factory/db";
import { FakeSlack, linkRequestId } from "@factory/testing";
import { eq } from "drizzle-orm";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { connectSlack } from "../../../../apps/workflows/src/ops/connect-slack";
import { openDashboard } from "../scripts/drive";
import { clearSources, setSeededRepo } from "../scripts/fresh-state";

const runDir = process.env.VERIFY_RUN_DIR ?? join(import.meta.dir, "../../../../.verify/current");
const env = Object.fromEntries([...readFileSync(join(runDir, "env"), "utf8").matchAll(/^([A-Z_]+)=(.*)$/gm)].map((m) => [m[1]!, m[2]!]));
const database = createDatabase(env.DATABASE_URL ?? "", 2);
const keys = sealingKeysFrom(env);
const slack = new FakeSlack(env.VERIFY_BASE_URL);
const REPO = "acme/verify-slack";

await clearSources(["slack"]);
const dashboard = await openDashboard("slack");
const { page, capture, note } = dashboard;
const failures: string[] = [];
const expect = (ok: boolean, what: string, fact: Record<string, unknown> = {}) => {
  note({ check: what, ok, ...fact });
  if (!ok) failures.push(what);
};
const slackRow = async () => (await database.db.select().from(schema.sourceConnections).where(eq(schema.sourceConnections.source, "slack")))[0];
const post = (request: Request) => fetch(request.url, { method: "POST", headers: request.headers, body: request.body, duplex: "half" } as RequestInit);

try {
  await page.goto("/setup");
  const step = page.locator('li[data-step="slack"]');
  expect((await step.getAttribute("data-state")) === "todo" && (await step.getAttribute("data-optional")) !== null, "the checklist lists Slack as an optional step");
  await capture("01-checklist-slack-optional", "main");

  await page.goto("/setup/slack");
  const manifest = JSON.parse((await page.locator("[data-manifest]").innerText()).trim()) as { settings: { interactivity: { request_url: string } } };
  expect(manifest.settings.interactivity.request_url === new URL("/api/slack/interactions", env.VERIFY_BASE_URL).href, "the manifest points interactivity at this factory");
  await capture("02-setup-slack-fresh");

  await page.getByLabel("Bot User OAuth Token").fill(slack.botToken);
  await page.getByLabel("Signing Secret").fill(slack.signingSecret);
  await page.getByLabel("Client ID").fill("1234567890.1234567890");
  await page.getByLabel("Client Secret").fill("c".repeat(32));
  await page.getByRole("button", { name: "Connect Slack" }).click();
  const savedStatus = (await page.getByRole("form", { name: "Slack credentials" }).locator("[role=status]:not(svg)").innerText()).trim();
  const saved = await slackRow();
  // The local worker has no connectSlack, so the queued run fails and the row waits for the in-process run below.
  expect(saved?.state === "connecting" && savedStatus.startsWith("Saved"), "Connect Slack saves the connection as connecting and queues its check", { savedStatus, state: saved?.state });
  expect(!JSON.stringify(saved).includes(slack.botToken) && !JSON.stringify(saved).includes(slack.signingSecret), "the row holds no secret in the clear");
  await capture("03-setup-slack-saved");
  const savedFact = (await database.db.select({ payload: schema.events.payload }).from(schema.events).where(eq(schema.events.stream, "source:slack")))[0]?.payload;
  expect(savedFact !== undefined && !JSON.stringify(savedFact).includes(slack.botToken), "Connect Slack records one source.saved that names no credential", { savedFact });

  const connected = await connectSlack({ db: database.db, keys, fetch: slack.fetch }, { savedAt: saved!.updatedAt.toISOString() }, { runId: "verify", last: false });
  expect(connected.kind === "connected", "connectSlack, run against the saved row with the fake Slack, connects it", { connected });
  await page.goto("/setup/slack");
  expect((await page.locator("[data-slack-state]").getAttribute("data-slack-state")) === "connected", "the page shows Connected");
  await capture("04-setup-slack-connected");
  await page.goto("/setup");
  expect((await step.getAttribute("data-state")) === "done", "the checklist step is done");
  await capture("05-checklist-slack-done", "main");

  await page.goto("/setup/slack");
  await page.getByRole("combobox", { name: "Send notifications to" }).selectOption("channel");
  await page.getByRole("textbox", { name: "Channel ID" }).fill("C0VERIFY");
  await page.getByRole("button", { name: "Save destination" }).click();
  await page.getByRole("form", { name: "Slack notifications" }).locator("[role=status]:not(svg)").waitFor();
  expect(JSON.stringify((await slackRow())?.config).includes('"id":"C0VERIFY"') && (await slackRow())?.state === "connected", "Save destination changes only the destination");
  await capture("06-setup-slack-channel");

  await updateSourceConfig(database.db, "slack", { notifyProblem: "The app cannot post notifications in C0VERIFY: Slack answered channel_not_found. Invite the app to the channel with /invite, or pick another channel, then save the destination again." });
  const now = new Date();
  await database.db.insert(schema.slackMessages).values({
    id: "verifystuck00001",
    itemKey: ItemKey.parse("question:dashboard:verify#1:q:verify:1"),
    job: JobId.parse("dashboard:verify"),
    kind: "question",
    channel: "C0VERIFY",
    ts: "1700000000.000100",
    state: "open",
    fingerprint: "f",
    firstClaimedAt: now,
    claimedAt: now,
    claimedBy: "verify",
    failures: SLACK_SYNC.maxFailures,
    lastError: "Slack chat.update failed: fatal_error",
    updatedAt: now,
  });
  await page.goto("/setup/slack");
  expect((await page.locator("[data-slack-blocked]").innerText()).includes("channel_not_found"), "a destination that refused the app says why notifications are off");
  expect((await page.locator("[data-slack-stuck]").innerText()).includes("1 notification stopped"), "a stuck notification is counted");
  expect((await page.locator("[data-slack-last-error]").innerText()).includes("fatal_error"), "the last delivery error is shown");
  await capture("07-setup-slack-stuck");
  await page.getByRole("button", { name: "Save destination" }).click();
  await page.getByRole("form", { name: "Slack notifications" }).locator("[role=status]:not(svg)").waitFor();
  await page.locator("[data-slack-blocked]").waitFor({ state: "detached" });
  expect((await page.locator("[data-slack-blocked]").count()) === 0, "saving the destination again clears the refusal");
  await database.db.delete(schema.slackMessages).where(eq(schema.slackMessages.id, "verifystuck00001"));

  await seedRepo(database.db, RepoFullName.parse(REPO));
  await setSeededRepo(REPO, true);
  const [owner] = await database.db.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.githubLogin, "octocat"));
  await linkIdentity(database.db, owner!.id, { provider: "slack", externalId: "U0OCTO", workspaceId: slack.team.id, displayName: "Octo Cat" }, linkRequestId());

  const composer = await post(slack.command("U0OCTO", "Fix the flaky login test"));
  const composerBody = (await composer.json()) as Record<string, unknown>;
  expect(composer.status === 200 && JSON.stringify(composerBody).includes(`"value":"${REPO}"`), "a signed /factory from the linked owner answers with the composer, through the public path", { status: composer.status });
  const prompt = await post(slack.command("U0STRANGER", "let me in"));
  const promptBody = (await prompt.json()) as Record<string, unknown>;
  expect(JSON.stringify(promptBody).includes("/settings/account#linked-accounts") && !JSON.stringify(promptBody).includes("U0STRANGER"), "an unlinked user gets the link prompt, without their Slack id");
  expect((await post(slack.command("U0OCTO", "", { secret: "f".repeat(32) }))).status === 401, "a bad signature is refused");
  expect((await fetch(new URL("/api/slack/commands", env.VERIFY_BASE_URL), { method: "POST", body: "command=%2Ffactory" })).status === 401, "an unsigned request is refused");
  await page.goto("/health");
  await page.getByRole("listbox", { name: "Checks" }).getByRole("option", { name: /^Sources,/ }).click();
  const slackSource = await page.locator('li[data-source="slack"]').innerText();
  expect(slackSource.includes("Last delivery") && slackSource.includes("slack.command"), "/health lists the Slack requests as Slack deliveries", { slackSource });
  await capture("08-health-slack-deliveries", "main");
  await Bun.write(join(dashboard.evidence, "composer.json"), JSON.stringify(composerBody, null, 2));
  await Bun.write(join(dashboard.evidence, "link-prompt.json"), JSON.stringify(promptBody, null, 2));

  if (failures.length) throw new Error(failures.join("\n"));
  console.log(JSON.stringify({ ok: true, evidence: dashboard.evidence }));
} finally {
  await dashboard.close();
  await database.end();
  await clearSources(["slack"]);
  await setSeededRepo(REPO, false);
}
