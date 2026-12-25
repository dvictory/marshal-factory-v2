import { Buffer, isUtf8 } from "node:buffer";
import { type LlmModel, llmCostNanoUsd, llmModelOf, llmReserveNanoUsd, NO_LLM_USAGE, type TurnId } from "@factory/core";
import { admitLlmCall, type Db, type LlmCallEnd, type LlmRefusal, llmTurnRefusal, type SealingKeys, settleLlmCall, turnOfLlmToken } from "@factory/db";
import { type Metered, meteredMessage, NOTHING_METERED, StreamMeter } from "./meter";
import { LLM_REQUESTS, mediaOf, refusalOf, scanJson } from "./request";

export const LLM_MOUNT = "/api/llm";

const ENDPOINTS = { "/v1/messages": "messages", "/v1/messages/count_tokens": "count_tokens" } as const;
type Endpoint = (typeof ENDPOINTS)[keyof typeof ENDPOINTS];

export interface LlmLimits {
  maxBodyBytes: Readonly<Record<Endpoint, number>>;
  maxJsonItems: number;
  maxJsonDepth: number;
  headersTimeoutMs: number;
  idleTimeoutMs: number;
  totalTimeoutMs: number;
  maxOpenCallsPerTurn: number;
  maxBufferedBytes: number;
  maxBufferedBytesPerTurn: number;
  bodyTimeoutMs: number;
  bodyIdleTimeoutMs: number;
}

const MiB = 1024 * 1024;

export const LLM_LIMITS: LlmLimits = {
  maxBodyBytes: { messages: 15 * MiB, count_tokens: 8 * MiB },
  maxJsonItems: 400_000,
  maxJsonDepth: 64,
  headersTimeoutMs: 120_000,
  idleTimeoutMs: 180_000,
  totalTimeoutMs: 60 * 60_000,
  maxOpenCallsPerTurn: 10,
  maxBufferedBytes: 256 * MiB,
  /** Half the budget, so one turn holding its whole share leaves room for any body another turn may send. */
  maxBufferedBytesPerTurn: 128 * MiB,
  bodyTimeoutMs: 60_000,
  bodyIdleTimeoutMs: 15_000,
};

/**
 * What a body costs this process while it is read, parsed, validated and serialized again (the bytes, the decoded
 * text, the parsed strings, the serialized copy, the bytes sent and fetch's copy of them), above the most measured on
 * Bun 1.4.5 and Node 22 and 24: 6.6 bytes per body byte decoded byte by byte, 10.6 decoded as UTF-8 text, where a
 * character above U+00FF makes every string two bytes per character, and up to 110 bytes per item.
 */
const MEMORY_PER_BODY_BYTE = { bytes: 8, text: 12 } as const;
const MEMORY_PER_JSON_ITEM = 160;

export interface OpenCalls {
  perTurn: Map<TurnId, { calls: number; bufferedBytes: number }>;
  bufferedBytes: number;
}

export const noOpenCalls = (): OpenCalls => ({ perTurn: new Map(), bufferedBytes: 0 });

export interface LlmProxyDeps {
  db: Db;
  key: SealingKeys;
  /** Null when the host has none, so only harnesses with their own connection can run. */
  anthropicKey: string | null;
  upstream: string;
  fetch: typeof fetch;
  limits: LlmLimits;
  clock: () => Date;
  newId: () => string;
  log: (msg: string, fields?: Record<string, unknown>) => void;
  openCalls: OpenCalls;
}

/** The betas claude-agent-acp 0.110.1 (Claude Code 2.1.330) sends, measured; its title call adds structured outputs. A CLI bump that adds one fails loudly. */
const MESSAGES_BETAS = [
  "claude-code-20250219",
  "interleaved-thinking-2025-05-14",
  "context-management-2025-06-27",
  "per-turn-control-2026-07-01",
  "mid-conversation-tool-changes-2026-07-01",
  "thinking-token-count-2026-05-13",
  "advanced-tool-use-2025-11-20",
  "effort-2025-11-24",
  "thinking-display-updates-2026-08-18",
  "structured-outputs-2025-12-15",
];

/** The SDK's `countTokens` adds the beta that opted into the endpoint before it was GA; it changes nothing on a free endpoint. */
const BETAS: Readonly<Record<Endpoint, ReadonlySet<string>>> = {
  messages: new Set(MESSAGES_BETAS),
  count_tokens: new Set([...MESSAGES_BETAS, "token-counting-2024-11-01"]),
};

const ANTHROPIC_VERSION = "2023-06-01";

const FORWARDED_REQUEST_HEADERS = [
  "accept",
  "anthropic-beta",
  "anthropic-version",
  "content-type",
  "user-agent",
  "x-app",
  "x-claude-code-session-id",
  "x-stainless-arch",
  "x-stainless-lang",
  "x-stainless-os",
  "x-stainless-package-version",
  "x-stainless-retry-count",
  "x-stainless-runtime",
  "x-stainless-runtime-version",
  "x-stainless-timeout",
];
const RETURNED_RESPONSE_HEADERS = ["content-type", "request-id", "retry-after", "retry-after-ms", "x-should-retry"];

const MAX_ERROR_BODY_BYTES = 1024 * 1024;

type ErrorType =
  | "invalid_request_error"
  | "authentication_error"
  | "permission_error"
  | "not_found_error"
  | "request_too_large"
  | "rate_limit_error"
  | "api_error"
  | "timeout_error";

const anthropicError = (status: number, type: ErrorType, message: string) => Response.json({ type: "error", error: { type, message } }, { status });
const invalid = (message: string) => anthropicError(400, "invalid_request_error", message);

/** Measured with the pinned CLI: it retries a 401 for minutes, but stops at once on a 403. */
const REFUSALS: { readonly [R in LlmRefusal]: () => Response } = {
  unknown_turn: () => anthropicError(403, "permission_error", "this token's turn is unknown"),
  not_running: () => anthropicError(403, "permission_error", "this token's turn is not running"),
  expired: () => anthropicError(403, "permission_error", "this token's turn is past its deadline"),
};

/** The worker reads this answer to `/api/hello` as "no server key" (`serverKeySet` in apps/workflows). */
const noServerKey = () => anthropicError(403, "permission_error", "Claude Code is not connected and the factory has no server key. Connect it under Settings, Harnesses.");

export async function handleLlm(request: Request, deps: LlmProxyDeps): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname.startsWith(`${LLM_MOUNT}/`) ? url.pathname.slice(LLM_MOUNT.length) : url.pathname;
  const { anthropicKey } = deps;
  if (!anthropicKey) return noServerKey();
  if (path === "/api/hello" && (request.method === "HEAD" || request.method === "GET")) return new Response(null, { status: 200 });
  const endpoint: Endpoint | undefined = request.method === "POST" ? ENDPOINTS[path as keyof typeof ENDPOINTS] : undefined;
  if (!endpoint) return anthropicError(404, "not_found_error", `the factory's model proxy does not serve ${request.method} ${path}`);

  const turn = turnOfLlmToken(deps.key, credentialOf(request.headers) ?? "");
  if (!turn) return anthropicError(401, "authentication_error", "a turn token is required");

  const version = request.headers.get("anthropic-version");
  if (version !== null && version !== ANTHROPIC_VERSION) return invalid(`anthropic-version ${version} is not allowed`);
  const beta = betasOf(request.headers).find((b) => !BETAS[endpoint].has(b));
  if (beta) return invalid(`the beta ${beta} is not allowed`);

  const early = await llmTurnRefusal(deps.db, { turn, now: deps.clock() });
  if (early) return refusal(deps, turn, early);
  const slot = openSlot(deps.openCalls, turn, deps.limits);
  if (!slot) return anthropicError(429, "rate_limit_error", `a turn may hold ${deps.limits.maxOpenCallsPerTurn} model calls open at once`);
  let forwarded = false;
  try {
    const read = await readRequest(request, endpoint, deps.limits, slot);
    if (read.kind === "refused") return read.response;
    const { call, body } = read;
    const id = deps.newId();
    const reserveNanoUsd = endpoint === "messages" ? llmReserveNanoUsd(call.model, { bodyBytes: body.byteLength, maxTokens: call.maxTokens, fast: call.fast, ...call.media }) : 0;
    const admission = await admitLlmCall(deps.db, { id, turn, endpoint, model: call.model, reserveNanoUsd, now: deps.clock() });
    if (admission.kind === "refused") return refusal(deps, turn, admission.reason);
    forwarded = true;
    return await forward(request, { ...deps, anthropicKey }, { id, turn, model: call.model, endpoint, path, fast: call.fast, reserveNanoUsd }, body, slot);
  } finally {
    if (!forwarded) slot.release();
  }
}

type Read =
  | { kind: "refused"; response: Response }
  | { kind: "read"; call: { model: LlmModel; maxTokens: number; fast: boolean; media: { images: number; documents: number } }; body: Uint8Array<ArrayBuffer> };

/**
 * Only the validated object, serialized again, goes to Anthropic, so duplicate keys, a BOM, invalid UTF-8 or a lone
 * surrogate can't make Anthropic read something the checks did not.
 */
async function readRequest(request: Request, endpoint: Endpoint, limits: LlmLimits, slot: Slot): Promise<Read> {
  const refused = (response: Response): Read => ({ kind: "refused", response });
  const maxBytes = limits.maxBodyBytes[endpoint];
  const received = await readCapped(request.body, maxBytes, {
    declared: request.headers.get("content-length"),
    hold: (n) => slot.hold(n * MEMORY_PER_BODY_BYTE.bytes),
    within: { totalMs: limits.bodyTimeoutMs, idleMs: limits.bodyIdleTimeoutMs },
  });
  if (received.kind === "timed_out") return refused(anthropicError(408, "timeout_error", `the request body did not arrive within ${limits.bodyTimeoutMs / 1_000} s, or paused for ${limits.bodyIdleTimeoutMs / 1_000} s`));
  if (received.kind === "over" && slot.refused) return refused(bufferRefusal(slot.refused));
  if (received.kind === "over") return refused(anthropicError(413, "request_too_large", `${endpoint} request bodies are capped at ${maxBytes} bytes`));
  let bytes: Uint8Array<ArrayBuffer> | null = received.bytes;
  if (!isUtf8(bytes)) return refused(invalid("the body is not UTF-8 JSON"));
  const scan = scanJson(bytes, { maxItems: limits.maxJsonItems, maxDepth: limits.maxJsonDepth });
  if (scan.kind === "too_deep") return refused(anthropicError(413, "request_too_large", `JSON nesting is capped at ${limits.maxJsonDepth} levels`));
  if (scan.kind === "too_many_items") return refused(anthropicError(413, "request_too_large", `a request may hold at most ${limits.maxJsonItems} JSON containers, elements and members`));
  const asText = scan.escapesAboveAscii ? bytes.byteLength * (MEMORY_PER_BODY_BYTE.text - MEMORY_PER_BODY_BYTE.bytes) : 0;
  const held = slot.hold(scan.items * MEMORY_PER_JSON_ITEM + asText);
  if (held !== "held") return refused(bufferRefusal(held));

  const encoding: BodyEncoding = scan.escapesAboveAscii ? "utf8" : "latin1";
  let text: string | null = decode(withoutBom(bytes), encoding);
  bytes = null;
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return refused(invalid("the body is not UTF-8 JSON"));
  } finally {
    text = null;
  }
  const schema = LLM_REQUESTS[endpoint];
  if (!schema.validate(json)) return refused(invalid(refusalOf(schema, json).slice(0, 500)));
  const model = llmModelOf(json.model);
  if (!model) return refused(invalid(`the model ${json.model.slice(0, 100)} is not allowed`));
  const call = { model, maxTokens: json.max_tokens ?? 0, fast: json.speed === "fast", media: mediaOf(json) };
  let serialized: string | null = JSON.stringify(json);
  json = null;
  const body = Buffer.from(serialized, encoding);
  serialized = null;
  return { kind: "read", call, body };
}

type BodyEncoding = "latin1" | "utf8";

const decode = (bytes: Uint8Array, encoding: BodyEncoding) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString(encoding);

const withoutBom = (bytes: Uint8Array) => (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? bytes.subarray(3) : bytes);

const bufferRefusal = (held: Exclude<Hold, "held">) =>
  held === "over_turn_share"
    ? anthropicError(413, "request_too_large", "this request needs more memory than the model proxy buffers for one turn")
    : anthropicError(429, "rate_limit_error", "the model proxy is buffering as many request bytes as it may; retry shortly");

function refusal(deps: LlmProxyDeps, turn: TurnId, reason: LlmRefusal): Response {
  deps.log("llm call refused", { turn, reason });
  return REFUSALS[reason]();
}

type Hold = "held" | "over_turn_share" | "busy";

interface Slot {
  hold: (bytes: number) => Hold;
  readonly refused: Exclude<Hold, "held"> | null;
  releaseBody: () => void;
  release: () => void;
}

function openSlot(open: OpenCalls, turn: TurnId, limits: LlmLimits): Slot | null {
  const mine = open.perTurn.get(turn) ?? { calls: 0, bufferedBytes: 0 };
  if (mine.calls >= limits.maxOpenCallsPerTurn) return null;
  mine.calls += 1;
  open.perTurn.set(turn, mine);
  const share = Math.min(limits.maxBufferedBytesPerTurn, limits.maxBufferedBytes);
  let held = 0;
  let refused: Slot["refused"] = null;
  let released = false;
  const releaseBody = () => {
    open.bufferedBytes -= held;
    mine.bufferedBytes -= held;
    held = 0;
  };
  return {
    get refused() {
      return refused;
    },
    hold: (bytes) => {
      if (held + bytes > share) refused = "over_turn_share";
      else if (mine.bufferedBytes + bytes > share || open.bufferedBytes + bytes > limits.maxBufferedBytes) refused = "busy";
      else {
        held += bytes;
        mine.bufferedBytes += bytes;
        open.bufferedBytes += bytes;
        return "held";
      }
      return refused;
    },
    releaseBody,
    release: () => {
      if (released) return;
      released = true;
      releaseBody();
      mine.calls -= 1;
      if (mine.calls === 0) open.perTurn.delete(turn);
    },
  };
}

interface Call {
  id: string;
  turn: TurnId;
  model: LlmModel;
  endpoint: Endpoint;
  path: string;
  fast: boolean;
  reserveNanoUsd: number;
}

function billedNanoUsd(call: Call, end: LlmCallEnd, metered: Metered): number {
  if (call.endpoint !== "messages" || end === "upstream_status") return 0;
  const reported = metered.model === null ? null : llmModelOf(metered.model);
  const usage = metered.usage ?? NO_LLM_USAGE;
  const priced = { ...usage, fast: usage.fast || call.fast };
  const measured = Math.max(llmCostNanoUsd(call.model, priced), reported ? llmCostNanoUsd(reported, priced) : 0);
  const ranToItsReportedEnd = end === "complete" && metered.sawFinalUsage && reported !== null;
  return ranToItsReportedEnd ? measured : Math.max(call.reserveNanoUsd, measured);
}

async function forward(request: Request, deps: LlmProxyDeps & { anthropicKey: string }, call: Call, body: Uint8Array<ArrayBuffer>, slot: Slot): Promise<Response> {
  const abort = new AbortController();
  let ended: LlmCallEnd | null = null;
  const stop = (end: LlmCallEnd) => {
    ended ??= end;
    abort.abort();
  };
  const onClientGone = () => stop("client_gone");
  request.signal.addEventListener("abort", onClientGone);
  if (request.signal.aborted) onClientGone();
  const total = setTimeout(() => stop("timeout"), deps.limits.totalTimeoutMs);
  let settled = false;
  const settle = (end: LlmCallEnd, metered: Metered, upstreamStatus: number | null) => {
    if (settled) return;
    settled = true;
    clearTimeout(total);
    request.signal.removeEventListener("abort", onClientGone);
    slot.release();
    if (metered.model !== null && llmModelOf(metered.model) !== call.model) deps.log("llm answered with another model", { call: call.id, turn: call.turn, asked: call.model, answered: metered.model });
    const costNanoUsd = billedNanoUsd(call, end, metered);
    settleLlmCall(deps.db, call.id, { usage: metered.usage, costNanoUsd, end, upstreamStatus, now: deps.clock() }).catch((error: unknown) =>
      deps.log("llm call settle failed; the call stays at its reserve", { call: call.id, turn: call.turn, error: String(error) }),
    );
  };

  const headersTimer = setTimeout(() => stop("timeout"), deps.limits.headersTimeoutMs);
  let upstream: Response;
  try {
    upstream = await deps.fetch(`${deps.upstream}${call.path}${new URL(request.url).searchParams.get("beta") === "true" ? "?beta=true" : ""}`, {
      method: "POST",
      headers: upstreamHeaders(request.headers, deps.anthropicKey),
      body,
      signal: abort.signal,
      redirect: "manual",
    });
  } catch (error) {
    settle(ended ?? "upstream_error", NOTHING_METERED, null);
    deps.log("llm upstream failed", { call: call.id, turn: call.turn, end: ended ?? "upstream_error", error: String(error) });
    return ended === "timeout" ? anthropicError(504, "timeout_error", "Anthropic did not answer in time") : anthropicError(502, "api_error", "Anthropic could not be reached");
  } finally {
    clearTimeout(headersTimer);
    slot.releaseBody();
  }

  const headers = downstreamHeaders(upstream.headers);
  if (!upstream.ok) {
    const text = await readCapped(upstream.body, MAX_ERROR_BODY_BYTES)
      .then(bytesOf)
      .catch(() => null);
    settle("upstream_status", NOTHING_METERED, upstream.status);
    return new Response(text, { status: upstream.status, headers });
  }
  if (!(upstream.headers.get("content-type") ?? "").includes("text/event-stream")) {
    const bytes = await readCapped(upstream.body, deps.limits.maxBodyBytes.messages)
      .then(bytesOf)
      .catch(() => null);
    settle(bytes ? "complete" : (ended ?? "upstream_error"), bytes ? meteredMessage(new TextDecoder().decode(bytes)) : NOTHING_METERED, upstream.status);
    return bytes ? new Response(bytes, { status: upstream.status, headers }) : anthropicError(502, "api_error", "the Anthropic response was cut off or too large");
  }
  const meter = new StreamMeter();
  return new Response(meteredBody(upstream.body, meter, abort.signal, deps.limits.idleTimeoutMs, stop, () => ended, (end) => settle(end, meter.metered, upstream.status)), { status: upstream.status, headers });
}

function meteredBody(
  body: ReadableStream<Uint8Array> | null,
  meter: StreamMeter,
  aborted: AbortSignal,
  idleMs: number,
  stop: (end: LlmCallEnd) => void,
  endedBy: () => LlmCallEnd | null,
  settle: (end: LlmCallEnd) => void,
): ReadableStream<Uint8Array> {
  const reader = body?.getReader();
  let idle: ReturnType<typeof setTimeout> | undefined;
  const onAbort = () => {
    clearTimeout(idle);
    settle(endedBy() ?? "client_gone");
    void reader?.cancel().catch(() => {});
  };
  const arm = () => {
    clearTimeout(idle);
    idle = setTimeout(() => stop("timeout"), idleMs);
  };
  if (aborted.aborted) onAbort();
  else {
    aborted.addEventListener("abort", onAbort, { once: true });
    arm();
  }
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const chunk = reader ? await reader.read() : { done: true as const, value: undefined };
          if (chunk.done) {
            clearTimeout(idle);
            const cut = endedBy();
            settle(cut ?? "complete");
            if (cut) controller.error(new Error(`the call to Anthropic ended early: ${cut}`));
            else controller.close();
            return;
          }
          arm();
          meter.feed(chunk.value);
          controller.enqueue(chunk.value);
        } catch (error) {
          clearTimeout(idle);
          settle(endedBy() ?? "upstream_error");
          controller.error(error);
        }
      },
      cancel() {
        stop("client_gone");
      },
    },
    { highWaterMark: 0 },
  );
}

function credentialOf(headers: Headers): string | null {
  const bearer = /^Bearer\s+(\S+)$/i.exec(headers.get("authorization") ?? "")?.[1];
  return bearer ?? headers.get("x-api-key");
}

const betasOf = (headers: Headers) =>
  (headers.get("anthropic-beta") ?? "")
    .split(",")
    .map((b) => b.trim())
    .filter(Boolean);

function upstreamHeaders(incoming: Headers, anthropicKey: string): Headers {
  const headers = new Headers();
  for (const name of FORWARDED_REQUEST_HEADERS) {
    const value = incoming.get(name);
    if (value !== null) headers.set(name, value);
  }
  headers.set("x-api-key", anthropicKey);
  headers.set("accept-encoding", "identity");
  if (!headers.has("anthropic-version")) headers.set("anthropic-version", ANTHROPIC_VERSION);
  return headers;
}

function downstreamHeaders(upstream: Headers): Headers {
  const headers = new Headers();
  for (const name of RETURNED_RESPONSE_HEADERS) {
    const value = upstream.get(name);
    if (value !== null) headers.set(name, value);
  }
  return headers;
}

type Capped = { kind: "read"; bytes: Uint8Array<ArrayBuffer> } | { kind: "over" } | { kind: "timed_out" };

const bytesOf = (capped: Capped) => (capped.kind === "read" ? capped.bytes : null);

interface CapOptions {
  declared?: string | null;
  hold?: (bytes: number) => Hold;
  /** A deadline for the whole body and for each pause in it, so a trickled body can't hold its charge. */
  within?: { totalMs: number; idleMs: number };
}

async function readCapped(body: ReadableStream<Uint8Array> | null, max: number, { declared, hold = () => "held", within }: CapOptions = {}): Promise<Capped> {
  if (declared && Number(declared) > max) return { kind: "over" };
  if (!body) return { kind: "read", bytes: new Uint8Array() };
  const reader = body.getReader();
  const endsAt = within ? Date.now() + within.totalMs : Infinity;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const next = within ? await readWithin(reader, Math.min(within.idleMs, endsAt - Date.now())) : await reader.read();
    if (next === "timed_out") {
      await reader.cancel().catch(() => {});
      return { kind: "timed_out" };
    }
    if (next.done) break;
    size += next.value.byteLength;
    if (size > max || hold(next.value.byteLength) !== "held") {
      await reader.cancel().catch(() => {});
      return { kind: "over" };
    }
    chunks.push(next.value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return { kind: "read", bytes: out };
}

async function readWithin(reader: ReadableStreamDefaultReader<Uint8Array>, ms: number): Promise<Awaited<ReturnType<typeof reader.read>> | "timed_out"> {
  if (ms <= 0) return "timed_out";
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timed_out">((resolve) => (timer = setTimeout(() => resolve("timed_out"), ms)));
  try {
    return await Promise.race([reader.read(), timeout]);
  } finally {
    clearTimeout(timer);
  }
}
