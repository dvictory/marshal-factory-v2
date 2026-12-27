export const HARNESS_IDS = ["claude", "codex", "cursor", "grok"] as const;
export type HarnessId = (typeof HARNESS_IDS)[number];
export type ConnectionMethod = "api_key" | "subscription";

export const CREDENTIAL_SOURCES = ["subscription", "api_key", "proxy"] as const satisfies readonly (ConnectionMethod | "proxy")[];
export type CredentialSource = (typeof CREDENTIAL_SOURCES)[number];

export const PROVIDER_IDS = ["claude", "codex", "cursor", "grok"] as const satisfies readonly HarnessId[];
export type ProviderId = (typeof PROVIDER_IDS)[number];

export const LOGIN_PROVIDER_IDS = ["codex", "cursor", "grok"] as const satisfies readonly ProviderId[];
export type LoginProviderId = (typeof LOGIN_PROVIDER_IDS)[number];

export type HarnessSpec = {
  id: HarnessId;
  label: string;
  methods: readonly ConnectionMethod[];
  signIn: "device" | "setup_token" | null;
  serverKey: boolean;
  models: readonly { id: string; label: string }[];
  egress: Record<CredentialSource, readonly string[]>;
  loginEgress: readonly string[];
};

const model = (id: string, label: string) => ({ id, label });

export const HARNESSES: Record<HarnessId, HarnessSpec> = {
  claude: {
    id: "claude",
    label: "Claude Code",
    methods: ["api_key", "subscription"],
    signIn: "setup_token",
    serverKey: true,
    models: [
      model("claude-fable-5-2", "Fable 5.2"),
      model("claude-opus-5-6", "Opus 5.6"),
      model("claude-opus-5-5", "Opus 5.5"),
      model("claude-sonnet-5-6", "Sonnet 5.6"),
      model("claude-sonnet-5-5", "Sonnet 5.5"),
      model("claude-haiku-5-5", "Haiku 5.5"),
    ],
    egress: { proxy: [], api_key: ["api.anthropic.com"], subscription: ["api.anthropic.com"] },
    loginEgress: [],
  },
  codex: {
    id: "codex",
    signIn: "device",
    serverKey: false,
    label: "Codex",
    methods: ["api_key", "subscription"],
    models: [
      model("gpt-6.2-sol", "GPT-6.2 Sol"),
      model("gpt-6.2-astra", "GPT-6.2 Astra"),
      model("gpt-6.1-terra", "GPT-6.1 Terra"),
      model("gpt-6.1-sol", "GPT-6.1 Sol"),
      model("gpt-6-astra", "GPT-6 Astra"),
      model("gpt-6-sol", "GPT-6 Sol"),
      model("gpt-6-luna", "GPT-6 Luna"),
      model("gpt-5.6-sol", "GPT-5.6 Sol"),
      model("gpt-5.6-terra", "GPT-5.6 Terra"),
      model("gpt-5.6-luna", "GPT-5.6 Luna"),
      model("gpt-5.5", "GPT-5.5"),
    ],
    egress: { proxy: [], api_key: ["api.openai.com", "chatgpt.com"], subscription: ["chatgpt.com", "auth.openai.com"] },
    loginEgress: ["auth.openai.com"],
  },
  cursor: {
    id: "cursor",
    signIn: "device",
    serverKey: false,
    label: "Cursor",
    methods: ["api_key", "subscription"],
    models: [],
    egress: { proxy: [], api_key: ["api2.cursor.sh"], subscription: ["api2.cursor.sh"] },
    loginEgress: ["api2.cursor.sh"],
  },
  grok: {
    id: "grok",
    signIn: "device",
    serverKey: false,
    label: "Grok Build",
    methods: ["api_key", "subscription"],
    models: [model("grok-4.6", "Grok 4.6"), model("grok-4.5", "Grok 4.5")],
    egress: { proxy: [], api_key: ["api.x.ai"], subscription: ["cli-chat-proxy.grok.com", "auth.x.ai"] },
    loginEgress: ["auth.x.ai"],
  },
};

export const isProviderId = (value: unknown): value is ProviderId => PROVIDER_IDS.some((id) => id === value);
export const isLoginProviderId = (value: unknown): value is LoginProviderId => LOGIN_PROVIDER_IDS.some((id) => id === value);

/** `serverKey` is whether the dashboard holds a key for the model proxy to send. Null means the harness is not connected. */
export function turnCredentialSource(harness: HarnessId, stored: ConnectionMethod | null, sandbox: CredentialSource | null, serverKey: boolean): CredentialSource | null {
  const spec = HARNESSES[harness];
  const reachable = (source: CredentialSource) => sandbox === null || spec.egress[source].every((host) => spec.egress[sandbox].includes(host));
  const candidates: (CredentialSource | null)[] = [stored, spec.serverKey && serverKey ? "proxy" : null];
  return candidates.find((source): source is CredentialSource => source !== null && reachable(source)) ?? stored;
}

export function sandboxCredential(harness: HarnessId, wanted: CredentialSource, hosts: readonly string[] | "all"): CredentialSource {
  if (hosts === "all") return wanted;
  const spec = HARNESSES[harness];
  const usable = (source: CredentialSource) => source !== "proxy" || spec.serverKey;
  const reaches = (source: CredentialSource) => usable(source) && spec.egress[source].every((host) => hosts.includes(host));
  return [wanted, ...CREDENTIAL_SOURCES].find(reaches) ?? wanted;
}

export const legacySandboxCredential = (harness: HarnessId): CredentialSource | null => (harness === "claude" ? "proxy" : null);

export const legacyTurnCredential = (harness: HarnessId): CredentialSource => (harness === "claude" ? "proxy" : "api_key");

export interface JobHarness {
  harness: HarnessId;
  model: string | null;
}

export const DEFAULT_JOB_HARNESS: JobHarness = { harness: "claude", model: null };

export const HARNESS_FROM = ["label", "picked", "repo", "workspace", "default"] as const;
export type HarnessFrom = (typeof HARNESS_FROM)[number];

/** A choice that leaves `model` out takes it from the first lower layer on the same harness, else the harness's default. */
export interface HarnessChoice {
  harness: HarnessId;
  model?: string | null;
}

export interface HarnessLayer {
  from: HarnessFrom;
  value: HarnessChoice | null;
}

export interface ResolvedHarness extends JobHarness {
  from: HarnessFrom;
}

/** Layers run most specific first: a label or the person's pick, the repo, then the workspace. The first that names a harness wins, and its model travels with it. */
export function resolveHarness(layers: readonly HarnessLayer[]): ResolvedHarness {
  const at = layers.findIndex((l) => l.value !== null);
  const layer = layers[at];
  if (!layer?.value) return { ...DEFAULT_JOB_HARNESS, from: "default" };
  const { harness, model } = layer.value;
  const inherited = () => layers.slice(at + 1).find((l) => l.value?.harness === harness)?.value?.model ?? null;
  return { harness, model: model === undefined ? inherited() : model, from: layer.from };
}

export const offersModel = (harness: HarnessId, model: string | null) => model === null || HARNESSES[harness].models.some((m) => m.id === model);

export const harnessLabel = (harness: string): string => HARNESSES[harness as HarnessId]?.label ?? harness;

export const modelLabel = (model: string): string => Object.values(HARNESSES).flatMap((h) => h.models).find((m) => m.id === model)?.label ?? model;

export const HARNESS_FROM_TEXT: Record<HarnessFrom, string> = { label: "from label", picked: "picked when filed", repo: "from repo default", workspace: "from workspace default", default: "factory default" };

export const harnessLine = ({ harness, model }: JobHarness): string => {
  const spec = HARNESSES[harness];
  return `${spec.label} · ${model === null ? "Default" : (spec.models.find((m) => m.id === model)?.label ?? model)}`;
};

export const API_KEY_LIMITS = { min: 8, max: 512 } as const;

export type ApiKeyCheck = { kind: "ok"; key: string } | { kind: "refused"; reason: string };

const ANTHROPIC_KEY_START = "sk-ant-api";
const KEY_PREFIX: Record<ProviderId, string | null> = { claude: ANTHROPIC_KEY_START, codex: "sk-", cursor: null, grok: "xai-" };

export const SETUP_TOKEN_PATTERN = /^sk-ant-oat\d{2}-[A-Za-z0-9_-]{20,}$/;
const SETUP_TOKEN_START = "sk-ant-oat";

export function checkApiKey(provider: ProviderId, raw: string): ApiKeyCheck {
  const key = raw.trim();
  if (key.length === 0) return { kind: "refused", reason: "Paste a key first." };
  if (/\s/.test(key)) return { kind: "refused", reason: "A key has no spaces or line breaks." };
  if (key.length < API_KEY_LIMITS.min) return { kind: "refused", reason: `A key is at least ${API_KEY_LIMITS.min} characters.` };
  if (key.length > API_KEY_LIMITS.max) return { kind: "refused", reason: `A key is at most ${API_KEY_LIMITS.max} characters.` };
  const prefix = KEY_PREFIX[provider];
  if (provider === "claude" && key.startsWith(SETUP_TOKEN_START)) return { kind: "refused", reason: "That is a subscription token. Save it as a subscription token instead." };
  if (prefix && !key.startsWith(prefix)) return { kind: "refused", reason: `A ${HARNESSES[provider].label} key starts with ${prefix}` };
  return { kind: "ok", key };
}

export const apiKeyHint = (key: string): string => `key ending ${key.slice(-4)}`;

export type SetupTokenCheck = { kind: "ok"; token: string } | { kind: "refused"; reason: string };

export function checkSetupToken(raw: string): SetupTokenCheck {
  const token = raw.trim();
  if (token.length === 0) return { kind: "refused", reason: "Paste a token first." };
  if (/\s/.test(token)) return { kind: "refused", reason: "A token has no spaces or line breaks." };
  if (token.length > API_KEY_LIMITS.max) return { kind: "refused", reason: `A token is at most ${API_KEY_LIMITS.max} characters.` };
  if (token.startsWith(ANTHROPIC_KEY_START)) return { kind: "refused", reason: "That is an Anthropic API key. Save it as an API key, or run claude setup-token for a subscription token." };
  if (!token.startsWith(SETUP_TOKEN_START)) return { kind: "refused", reason: "A subscription token starts with sk-ant-oat01-. Run claude setup-token and paste the token it prints." };
  if (!SETUP_TOKEN_PATTERN.test(token)) return { kind: "refused", reason: "The token is cut short. Copy the whole line that claude setup-token prints." };
  return { kind: "ok", token };
}

export const setupTokenHint = (token: string): string => `token ending ${token.slice(-4)}`;
