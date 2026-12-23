import { $ } from "bun";
import { join } from "node:path";
import { openDashboard } from "../scripts/drive";
import { seedEnabledRepo, serveFakeLinear } from "../scripts/fake-linear";
import { clearSources, setSeededRepo } from "../scripts/fresh-state";

const db = join(import.meta.dir, "../scripts/db.sh");
const rows = async (query: string) => (await $`${db} rows ${query}`.text()).trim();
const REPO = "acme/linear-verify";
const API_KEY = "lin_api_verify";

await clearSources(["linear"]);
const savedBefore = Number(await rows("select count(*) from events where stream = 'source:linear' and type = 'source.saved'"));
const { fake, deliver, stop } = await serveFakeLinear(API_KEY);
const owner = await openDashboard("linear-setup");
const failures: string[] = [];
const expect = (ok: boolean, what: string, fact: Record<string, unknown> = {}) => {
  owner.note({ check: what, ok, ...fact });
  if (!ok) failures.push(what);
};
const page = owner.page;
const state = () => page.locator("[data-linear-state]").getAttribute("data-linear-state");
async function settle(until: string, tries = 30) {
  for (let i = 0; i < tries; i++) {
    await page.reload();
    if ((await state()) === until) return true;
    await page.waitForTimeout(1_000);
  }
  return false;
}
async function remainingCountsOnlyRequiredSteps() {
  const remaining = Number(await page.locator("[data-setup-remaining]").getAttribute("data-setup-remaining"));
  const required = await page.locator('li[data-state="todo"]:not([data-optional])').count();
  return remaining === required;
}
async function save(fields: { apiKey?: string; defaultRepo?: string }) {
  if (fields.apiKey !== undefined) await page.getByLabel("API key").fill(fields.apiKey);
  if (fields.defaultRepo !== undefined) await page.getByLabel("Default repository").selectOption(fields.defaultRepo);
  await page.getByRole("button", { name: /^(Connect Linear|Save)$/ }).click();
  await page.getByRole("status").waitFor();
}

try {
  await seedEnabledRepo(REPO);
  await setSeededRepo(REPO, true);
  await page.goto("/setup");
  expect(await remainingCountsOnlyRequiredSteps(), "the steps left count no optional step while Connect Linear is to do");
  const step = page.locator('[data-step="linear"]');
  expect((await step.getAttribute("data-state")) === "todo" && (await step.getAttribute("data-optional")) !== null, "setup lists Connect Linear as an optional step to do");
  await owner.capture("01-setup-linear-optional", "main");

  await step.getByRole("link", { name: "Connect Linear" }).click();
  await page.waitForURL((url) => url.pathname === "/setup/linear");
  expect((await state()) === "none", "a fresh factory shows Linear as not connected");
  await owner.capture("02-linear-not-connected", "main");

  await save({ apiKey: "lin_api_wrong" });
  expect(await settle("failed"), "a key Linear refuses ends in failed");
  const failure = await page.locator("[data-linear-failure]").innerText();
  expect(failure.includes("Linear refused the API key"), "the page shows why", { failure });
  await owner.capture("03-linear-key-refused", "main");

  const down = { status: 503, body: {} };
  fake.scripted.set("Viewer", Array.from({ length: 60 }, () => down));
  await save({ apiKey: API_KEY, defaultRepo: REPO });
  for (let i = 0; i < 30 && !fake.calls.some((c) => c.operation === "Viewer"); i++) await page.waitForTimeout(500);
  // The queue retries an outage twice, after 5 s and 10 s, before the row reads failed.
  // The refused key above already left the state failed, so wait for this save's own reason.
  const failureLine = page.locator("[data-linear-failure]");
  let unreached = "";
  for (let i = 0; i < 60 && !unreached.includes("Linear could not be reached"); i++) {
    await page.reload();
    unreached = (await failureLine.count()) ? await failureLine.innerText() : "";
    if (!unreached.includes("Linear could not be reached")) await page.waitForTimeout(1_000);
  }
  expect((await state()) === "failed" && unreached.includes("Linear could not be reached"), "an outage on the last attempt ends in failed, saying Linear could not be reached, so the page stops promising an answer", { unreached });
  const checkAgain = page.getByRole("button", { name: "Check again" });
  expect(await checkAgain.isVisible(), "a failed connection offers Check again");
  await owner.capture("03c-linear-unreached", "main");
  fake.scripted.delete("Viewer");
  await checkAgain.click();
  await page.getByRole("status").waitFor();
  expect(await settle("connected"), "Check again connects once Linear answers");
  const organization = await page.locator("[data-linear-organization]").innerText();
  expect(organization.includes("Acme") && organization.includes("/api/linear/webhook"), "the page names the workspace and the webhook URL", { organization });
  const hooks = [...fake.webhooks.values()];
  expect(hooks.length === 1 && hooks[0]!.url === new URL("/api/linear/webhook", owner.base).toString(), "one webhook points at this dashboard", { hooks: hooks.map((h) => h.url) });
  expect(["factory", "factory-failed", "Repository"].every((name) => [...fake.labels.values()].some((l) => l.name === name)), "the labels exist in the workspace");
  expect((await rows("select config->>'defaultRepo' from source_connections where source = 'linear'")) === REPO, "the default repo is stored");
  const apiKeyStored = await rows(`select count(*) from source_connections where outbound like '%${API_KEY}%' or inbound like '%${API_KEY}%'`);
  expect(apiKeyStored === "0", "the API key is stored sealed, never as text");
  await owner.capture("04-linear-connected", "main");

  const alice = fake.addUser("Alice Member");
  const issue = fake.seedIssue({ title: "Verify the Linear webhook" });
  const delivered = await deliver(fake.issueDelivery(issue.id, "update", alice, fake.label(issue.id, "factory", alice).updatedFrom), `verify-delivery-${Date.now()}`);
  expect(delivered.status === 200, "a signed delivery is accepted", { status: delivered.status });
  const forged = fake.sign(fake.issueDelivery(issue.id, "update", alice), `verify-forged-${Date.now()}`, "not-the-secret");
  const refused = await fetch(new URL("/api/linear/webhook", owner.base), { method: "POST", headers: forged.headers, body: forged.body });
  expect(refused.status === 401, "a delivery signed with another secret is refused", { status: refused.status });
  await page.reload();
  const deliveries = await page.getByRole("list", { name: "Recent Linear deliveries" }).innerText();
  expect(deliveries.includes(`filing ${issue.id}`), "the delivery shows on the page with its verdict", { deliveries });
  await owner.capture("05-linear-delivery", "main");

  const sealedKeys = () => rows("select md5(outbound) || ' ' || coalesce(md5(candidate), '-') from source_connections where source = 'linear'");
  const [working] = (await sealedKeys()).split(" ");
  await save({ apiKey: "lin_api_other" });
  expect(await settle("failed"), "a new key Linear refuses ends in failed");
  const [kept, candidate] = (await sealedKeys()).split(" ");
  expect(kept === working && candidate !== "-", "the refused key waits as the candidate, and the working key stays in use", { kept, candidate });
  await owner.capture("05b-linear-new-key-refused", "main");
  await save({ apiKey: API_KEY });
  expect(await settle("connected"), "the right key connects again");
  expect((await sealedKeys()).endsWith(" -"), "a checked key is promoted and leaves no candidate");

  await page.goto("/setup");
  expect((await page.locator('[data-step="linear"]').getAttribute("data-state")) === "done", "the setup step is done once Linear is connected");
  expect(await remainingCountsOnlyRequiredSteps(), "the steps left still count only the required steps");
  await owner.capture("06-setup-linear-done", "main");

  const savedFacts = await rows("select payload->>'by' from events where stream = 'source:linear' and type = 'source.saved' order by stream_version");
  expect(savedFacts.split("\n").length - savedBefore === 4, "each of the four key saves is one source.saved on source:linear", { savedFacts });
  expect((await rows("select count(*) from events where stream = 'source:linear' and payload::text like '%lin_api%'")) === "0", "no source.saved names the key");
  await page.goto("/activity");
  const activity = (await page.getByRole("list", { name: "Activity" }).innerText()).split("\n");
  expect(activity.some((row) => row.startsWith("octocat saved the connection to Linear")), "/activity shows octocat saved the connection to Linear");
  await owner.capture("07-activity-linear-saved", "main");

  if (failures.length) throw new Error(failures.join("\n"));
  console.log(JSON.stringify({ ok: true, evidence: owner.evidence }));
} finally {
  await owner.close();
  await stop();
  await clearSources(["linear"]);
  await setSeededRepo(REPO, false);
}
