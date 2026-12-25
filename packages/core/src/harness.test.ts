import { describe, expect, test } from "bun:test";
import {
  apiKeyHint,
  checkApiKey,
  checkSetupToken,
  CREDENTIAL_SOURCES,
  HARNESS_IDS,
  HARNESSES,
  harnessLine,
  LOGIN_PROVIDER_IDS,
  offersModel,
  PROVIDER_IDS,
  resolveHarness,
  setupTokenHint,
  legacySandboxCredential,
  sandboxCredential,
  turnCredentialSource,
} from "./harness";
import { llmModelOf } from "./llm";

describe("the harness registry", () => {
  test("lists every harness under its own id, and the providers are exactly the harnesses with a connection method", () => {
    expect(Object.keys(HARNESSES)).toEqual([...HARNESS_IDS]);
    for (const id of HARNESS_IDS) expect(HARNESSES[id].id).toBe(id);
    expect(HARNESS_IDS.filter((id) => HARNESSES[id].methods.length > 0)).toEqual([...PROVIDER_IDS]);
  });

  test("the device sign-in providers are exactly the harnesses that sign in on a device", () => {
    expect(HARNESS_IDS.filter((id) => HARNESSES[id].signIn === "device")).toEqual([...LOGIN_PROVIDER_IDS]);
  });

  test("Claude's own credentials reach api.anthropic.com only, and its proxy turns reach nothing beyond the factory", () => {
    expect(HARNESSES.claude.egress).toEqual({ proxy: [], api_key: ["api.anthropic.com"], subscription: ["api.anthropic.com"] });
  });

  test("every Claude model is one the model proxy prices", () => {
    for (const { id } of HARNESSES.claude.models) expect<string | null>(llmModelOf(id)).toBe(id);
  });

  test("a provider can reach its own hosts for each method, and a device sign-in its login hosts", () => {
    for (const id of PROVIDER_IDS) for (const method of HARNESSES[id].methods) expect(HARNESSES[id].egress[method].length).toBeGreaterThan(0);
    for (const id of LOGIN_PROVIDER_IDS) expect(HARNESSES[id].loginEgress.length).toBeGreaterThan(0);
  });
});

describe("checkApiKey", () => {
  test("trims a pasted key and keeps it whole", () => {
    expect(checkApiKey("codex", "  sk-proj-abcdef123456\n")).toEqual({ kind: "ok", key: "sk-proj-abcdef123456" });
  });

  test.each([
    ["", "Paste a key first."],
    ["   ", "Paste a key first."],
    ["sk-abc def123", "A key has no spaces or line breaks."],
    ["sk-1234", "A key is at least 8 characters."],
    ["k".repeat(513), "A key is at most 512 characters."],
  ])("refuses %p", (raw, reason) => {
    expect(checkApiKey("cursor", raw)).toEqual({ kind: "refused", reason });
  });

  test("a Codex key pasted into the Grok card is refused, and Cursor takes any shape", () => {
    expect(checkApiKey("grok", "sk-proj-abcdef123456")).toEqual({ kind: "refused", reason: "A Grok Build key starts with xai-" });
    expect(checkApiKey("codex", "xai-abcdef123456")).toEqual({ kind: "refused", reason: "A Codex key starts with sk-" });
    expect(checkApiKey("cursor", "key_abcdef123456").kind).toBe("ok");
  });

  test("the hint holds the last four characters and nothing more of the key", () => {
    expect(apiKeyHint("xai-abcdefgh4f2a")).toBe("key ending 4f2a");
  });
});

describe("a job's harness and model", () => {
  test("a job offers only its harness's listed models, and null is always the default", () => {
    expect(offersModel("codex", "gpt-6.2-sol")).toBe(true);
    expect(offersModel("codex", "grok-4.6")).toBe(false);
    expect(offersModel("cursor", null)).toBe(true);
    expect(offersModel("cursor", "anything")).toBe(false);
  });

  test("the job page names the harness and the model's label, or Default", () => {
    expect(harnessLine({ harness: "codex", model: "gpt-6.2-sol" })).toBe("Codex · GPT-6.2 Sol");
    expect(harnessLine({ harness: "grok", model: null })).toBe("Grok Build · Default");
    expect(harnessLine({ harness: "claude", model: "claude-next" }), "a model the list does not know shows its id").toBe("Claude Code · claude-next");
  });
});

describe("resolveHarness", () => {
  const picked = { harness: "claude", model: "claude-opus-5-5" } as const;
  const repo = { harness: "codex", model: "gpt-6.2-sol" } as const;
  const workspace = { harness: "grok", model: null } as const;
  const layers = (p: typeof picked | null, r: typeof repo | null) =>
    [
      { from: "picked", value: p },
      { from: "repo", value: r },
      { from: "workspace", value: workspace },
    ] as const;

  test("the first layer that names a harness wins with its own model and says where it came from", () => {
    expect(resolveHarness(layers(picked, repo))).toEqual({ ...picked, from: "picked" });
    expect(resolveHarness(layers(null, repo))).toEqual({ ...repo, from: "repo" });
    expect(resolveHarness(layers(null, null))).toEqual({ ...workspace, from: "workspace" });
  });

  test("a choice with no model takes it from the first lower layer on the same harness, else the harness default", () => {
    const label = (harness: "codex" | "claude") => [{ from: "label", value: { harness } }, ...layers(null, repo)] as const;
    expect(resolveHarness(label("codex"))).toEqual({ harness: "codex", model: "gpt-6.2-sol", from: "label" });
    expect(resolveHarness(label("claude"))).toEqual({ harness: "claude", model: null, from: "label" });
  });

  test("no layer that names a harness means Claude Code on its default model, from the factory default", () => {
    expect(resolveHarness([{ from: "repo", value: null }])).toEqual({ harness: "claude", model: null, from: "default" });
    expect(resolveHarness([])).toEqual({ harness: "claude", model: null, from: "default" });
  });
});

const TOKEN = `sk-ant-oat01-${"Ab3_-".repeat(20)}`;

describe("checkSetupToken", () => {
  test("trims a pasted token and keeps it whole", () => {
    expect(checkSetupToken(`  ${TOKEN}\n`)).toEqual({ kind: "ok", token: TOKEN });
  });

  test.each([
    ["", "Paste a token first."],
    ["  \n", "Paste a token first."],
    [`${TOKEN.slice(0, 30)} ${TOKEN.slice(30)}`, "A token has no spaces or line breaks."],
    ["sk-ant-oat01-short", "The token is cut short. Copy the whole line that claude setup-token prints."],
    ["sk-ant-api03-abcdefghijklmnopqrstuvwxyz", "That is an Anthropic API key. Save it as an API key, or run claude setup-token for a subscription token."],
    ["sk-proj-abcdefghijklmnopqrstuvwxyz", "A subscription token starts with sk-ant-oat01-. Run claude setup-token and paste the token it prints."],
    [`sk-ant-oat01-${"a".repeat(600)}`, "A token is at most 512 characters."],
  ])("refuses %p", (raw, reason) => {
    expect(checkSetupToken(raw)).toEqual({ kind: "refused", reason });
  });

  test("a subscription token pasted as a Claude key is refused, and a Claude key must be an Anthropic API key", () => {
    expect(checkApiKey("claude", TOKEN)).toEqual({ kind: "refused", reason: "That is a subscription token. Save it as a subscription token instead." });
    expect(checkApiKey("claude", "sk-proj-abcdef123456")).toEqual({ kind: "refused", reason: "A Claude Code key starts with sk-ant-api" });
    expect(checkApiKey("claude", "sk-ant-api03-abcdef123456").kind).toBe("ok");
  });

  test("the hint holds the last four characters and nothing more of the token", () => {
    expect(setupTokenHint(TOKEN)).toBe(`token ending ${TOKEN.slice(-4)}`);
  });
});

describe("turnCredentialSource", () => {
  const stores = [null, "api_key", "subscription"] as const;
  const sandboxes = [null, ...CREDENTIAL_SOURCES] as const;

  test("Claude runs on the stored connection when its sandbox reaches it, and otherwise on the server key", () => {
    for (const stored of stores)
      for (const sandbox of sandboxes) {
        const direct = sandbox === null || sandbox !== "proxy";
        expect(turnCredentialSource("claude", stored, sandbox, true), `${stored} in a ${sandbox} sandbox`).toBe(stored !== null && direct ? stored : "proxy");
      }
  });

  test("without a server key Claude is like any other harness: it runs on its stored connection or not at all", () => {
    for (const stored of stores) for (const sandbox of sandboxes) expect(turnCredentialSource("claude", stored, sandbox, false), `${stored} in a ${sandbox} sandbox`).toBe(stored);
  });

  test("a provider without a server key keeps its stored connection whatever its sandbox reaches, as before sandboxes recorded a credential", () => {
    for (const harness of LOGIN_PROVIDER_IDS)
      for (const stored of stores)
        for (const sandbox of sandboxes) expect(turnCredentialSource(harness, stored, sandbox, true), `${harness}: ${stored} in a ${sandbox} sandbox`).toBe(stored);
  });
});

describe("sandboxCredential", () => {
  test("records the wanted credential when the sandbox reaches its hosts, and the proxy for a Claude sandbox that does not", () => {
    expect(sandboxCredential("claude", "subscription", ["api.anthropic.com", "github.com"])).toBe("subscription");
    expect(sandboxCredential("claude", "subscription", ["github.com"]), "adopted proxy sandbox").toBe("proxy");
    expect(sandboxCredential("claude", "proxy", ["api.anthropic.com"])).toBe("proxy");
  });

  test("an allow-all sandbox records the credential the turn wanted", () => {
    expect(sandboxCredential("claude", "subscription", "all")).toBe("subscription");
  });

  test("a provider sandbox that reaches neither method records what the turn wanted", () => {
    expect(sandboxCredential("grok", "api_key", ["github.com"])).toBe("api_key");
    expect(sandboxCredential("grok", "subscription", ["api.x.ai"])).toBe("api_key");
  });

  test("a legacy sandbox reads as proxy for Claude and unknown elsewhere", () => {
    expect(legacySandboxCredential("claude")).toBe("proxy");
    expect(legacySandboxCredential("codex")).toBeNull();
  });
});
