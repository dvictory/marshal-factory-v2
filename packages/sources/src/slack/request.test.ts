import { FakeSlack } from "@factory/testing";
import { describe, expect, test } from "bun:test";
import { composer, filed, fromMrkdwn, linkPrompt, shortcutTask } from "./blocks";
import { slackManifest } from "./manifest";
import { parseSlackCommand, parseSlackInteraction, SLACK_ACTIONS, verifySlackSignature } from "./request";

const slack = new FakeSlack();
const NOW = new Date();
const bodyOf = async (request: Request) => new Uint8Array(await request.arrayBuffer());

describe("verifySlackSignature", () => {
  test("accepts a request signed with the signing secret within five minutes", async () => {
    const request = slack.command("U1", "hello", { at: Math.floor(NOW.getTime() / 1000) - 299 });
    expect(verifySlackSignature(request.headers, await bodyOf(request), slack.signingSecret, NOW)).toBe(true);
  });

  test.each([
    ["another secret", { secret: "f".repeat(32) }],
    ["a timestamp older than five minutes", { at: Math.floor(NOW.getTime() / 1000) - 301 }],
    ["a timestamp from the future", { at: Math.floor(NOW.getTime() / 1000) + 301 }],
  ])("refuses %s", async (_, options) => {
    const request = slack.command("U1", "hello", options);
    expect(verifySlackSignature(request.headers, await bodyOf(request), slack.signingSecret, NOW)).toBe(false);
  });

  test("refuses a body changed after signing, and a missing signature", async () => {
    const request = slack.command("U1", "hello");
    const body = await bodyOf(request);
    const changed = new TextEncoder().encode(new TextDecoder().decode(body).replace("hello", "hellp"));
    expect(verifySlackSignature(request.headers, changed, slack.signingSecret, NOW)).toBe(false);
    expect(verifySlackSignature(new Headers(), body, slack.signingSecret, NOW)).toBe(false);
  });
});

describe("parsing", () => {
  test("a /factory command carries who ran it, its text and its trigger id", async () => {
    const parsed = parseSlackCommand(await slack.command("U1", "fix the login", { trigger: "1.2.ab" }).text());
    expect(parsed).toMatchObject({ kind: "command", who: { team: slack.team.id, user: "U1" }, triggerId: "1.2.ab", text: "fix the login" });
  });

  test("another command is ignored", () => {
    expect(parseSlackCommand(new URLSearchParams({ team_id: "T1", user_id: "U1", command: "/other", text: "", trigger_id: "1.2.ab", response_url: "https://hooks.slack.com/x" }).toString())).toEqual({
      kind: "ignore",
      why: "other_command",
    });
  });

  test("a response_url off hooks.slack.com is malformed, so the factory never posts to another host", () => {
    const body = new URLSearchParams({ team_id: "T1", user_id: "U1", command: "/factory", text: "", trigger_id: "1.2.ab", response_url: "https://evil.example/hook" }).toString();
    expect(parseSlackCommand(body)).toEqual({ kind: "ignore", why: "malformed" });
  });

  test("the message shortcut carries the message and its permalink", async () => {
    const parsed = parseSlackInteraction(await slack.shortcut("U1", { channel: "C0123", ts: "1700000000.000100", text: "the build is <https://ci.example|red>" }).text());
    expect(parsed).toMatchObject({
      kind: "shortcut",
      message: { channel: "C0123", ts: "1700000000.000100" },
      permalink: `https://${slack.team.domain}.slack.com/archives/C0123/p1700000000000100`,
    });
  });

  test("a File press reads the form's state and the external id the button carries", async () => {
    const values = { task: { task: { type: "plain_text_input", value: "Fix it" } }, repo: { repo: { type: "static_select", selected_option: { value: "acme/web" } } } };
    const parsed = parseSlackInteraction(await slack.blockAction("U1", { action_id: SLACK_ACTIONS.file, value: "C0123/1700000000.000100/1.2.ab" }, values).text());
    expect(parsed).toMatchObject({ kind: "file", externalId: "C0123/1700000000.000100/1.2.ab", task: "Fix it", repo: "acme/web" });
  });

  test.each(["../etc", "cmd/", "C0123/17", "C0123/1700000000.000100", "slack:C0123/1700000000.000100/1.2.ab"])("a File press with the external id %p is malformed", async (value) => {
    expect(parseSlackInteraction(await slack.blockAction("U1", { action_id: SLACK_ACTIONS.file, value }).text())).toEqual({ kind: "ignore", why: "malformed" });
  });

  test("a press on a notification carries the row from its block id, and the option or the typed text", async () => {
    const button = parseSlackInteraction(await slack.blockAction("U1", { action_id: "inbox:answer:2", block_id: "0123456789abcdef", value: "2" }).text());
    expect(button).toMatchObject({ kind: "act", rowId: "0123456789abcdef", press: { action: "answer", option: 2, text: null } });
    const typed = parseSlackInteraction(await slack.blockAction("U1", { action_id: "inbox:request_changes", block_id: "0123456789abcdef:request_changes", value: "Rename it" }).text());
    expect(typed).toMatchObject({ kind: "act", rowId: "0123456789abcdef", press: { action: "request_changes", option: null, text: "Rename it" } });
  });

  test.each([
    ["inbox:answer:x", "0123456789abcdef"],
    ["inbox:launch", "0123456789abcdef"],
    ["inbox:dismiss", "not-a-row"],
  ])("a press with action %p in block %p is not acted on", async (action_id, block_id) => {
    expect(parseSlackInteraction(await slack.blockAction("U1", { action_id, block_id }).text()).kind).toBe("ignore");
  });

  test("a link button's click and a payload that is not JSON are ignored", async () => {
    expect(parseSlackInteraction(await slack.blockAction("U1", { action_id: SLACK_ACTIONS.link }).text())).toEqual({ kind: "ignore", why: "other_interaction" });
    expect(parseSlackInteraction("payload=%7Bnot-json")).toEqual({ kind: "ignore", why: "malformed" });
  });
});

describe("blocks", () => {
  test("mrkdwn becomes plain text: link labels with their target, mentions by name, entities decoded", () => {
    expect(fromMrkdwn("see <https://x.example|the doc> and <https://y.example>, cc <@U1|mona> in <#C1|eng> <!here> a &lt; b &amp;&amp; c")).toBe(
      "see the doc (https://x.example) and https://y.example, cc @mona in #eng @here a < b && c",
    );
    expect(fromMrkdwn("<https://x.example|a | b | c>"), "a label keeps every | after the first").toBe("a | b | c (https://x.example)");
    expect(shortcutTask("fix *this*", "https://t.slack.com/archives/C1/p1")).toBe("fix *this*\n\nFrom Slack: https://t.slack.com/archives/C1/p1");
  });

  test("the composer preselects the only repository and its File button carries the external id", () => {
    const reply = composer({ externalId: "cmd/1.2.ab", task: "fix it", repos: ["acme/web"], heading: "File a job" });
    expect(reply.response_type).toBe("ephemeral");
    expect(JSON.stringify(reply.blocks)).toContain('"initial_option":{"text":{"type":"plain_text","text":"acme/web"},"value":"acme/web"}');
    expect(reply.blocks?.at(-1)).toMatchObject({ elements: [{ action_id: SLACK_ACTIONS.file, value: "cmd/1.2.ab" }] });
    expect(JSON.stringify(composer({ externalId: "cmd/1.2.ab", task: "", repos: ["a/b", "c/d"], heading: "x" }).blocks)).not.toContain("initial_option");
  });

  test("the link prompt points at the account page and carries nothing about the Slack user", () => {
    const reply = linkPrompt("https://factory.example/account#linked-accounts");
    expect(JSON.stringify(reply)).not.toContain("U1");
    expect(reply.blocks?.at(-1)).toMatchObject({ elements: [{ url: "https://factory.example/account#linked-accounts" }] });
  });

  test("filed replaces the form, and escapes the title", () => {
    expect(filed("filed", "a <b> & c", "https://f/jobs/x")).toMatchObject({ replace_original: true, blocks: [{ text: { text: "*Filed* · a &lt;b&gt; &amp; c" } }, {}] });
  });

  test("the manifest points Slack's calls at the webhook address and the link callback at the dashboard", () => {
    const manifest = slackManifest("https://factory.example", "https://hooks.example");
    expect(manifest.features.slash_commands.map((c) => c.url)).toEqual(["https://hooks.example/api/slack/commands"]);
    expect(manifest.settings.interactivity.request_url).toBe("https://hooks.example/api/slack/interactions");
    expect(manifest.oauth_config.redirect_urls).toEqual(["https://factory.example/account/link/slack/callback"]);
    expect(manifest.oauth_config.scopes.user).toEqual(["openid", "profile"]);
    expect(manifest.oauth_config.scopes.bot, "joining a public channel lets the app read the history it recovers from").toContain("channels:join");
  });
});
