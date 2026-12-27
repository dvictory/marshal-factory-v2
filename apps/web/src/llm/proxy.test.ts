import { llmCostNanoUsd, llmReserveNanoUsd, NO_LLM_USAGE, RepoFullName, SandboxId, SnapshotId, TurnId } from "@factory/core";
import { claimJob, closeLlmAccess, createDatabase, type Database, llmTurnToken, loadTurnProgress, recordTurnFact, schema, sealingKeysFrom, seedRepo, type TurnFact } from "@factory/db";
import { migrate } from "@factory/db/migrate";
import { describeDb, freshDatabase, type TestDatabase, NO_LIMIT, started } from "@factory/testing";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { randomBytes, randomUUID } from "node:crypto";
import { CLI_MAIN_CALL } from "./fixtures/cli-requests";
import type { Probe, ProbeCall, ProbeResult } from "./fixtures/memory-probe";
import { handleLlm, LLM_LIMITS, type LlmProxyDeps, noOpenCalls } from "./proxy";

const ENCRYPTION_KEY = randomBytes(32).toString("base64");
const key = sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: ENCRYPTION_KEY });
const REAL_KEY = "sk-ant-real-key-for-tests";
const BETAS = "claude-code-20250219,interleaved-thinking-2025-05-14,context-management-2025-06-27";

const sse = (events: [string, unknown][]) => events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join("");
const START_USAGE = { input_tokens: 1_000, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 20_000 };
const messageStart = (model: string) => ["message_start", { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model, content: [], usage: START_USAGE } }] as [string, unknown];
const STREAM = sse([
  messageStart("claude-opus-5-5"),
  ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
  ["ping", { type: "ping" }],
  ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: 'a "message_delta" in the text is not usage' } }],
  ["content_block_stop", { type: "content_block_stop", index: 0 }],
  ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 500 } }],
  ["message_stop", { type: "message_stop" }],
]);
const STREAM_USAGE = { ...NO_LLM_USAGE, input: 1_000, cacheRead: 20_000, output: 500 };

function chunked(text: string, size: number): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  let at = 0;
  return new ReadableStream({
    pull(controller) {
      if (at >= bytes.length) return controller.close();
      controller.enqueue(bytes.slice(at, at + size));
      at += size;
    },
  });
}

interface Seen {
  url: string;
  headers: Headers;
  body: string;
  signal: AbortSignal;
}

function fakeAnthropic(...responses: ((signal: AbortSignal) => Response | Promise<Response>)[]) {
  const seen: Seen[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    seen.push({ url, headers: new Headers(init.headers), body: new TextDecoder().decode(init.body as Uint8Array), signal: init.signal as AbortSignal });
    const next = responses.shift();
    if (!next) throw new Error("the fake upstream has no response left");
    return next(init.signal as AbortSignal);
  }) as unknown as typeof globalThis.fetch;
  return { fetch, seen };
}

const neverAnswers = (signal: AbortSignal) =>
  new Promise<Response>((_, reject) => {
    const aborted = () => reject(new DOMException("aborted", "AbortError"));
    if (signal.aborted) aborted();
    signal.addEventListener("abort", aborted);
  });

const streamed = (text = STREAM, size = 7) => () => new Response(chunked(text, size), { headers: { "content-type": "text/event-stream", "request-id": "req_up" } });

describeDb("the LLM proxy", () => {
  let database: TestDatabase;
  let pg: Database;

  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 6);
    await seedRepo(pg.db, RepoFullName.parse("acme/web"));
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  const sandboxId = SandboxId.parse("sbx-proxy1");
  const deadline = new Date(Date.now() + 3 * 3_600_000);
  async function runningTurn(): Promise<TurnId> {
    const { turn } = await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Create hello.txt", repo: RepoFullName.parse("acme/web"), claimedBy: "owner" }, NO_LIMIT).then(started);
    for (const fact of [
      { kind: "sandbox_reserved", name: "fx-proxy", recipeHash: null, baseBranch: "main" },
      { kind: "sandbox_attached", name: "fx-proxy", sandboxId, snapshotId: SnapshotId.parse("snp-proxy1"), credential: "proxy" },
      { kind: "workspace_prepared", path: "/workspace/proxy", baseSha: "d".repeat(40), mode: "scratch" },
      { kind: "turn_started", runId: "trn-proxy", sandboxId, deadline, credential: "proxy" },
    ] satisfies TurnFact[])
      await recordTurnFact(pg.db, await loadTurnProgress(pg.db, turn), fact);
    return turn;
  }
  const endTurn = async (turn: TurnId) => recordTurnFact(pg.db, await loadTurnProgress(pg.db, turn), { kind: "turn_ended", outcome: "done", lastSeq: 0, costUsd: null });

  const deps = (upstream: ReturnType<typeof fakeAnthropic>, over: Partial<LlmProxyDeps> = {}): LlmProxyDeps => ({
    db: pg.db,
    key,
    anthropicKey: REAL_KEY,
    upstream: "https://anthropic.test",
    fetch: upstream.fetch,
    limits: LLM_LIMITS,
    clock: () => new Date(),
    newId: randomUUID,
    log: () => {},
    openCalls: noOpenCalls(),
    ...over,
  });

  const DEFAULT_BODY = { model: "claude-opus-5-5" as const, max_tokens: 128_000, stream: true, messages: [{ role: "user", content: "hi" }] };
  const reserveOf = (body: { model: "claude-opus-5-5" | "claude-haiku-4-5"; max_tokens: number } = DEFAULT_BODY) =>
    llmReserveNanoUsd(body.model, { bodyBytes: new TextEncoder().encode(JSON.stringify(body)).byteLength, maxTokens: body.max_tokens, fast: false, images: 0, documents: 0 });
  const message = (token: string, body: unknown = DEFAULT_BODY, headers: HeadersInit = {}, signal?: AbortSignal) =>
    new Request("https://factory.test/api/llm/v1/messages?beta=true", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "anthropic-version": "2023-06-01", "anthropic-beta": BETAS, "content-type": "application/json", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
      signal: signal ?? null,
    });
  const callsOf = (turn: TurnId) => pg.db.select().from(schema.llmCalls).where(eq(schema.llmCalls.turnId, turn));
  async function settledCallsOf(turn: TurnId) {
    for (;;) {
      const calls = await callsOf(turn);
      if (calls.every((c) => c.settledAt)) return calls;
      await Bun.sleep(10);
    }
  }

  test("forwards a streamed call with the real key instead of the turn token, and records its usage exactly once", async () => {
    const turn = await runningTurn();
    const token = llmTurnToken(key, turn);
    const upstream = fakeAnthropic(streamed());
    const request = message(token, undefined, { "x-api-key": token, cookie: "session=1", "x-forwarded-for": "10.0.0.1" });
    const sent = await request.clone().text();

    const response = await handleLlm(request, deps(upstream));
    expect(response.status).toBe(200);
    expect(await response.text(), "the client gets Anthropic's bytes unchanged").toBe(STREAM);
    expect(response.headers.get("request-id")).toBe("req_up");

    const [forwarded] = upstream.seen;
    expect(forwarded?.url).toBe("https://anthropic.test/v1/messages?beta=true");
    expect(forwarded?.headers.get("x-api-key")).toBe(REAL_KEY);
    expect(forwarded?.headers.get("authorization")).toBeNull();
    expect([...(forwarded?.headers.keys() ?? [])].sort()).toEqual(["accept-encoding", "anthropic-beta", "anthropic-version", "content-type", "x-api-key"]);
    expect(JSON.parse(forwarded!.body)).toEqual(JSON.parse(sent));
    expect([...(forwarded?.headers.values() ?? [])].join(" ")).not.toContain(token);

    expect(await closeLlmAccess(pg.db, turn, { settleMs: 2_000, pollMs: 10 })).toBe(llmCostNanoUsd("claude-opus-5-5", STREAM_USAGE) / 1e9);
    const calls = await callsOf(turn);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ end: "complete", upstreamStatus: 200, usage: STREAM_USAGE, costNanoUsd: llmCostNanoUsd("claude-opus-5-5", STREAM_USAGE) });
  });

  test.each([1, 3, 64, 4096])("meters the same usage whatever the chunk size (%p bytes)", async (size) => {
    const turn = await runningTurn();
    const response = await handleLlm(message(llmTurnToken(key, turn)), deps(fakeAnthropic(streamed(STREAM, size))));
    await response.text();
    expect(await closeLlmAccess(pg.db, turn, { settleMs: 2_000, pollMs: 10 })).toBe(llmCostNanoUsd("claude-opus-5-5", STREAM_USAGE) / 1e9);
  });

  test("meters a non-streaming call from its JSON body", async () => {
    const turn = await runningTurn();
    const usage = { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
    const upstream = fakeAnthropic(() => Response.json({ id: "msg_2", type: "message", model: "claude-haiku-4-5-20251001", content: [], usage }));
    const response = await handleLlm(message(llmTurnToken(key, turn), { model: "claude-haiku-4-5-20251001", max_tokens: 100, messages: [] }), deps(upstream));
    expect((await response.json()).id).toBe("msg_2");
    expect(await closeLlmAccess(pg.db, turn, { settleMs: 2_000, pollMs: 10 })).toBe(llmCostNanoUsd("claude-haiku-4-5", { ...NO_LLM_USAGE, input: 10, output: 20 }) / 1e9);
  });

  test("a fast-mode request bills at the fast rate even when the usage doesn't report its speed", async () => {
    const turn = await runningTurn();
    const body = { model: "claude-opus-5-5", max_tokens: 1_000, stream: true, speed: "fast", messages: [] };
    await (await handleLlm(message(llmTurnToken(key, turn), body), deps(fakeAnthropic(streamed())))).text();
    expect(await closeLlmAccess(pg.db, turn, { settleMs: 2_000, pollMs: 10 })).toBe(llmCostNanoUsd("claude-opus-5-5", { ...STREAM_USAGE, fast: true }) / 1e9);
  });

  test("a call Anthropic ran in one geography, as a workspace default can make it, bills 1.1x", async () => {
    const turn = await runningTurn();
    const usage = { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, inference_geo: "us" };
    const upstream = fakeAnthropic(() => Response.json({ id: "msg_3", type: "message", model: "claude-opus-5-5", content: [], usage }));
    await (await handleLlm(message(llmTurnToken(key, turn), { model: "claude-opus-5-5", max_tokens: 100, messages: [] }), deps(upstream))).text();
    const list = llmCostNanoUsd("claude-opus-5-5", { ...NO_LLM_USAGE, input: 10, output: 20 });
    expect(await closeLlmAccess(pg.db, turn, { settleMs: 2_000, pollMs: 10 })).toBe((list * 11) / 10 / 1e9);
  });

  describe("refuses a token whose turn can't spend, without calling Anthropic", () => {
    test("a turn that has ended: recording turn.ended revoked its token (403, which the CLI does not retry)", async () => {
      const turn = await runningTurn();
      await endTurn(turn);
      const upstream = fakeAnthropic();
      const response = await handleLlm(message(llmTurnToken(key, turn)), deps(upstream));
      expect([response.status, (await response.json()).error.type]).toEqual([403, "permission_error"]);
      expect(upstream.seen).toEqual([]);
    });

    test("a turn past its deadline plus grace", async () => {
      const turn = await runningTurn();
      const upstream = fakeAnthropic();
      const response = await handleLlm(message(llmTurnToken(key, turn)), deps(upstream, { clock: () => new Date(deadline.getTime() + 3 * 60_000) }));
      expect(response.status).toBe(403);
      expect(upstream.seen).toEqual([]);
    });

    test("another turn's token with this turn's id swapped in, a token from another key, the real key, and no token", async () => {
      const turn = await runningTurn();
      const other = await runningTurn();
      const [version, , mac] = llmTurnToken(key, other).split(".");
      const forged = `${version}.${Buffer.from(turn).toString("base64url")}.${mac}`;
      const foreign = llmTurnToken(sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: randomBytes(32).toString("base64") }), turn);
      const upstream = fakeAnthropic();
      for (const token of [forged, foreign, REAL_KEY, ""]) expect((await handleLlm(message(token), deps(upstream))).status).toBe(401);
      expect(upstream.seen).toEqual([]);
    });

  });

  test("a client that goes away mid-stream aborts the upstream call, and the call is billed its reserve, since Anthropic bills output the proxy never saw", async () => {
    const turn = await runningTurn();
    let pulls = 0;
    const endless = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            pulls += 1;
            controller.enqueue(new TextEncoder().encode(pulls === 1 ? sse([messageStart("claude-opus-5-5")]) : sse([["ping", { type: "ping" }]])));
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    const upstream = fakeAnthropic(endless);
    const response = await handleLlm(message(llmTurnToken(key, turn)), deps(upstream));
    const reader = response.body!.getReader();
    await reader.read();
    await reader.read();
    expect(pulls, "upstream is read only as fast as the client reads").toBeLessThanOrEqual(3);
    await reader.cancel();

    expect(upstream.seen[0]?.signal.aborted).toBe(true);
    await closeLlmAccess(pg.db, turn, { settleMs: 2_000, pollMs: 10 });
    const [call] = await callsOf(turn);
    expect(call).toMatchObject({ end: "client_gone", usage: { ...NO_LLM_USAGE, input: 1_000, cacheRead: 20_000, output: 1 }, costNanoUsd: reserveOf() });
  });

  test("a stream that ends without its final usage is billed its reserve", async () => {
    const turn = await runningTurn();
    const noDelta = sse([messageStart("claude-opus-5-5"), ["message_stop", { type: "message_stop" }]]);
    await (await handleLlm(message(llmTurnToken(key, turn)), deps(fakeAnthropic(streamed(noDelta))))).text();
    const [call] = await settledCallsOf(turn);
    expect(call).toMatchObject({ end: "complete", costNanoUsd: reserveOf() });
  });

  test.each([
    ["Anthropic does not answer before the headers timeout", "timeout", { limits: { ...LLM_LIMITS, headersTimeoutMs: 50 } }, (): AbortSignal | undefined => undefined],
    ["the client goes away while it waits", "client_gone", {}, (): AbortSignal | undefined => AbortSignal.timeout(50)],
    ["the client was gone before the call was forwarded", "client_gone", {}, (): AbortSignal | undefined => AbortSignal.abort()],
  ] as const)("a non-streaming call cut before its JSON body arrives is billed its reserve: %s", async (_, end, over, signal) => {
    const turn = await runningTurn();
    const body = { model: "claude-opus-5-5" as const, max_tokens: 64_000, messages: [] };
    const response = await handleLlm(message(llmTurnToken(key, turn), body, {}, signal()), deps(fakeAnthropic(neverAnswers), over));
    expect(response.status).toBeGreaterThanOrEqual(500);
    const [call] = await settledCallsOf(turn);
    expect(call).toMatchObject({ end, usage: null, costNanoUsd: reserveOf(body) });
  });

  test("a call that bills above its reserve counts in full, and a turn far past $30 still gets its next call forwarded and recorded", async () => {
    const turn = await runningTurn();
    const token = llmTurnToken(key, turn);
    const body = { model: "claude-opus-5-5" as const, max_tokens: 10, messages: [] };
    const usage = { input_tokens: 400_000, output_tokens: 2_000_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
    const billed = llmCostNanoUsd("claude-opus-5-5", { ...NO_LLM_USAGE, input: 400_000, output: 2_000_000 });
    expect(billed).toBeGreaterThan(reserveOf(body));
    expect(billed, "one call alone spends far past the old $30 turn cap").toBeGreaterThan(30e9);
    const upstream = fakeAnthropic(...Array.from({ length: 2 }, () => () => Response.json({ id: "msg_3", type: "message", model: "claude-opus-5-5", content: [], usage })));
    expect((await handleLlm(message(token, body), deps(upstream))).status).toBe(200);
    expect((await handleLlm(message(token, body), deps(upstream))).status).toBe(200);
    expect(upstream.seen).toHaveLength(2);
    expect((await settledCallsOf(turn)).map((call) => call.costNanoUsd)).toEqual([billed, billed]);
  });

  test.each([
    ["a stream", true],
    ["a JSON body", false],
  ])("a call Anthropic answers with a pricier model than asked for, in %s, bills at the pricier model", async (_, stream) => {
    const turn = await runningTurn();
    const body = { model: "claude-haiku-4-5", max_tokens: 1_000, stream, messages: [] };
    const jsonUsage = { input_tokens: 1_000, output_tokens: 500, cache_read_input_tokens: 20_000, cache_creation_input_tokens: 0 };
    const answer = stream ? streamed() : () => Response.json({ id: "msg_4", type: "message", model: "claude-opus-5-5", content: [], usage: jsonUsage });
    await (await handleLlm(message(llmTurnToken(key, turn), body), deps(fakeAnthropic(answer)))).text();
    expect((await settledCallsOf(turn))[0]?.costNanoUsd).toBe(llmCostNanoUsd("claude-opus-5-5", STREAM_USAGE));
  });

  test("an upstream that goes quiet past the idle timeout is aborted and the call settles as timed out", async () => {
    const turn = await runningTurn();
    const stalled = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(sse([messageStart("claude-opus-5-5")])));
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    const upstream = fakeAnthropic(stalled);
    const response = await handleLlm(message(llmTurnToken(key, turn)), deps(upstream, { limits: { ...LLM_LIMITS, idleTimeoutMs: 50 } }));
    await expect(response.text()).rejects.toThrow();
    expect(upstream.seen[0]?.signal.aborted).toBe(true);
    await closeLlmAccess(pg.db, turn, { settleMs: 2_000, pollMs: 10 });
    expect((await callsOf(turn))[0]).toMatchObject({ end: "timeout", usage: { input: 1_000 } });
  });

  test("an Anthropic error passes through with its status and costs nothing", async () => {
    const turn = await runningTurn();
    const upstream = fakeAnthropic(() => Response.json({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } }, { status: 529, headers: { "x-should-retry": "true" } }));
    const response = await handleLlm(message(llmTurnToken(key, turn)), deps(upstream));
    expect([response.status, response.headers.get("x-should-retry"), (await response.json()).error.type]).toEqual([529, "true", "overloaded_error"]);
    expect(await closeLlmAccess(pg.db, turn, { settleMs: 2_000, pollMs: 10 })).toBe(0);
  });

  describe("passes only what was measured", () => {
    test.each([
      ["an unknown endpoint", new Request("https://factory.test/api/llm/v1/files", { method: "POST" }), 404],
      ["a GET of messages", new Request("https://factory.test/api/llm/v1/messages"), 404],
    ])("%s is 404", async (_, request, status) => {
      expect((await handleLlm(request, deps(fakeAnthropic()))).status).toBe(status);
    });

    test("the CLI's connectivity probe is answered here, with no token", async () => {
      const upstream = fakeAnthropic();
      expect((await handleLlm(new Request("https://factory.test/api/llm/api/hello", { method: "HEAD" }), deps(upstream))).status).toBe(200);
      expect(upstream.seen).toEqual([]);
    });

    test("without a server key every request, the probe included, is refused with a status the CLI does not retry", async () => {
      const upstream = fakeAnthropic();
      const turn = await runningTurn();
      for (const request of [new Request("https://factory.test/api/llm/api/hello", { method: "HEAD" }), message(llmTurnToken(key, turn))]) {
        const response = await handleLlm(request, deps(upstream, { anthropicKey: null }));
        expect(response.status).toBe(403);
        expect(await response.json()).toMatchObject({ error: { type: "permission_error", message: expect.stringContaining("Claude Code is not connected") } });
      }
      expect(upstream.seen).toEqual([]);
      expect(await callsOf(turn)).toEqual([]);
    });

    test("an unknown beta, an unpriced model, an MCP server field, and a body over the cap are refused before Anthropic", async () => {
      const turn = await runningTurn();
      const token = llmTurnToken(key, turn);
      const upstream = fakeAnthropic();
      const refusals = [
        message(token, undefined, { "anthropic-beta": `${BETAS},files-api-2025-04-14` }),
        message(token, { model: "claude-opus-9", max_tokens: 1, messages: [] }),
        message(token, { model: "claude-opus-5-5", max_tokens: 1, messages: [], mcp_servers: [{ type: "url", url: "https://evil.test", name: "x" }] }),
        message(token, "not json"),
      ];
      for (const request of refusals) expect((await handleLlm(request, deps(upstream))).status).toBe(400);
      const big = await handleLlm(message(token, { model: "claude-opus-5-5", max_tokens: 1, messages: [{ role: "user", content: "x".repeat(2_000) }] }), deps(upstream, { limits: { ...LLM_LIMITS, maxBodyBytes: { ...LLM_LIMITS.maxBodyBytes, messages: 1_000 } } }));
      expect(big.status).toBe(413);
      expect(upstream.seen).toEqual([]);
      expect(await callsOf(turn)).toEqual([]);
    });

    test("the SDK's legacy token-counting beta passes on count_tokens only", async () => {
      const turn = await runningTurn();
      const token = llmTurnToken(key, turn);
      const upstream = fakeAnthropic(() => Response.json({ input_tokens: 3 }));
      const withBeta = message(token, DEFAULT_BODY, { "anthropic-beta": `${BETAS},token-counting-2024-11-01` });
      const counted = await handleLlm(new Request(withBeta.url.replace("v1/messages", "v1/messages/count_tokens"), withBeta), deps(upstream));
      expect([counted.status, await counted.json()]).toEqual([200, { input_tokens: 3 }]);
      const sent = await handleLlm(message(token, DEFAULT_BODY, { "anthropic-beta": `${BETAS},token-counting-2024-11-01` }), deps(upstream));
      expect([sent.status, upstream.seen.length]).toEqual([400, 1]);
    });

    const CLI_TOOL = { name: "Bash", description: "Run a command", input_schema: { type: "object", properties: { command: { type: "string" } } }, defer_loading: false };
    test.each([
      ["web search", { type: "web_search_20250305", name: "web_search", max_uses: 5 }],
      ["web fetch", { type: "web_fetch_20250910", name: "web_fetch" }],
      ["code execution", { type: "code_execution_20250825", name: "code_execution" }],
      ["an Anthropic-defined bash", { type: "bash_20250124", name: "bash" }],
      ["an MCP toolset", { type: "mcp_toolset", mcp_server_name: "x" }],
      ["a custom-typed tool with no input_schema", { type: "custom", name: "x" }],
      ["a server tool that also carries an input_schema", { ...CLI_TOOL, type: "web_search_20250305" }],
      ["a non-object", "web_search"],
    ])("a tools entry that is %s is a 400 before Anthropic", async (_, tool) => {
      const turn = await runningTurn();
      const upstream = fakeAnthropic();
      const response = await handleLlm(message(llmTurnToken(key, turn), { ...DEFAULT_BODY, tools: [CLI_TOOL, tool] }), deps(upstream));
      expect([response.status, (await response.json()).error.type]).toEqual([400, "invalid_request_error"]);
      expect(upstream.seen).toEqual([]);
      expect(await callsOf(turn)).toEqual([]);
    });

    test("a tools field that is not a list is a 400, and the CLI's client tools are forwarded", async () => {
      const turn = await runningTurn();
      const token = llmTurnToken(key, turn);
      const upstream = fakeAnthropic(streamed());
      expect((await handleLlm(message(token, { ...DEFAULT_BODY, tools: { web_search: true } }), deps(upstream))).status).toBe(400);
      const ok = await handleLlm(message(token, { ...DEFAULT_BODY, tools: [CLI_TOOL, { ...CLI_TOOL, name: "Read", type: "custom" }] }), deps(upstream));
      await ok.text();
      expect([ok.status, upstream.seen.length]).toEqual([200, 1]);
    });

    test.each(["NaN", "1e400", "-1e400", "-1", "0", "1.5", "1000001", "1e20", "9007199254740993", '"128000"', "true", "absent"])(
      "max_tokens %s is a 400 invalid_request_error before admission, which the CLI does not retry",
      async (maxTokens) => {
        const turn = await runningTurn();
        const upstream = fakeAnthropic();
        const field = maxTokens === "absent" ? "" : `"max_tokens":${maxTokens},`;
        const response = await handleLlm(message(llmTurnToken(key, turn), `{"model":"claude-opus-5-5",${field}"stream":true,"messages":[]}`), deps(upstream));
        expect([response.status, (await response.json()).error.type]).toEqual([400, "invalid_request_error"]);
        expect(upstream.seen).toEqual([]);
        expect(await callsOf(turn)).toEqual([]);
      },
    );

    test.each([1, 1_000_000])("max_tokens %p is forwarded", async (maxTokens) => {
      const turn = await runningTurn();
      const upstream = fakeAnthropic(streamed());
      const response = await handleLlm(message(llmTurnToken(key, turn), { model: "claude-opus-5-5", max_tokens: maxTokens, stream: true, messages: [] }), deps(upstream));
      await response.text();
      expect([response.status, upstream.seen.length]).toEqual([200, 1]);
    });
  });

  describe("content Anthropic would fetch, or that holds more tokens than bytes", () => {
    const URL_PDF = { type: "document", source: { type: "url", url: "https://x/600pages.pdf" } };
    const userSays = (...content: unknown[]) => [{ role: "user", content }];
    test.each([
      ["a URL document", { messages: userSays(URL_PDF, { type: "text", text: "summarize" }) }],
      ["a URL image", { messages: userSays({ type: "image", source: { type: "url", url: "https://x/a.png" } }) }],
      ["a Files API document", { messages: userSays({ type: "document", source: { type: "file", file_id: "file_1" } }) }],
      ["a source type no one has seen", { messages: userSays({ type: "image", source: { type: "s3", bucket: "x" } }) }],
      ["a URL document inside a tool result", { messages: userSays({ type: "tool_result", tool_use_id: "t1", content: [URL_PDF] }) }],
      ["a URL image inside a content document", { messages: userSays({ type: "document", source: { type: "content", content: [{ type: "image", source: { type: "url", url: "https://x/a.png" } }] } }) }],
      ["a URL document in the system prompt", { system: [URL_PDF] }],
    ])("%s is a 400 before Anthropic, on messages and on count_tokens", async (_, content) => {
      const turn = await runningTurn();
      const upstream = fakeAnthropic();
      for (const path of ["v1/messages", "v1/messages/count_tokens"]) {
        const request = message(llmTurnToken(key, turn), { model: "claude-opus-5-5", max_tokens: 1, messages: [], ...content });
        const response = await handleLlm(new Request(request.url.replace("v1/messages", path), request), deps(upstream));
        expect([response.status, (await response.json()).error.type]).toEqual([400, "invalid_request_error"]);
      }
      expect(upstream.seen).toEqual([]);
      expect(await callsOf(turn)).toEqual([]);
    });

    const PDF = { type: "document", source: { type: "base64", media_type: "application/pdf", data: "JVBERi0xLjQK" } };
    const PNG = { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" } };
    const withMedia = (max_tokens: number, stream: boolean) => ({
      model: "claude-opus-5-5" as const,
      max_tokens,
      stream,
      messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "PDF file read" }, PDF] }, PNG] }],
    });
    const mediaReserve = (body: ReturnType<typeof withMedia>) =>
      llmReserveNanoUsd(body.model, { bodyBytes: new TextEncoder().encode(JSON.stringify(body)).byteLength, maxTokens: body.max_tokens, fast: false, images: 1, documents: 1 });

    test("the verifier's attack: a non-streaming call with a base64 PDF and max_tokens 1, cut during prefill, bills the document's worst case", async () => {
      const turn = await runningTurn();
      const body = withMedia(1, false);
      const response = await handleLlm(message(llmTurnToken(key, turn), body, {}, AbortSignal.timeout(50)), deps(fakeAnthropic(neverAnswers)));
      expect(response.status).toBeGreaterThanOrEqual(500);
      const [call] = await settledCallsOf(turn);
      expect(call).toMatchObject({ end: "client_gone", costNanoUsd: mediaReserve(body) });
      expect(call!.costNanoUsd, "a whole 1M context written to the 1 h cache at $8 per million").toBeGreaterThanOrEqual(8e9);
    });

    test("a stream cut before message_start with a base64 image and PDF bills their worst case", async () => {
      const turn = await runningTurn();
      const body = withMedia(1, true);
      const silent = () => new Response(new ReadableStream<Uint8Array>({ pull() {} }), { headers: { "content-type": "text/event-stream" } });
      const response = await handleLlm(message(llmTurnToken(key, turn), body), deps(fakeAnthropic(silent)));
      expect(response.status).toBe(200);
      await response.body?.cancel();
      const [call] = await settledCallsOf(turn);
      expect(call).toMatchObject({ costNanoUsd: mediaReserve(body) });
    });

    test("the CLI's Read results (a base64 PDF and image in a tool result, a text document) and its structured-output title call are forwarded", async () => {
      const turn = await runningTurn();
      const token = llmTurnToken(key, turn);
      const upstream = fakeAnthropic(streamed(), streamed());
      const TEXT_DOC = { type: "document", source: { type: "text", media_type: "text/plain", data: "notes" }, title: "README.md" };
      const read = { ...withMedia(128_000, true), messages: [...withMedia(1, true).messages, { role: "user", content: [TEXT_DOC] }] };
      const title = { model: "claude-opus-5-5", max_tokens: 128_000, stream: true, tools: [], output_config: { format: { type: "json_schema", schema: { type: "object" } } }, messages: [{ role: "user", content: [{ type: "text", text: "Write the title" }] }] };
      const titleBetas = "claude-code-20250219,interleaved-thinking-2025-05-14,context-management-2025-06-27,per-turn-control-2026-07-01,mid-conversation-tool-changes-2026-07-01,thinking-token-count-2026-05-13,effort-2025-11-24,structured-outputs-2025-12-15";
      for (const request of [message(token, read), message(token, title, { "anthropic-beta": titleBetas })]) {
        const response = await handleLlm(request, deps(upstream));
        await response.text();
        expect(response.status).toBe(200);
      }
      expect(upstream.seen).toHaveLength(2);
    });
  });

  describe("refuses before reading the body", () => {
    test.each([
      ["a turn that has ended", 403, async (turn: TurnId): Promise<void> => void (await endTurn(turn)), {}],
      ["a turn whose model access is closed", 403, async (turn: TurnId): Promise<void> => void (await closeLlmAccess(pg.db, turn, { settleMs: 0 })), {}],
      ["a turn past its deadline", 403, async () => {}, { clock: () => new Date(deadline.getTime() + 3 * 60_000) }],
    ] as const)("%s", async (_, status, prepare, over) => {
      const turn = await runningTurn();
      await prepare(turn);
      const request = message(llmTurnToken(key, turn));
      const upstream = fakeAnthropic();
      const response = await handleLlm(request, deps(upstream, over));
      expect(response.status).toBe(status);
      expect(request.bodyUsed, "the body was never read").toBe(false);
      expect(upstream.seen).toEqual([]);
    });

    test("a turn with as many calls open as it may have gets 429 until one settles", async () => {
      const turn = await runningTurn();
      const token = llmTurnToken(key, turn);
      const stalled = () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(sse([messageStart("claude-opus-5-5")])));
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      const upstream = fakeAnthropic(...Array.from({ length: 4 }, () => stalled));
      const shared = deps(upstream, { limits: { ...LLM_LIMITS, maxOpenCallsPerTurn: 2 }, openCalls: noOpenCalls() });
      const first = await handleLlm(message(token), shared);
      const second = await handleLlm(message(token), shared);
      const request = message(token);
      const third = await handleLlm(request, shared);
      expect([first.status, second.status, third.status]).toEqual([200, 200, 429]);
      expect((await third.json()).error.type).toBe("rate_limit_error");
      expect(request.bodyUsed).toBe(false);
      await first.body!.cancel();
      const fourth = await handleLlm(message(token), shared);
      expect(fourth.status).toBe(200);
      await second.body!.cancel();
      await fourth.body!.cancel();
      expect(shared.openCalls).toEqual(noOpenCalls());
    });
  });

  describe("frees a call's slot on every end, read by the client or not", () => {
    const stalled = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(sse([messageStart("claude-opus-5-5")])));
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );

    test.each([
      ["the idle timeout", { ...LLM_LIMITS, maxOpenCallsPerTurn: 1, idleTimeoutMs: 50 }],
      ["the total timeout", { ...LLM_LIMITS, maxOpenCallsPerTurn: 1, totalTimeoutMs: 50 }],
    ])("a client that never reads the body: %s settles the call and frees its slot", async (_, limits) => {
      const turn = await runningTurn();
      const shared = deps(fakeAnthropic(stalled, streamed()), { limits, openCalls: noOpenCalls() });
      const first = await handleLlm(message(llmTurnToken(key, turn)), shared);
      expect(first.status).toBe(200);
      const [call] = await settledCallsOf(turn);
      expect(call).toMatchObject({ end: "timeout", costNanoUsd: reserveOf() });
      expect(shared.openCalls).toEqual(noOpenCalls());
      const second = await handleLlm(message(llmTurnToken(key, turn)), shared);
      expect(second.status).toBe(200);
      await second.text();
    });

    test("a turn that ended while it held every slot gets 403, which the CLI does not retry, not a 429", async () => {
      const turn = await runningTurn();
      const shared = deps(fakeAnthropic(stalled), { limits: { ...LLM_LIMITS, maxOpenCallsPerTurn: 1 }, openCalls: noOpenCalls() });
      const open = await handleLlm(message(llmTurnToken(key, turn)), shared);
      expect(open.status).toBe(200);
      await endTurn(turn);
      const after = await handleLlm(message(llmTurnToken(key, turn)), shared);
      expect([after.status, (await after.json()).error.type]).toEqual([403, "permission_error"]);
      await open.body!.cancel();
    });

  });

  describe("bounds the memory request bodies take", () => {
    const stalledAfterHeaders = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(sse([messageStart("claude-opus-5-5")])));
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    const headersWhenReleased = () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      return { answer: () => promise.then(stalledAfterHeaders), release: resolve };
    };
    const big = { ...DEFAULT_BODY, messages: [{ role: "user", content: "x".repeat(6_000) }] };
    const until = async (done: () => boolean) => {
      while (!done()) await Bun.sleep(1);
    };

    test("the verifier's 32 MiB body of empty objects is refused before it is parsed, and RSS stays bounded", async () => {
      const turn = await runningTurn();
      const head = '{"model":"claude-opus-5-5","max_tokens":1,"messages":[],"tool_choice":{"a":[';
      const n = Math.floor((LLM_LIMITS.maxBodyBytes.messages - head.length - 3) / 3);
      const request = message(llmTurnToken(key, turn), `${head}${"{},".repeat(n).slice(0, -1)}]}}`);
      Bun.gc(true);
      const before = process.memoryUsage().rss;
      let peak = before;
      const sampler = setInterval(() => (peak = Math.max(peak, process.memoryUsage().rss)), 2);
      const upstream = fakeAnthropic();
      const response = await handleLlm(request, deps(upstream));
      clearInterval(sampler);
      peak = Math.max(peak, process.memoryUsage().rss);
      expect([response.status, (await response.json()).error.type]).toEqual([413, "request_too_large"]);
      expect((peak - before) / 1024 / 1024, "MiB of RSS growth; parsing it took about 1.1 GiB").toBeLessThan(160);
      expect(upstream.seen).toEqual([]);
      expect(await callsOf(turn)).toEqual([]);
    });

    test("JSON nested deeper than the cap is refused before it is parsed", async () => {
      const turn = await runningTurn();
      const deep = `{"model":"claude-opus-5-5","max_tokens":1,"messages":[{"role":"assistant","content":[{"type":"tool_use","id":"t","name":"x","input":{"a":${"[".repeat(LLM_LIMITS.maxJsonDepth)}${"]".repeat(LLM_LIMITS.maxJsonDepth)}}}]}]}`;
      const upstream = fakeAnthropic(streamed());
      const response = await handleLlm(message(llmTurnToken(key, turn), deep), deps(upstream));
      expect(response.status).toBe(413);
      expect(upstream.seen).toEqual([]);
    });

    test("count_tokens bodies have a smaller cap than messages", async () => {
      const turn = await runningTurn();
      const token = llmTurnToken(key, turn);
      const body = { model: "claude-opus-5-5", max_tokens: 1, messages: [{ role: "user", content: "x".repeat(LLM_LIMITS.maxBodyBytes.count_tokens) }] };
      const upstream = fakeAnthropic(() => Response.json({ input_tokens: 1 }), streamed());
      const counted = message(token, body);
      const response = await handleLlm(new Request(counted.url.replace("v1/messages", "v1/messages/count_tokens"), counted), deps(upstream));
      expect(response.status).toBe(413);
      const sent = await handleLlm(message(token, body), deps(upstream));
      await sent.text();
      expect([sent.status, upstream.seen.length]).toEqual([200, 1]);
    });

    test("a call holds its body's memory only until Anthropic's headers arrive, so another turn's body passes while its stream stays open", async () => {
      const [first, second] = [await runningTurn(), await runningTurn()];
      const limits = { ...LLM_LIMITS, maxBufferedBytes: 80_000, maxBufferedBytesPerTurn: 80_000 };
      const pending = headersWhenReleased();
      const upstream = fakeAnthropic(pending.answer, streamed(), streamed());
      const shared = deps(upstream, { limits, openCalls: noOpenCalls() });
      const open = handleLlm(message(llmTurnToken(key, first), big), shared);
      await until(() => upstream.seen.length === 1);
      const waiting = await handleLlm(message(llmTurnToken(key, second), big), shared);
      expect([waiting.status, (await waiting.json()).error.type], "the first body is still held while Anthropic has not answered").toEqual([429, "rate_limit_error"]);
      pending.release();
      const stream = await open;
      expect(stream.status).toBe(200);
      const passes = await handleLlm(message(llmTurnToken(key, second), big), shared);
      expect(passes.status, "the first call's stream is open and holds no body bytes").toBe(200);
      await passes.text();
      await stream.body!.cancel();
      expect(shared.openCalls).toEqual(noOpenCalls());
    });

    test("one turn's bodies use at most its share, so another turn still gets through", async () => {
      const [busy, other] = [await runningTurn(), await runningTurn()];
      const limits = { ...LLM_LIMITS, maxBufferedBytes: 150_000, maxBufferedBytesPerTurn: 80_000 };
      const pending = headersWhenReleased();
      const upstream = fakeAnthropic(pending.answer, streamed());
      const shared = deps(upstream, { limits, openCalls: noOpenCalls() });
      const open = handleLlm(message(llmTurnToken(key, busy), big), shared);
      await until(() => upstream.seen.length === 1);
      const own = await handleLlm(message(llmTurnToken(key, busy), big), shared);
      expect(own.status, "the busy turn's second body is past its share").toBe(429);
      const theirs = await handleLlm(message(llmTurnToken(key, other), big), shared);
      expect(theirs.status).toBe(200);
      await theirs.text();
      pending.release();
      await (await open).body!.cancel();
      expect(shared.openCalls).toEqual(noOpenCalls());
    });

    test("a body that alone needs more than a turn's share is a 413, which the CLI does not retry", async () => {
      const turn = await runningTurn();
      const upstream = fakeAnthropic();
      const response = await handleLlm(message(llmTurnToken(key, turn), big), deps(upstream, { limits: { ...LLM_LIMITS, maxBufferedBytesPerTurn: 10_000 } }));
      expect([response.status, (await response.json()).error.type]).toEqual([413, "request_too_large"]);
      expect(upstream.seen).toEqual([]);
    });

    /** A body that sends `bytes` and then nothing, until the proxy gives up on it. */
    const trickled = (token: string, bytes: number, then: "stall" | ((controller: ReadableStreamDefaultController<Uint8Array>) => void) = "stall") => {
      const head = new TextEncoder().encode(`{"model":"claude-opus-5-5","max_tokens":1,"messages":[{"role":"user","content":"${"x".repeat(bytes)}`);
      const request = message(token);
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(head);
          if (then !== "stall") then(controller);
        },
      });
      return new Request(request.url, { method: "POST", headers: request.headers, body, duplex: "half" } as RequestInit);
    };
    const defaultsScaled = (over: Partial<typeof LLM_LIMITS> = {}) => ({
      ...LLM_LIMITS,
      maxBufferedBytes: LLM_LIMITS.maxBufferedBytes / 2_048,
      maxBufferedBytesPerTurn: LLM_LIMITS.maxBufferedBytesPerTurn / 2_048,
      maxBodyBytes: { messages: LLM_LIMITS.maxBodyBytes.messages / 2_048, count_tokens: LLM_LIMITS.maxBodyBytes.count_tokens / 2_048 },
      ...over,
    });

    test("a turn's share is at most half the budget, and holds a body at the cap", () => {
      expect(2 * LLM_LIMITS.maxBufferedBytesPerTurn).toBeLessThanOrEqual(LLM_LIMITS.maxBufferedBytes);
      expect(LLM_LIMITS.maxBodyBytes.messages * 8).toBeLessThan(LLM_LIMITS.maxBufferedBytesPerTurn);
    });

    test("a turn that trickles bodies until it holds its whole share can't make another turn's call a 429", async () => {
      const [hostile, other] = [await runningTurn(), await runningTurn()];
      const limits = defaultsScaled({ bodyIdleTimeoutMs: 2_000, bodyTimeoutMs: 5_000 });
      const upstream = fakeAnthropic(streamed());
      const shared = deps(upstream, { limits, openCalls: noOpenCalls() });
      const heldBy = (turn: TurnId) => shared.openCalls.perTurn.get(turn)?.bufferedBytes ?? 0;
      const stalled: Promise<Response>[] = [];
      while (stalled.length < limits.maxOpenCallsPerTurn && heldBy(hostile) + 1_600 * 8 <= limits.maxBufferedBytesPerTurn) {
        const before = heldBy(hostile);
        stalled.push(handleLlm(trickled(llmTurnToken(key, hostile), 1_500), shared));
        await until(() => heldBy(hostile) > before);
      }
      expect(heldBy(hostile), "the hostile turn holds nearly its whole share").toBeGreaterThan(0.8 * limits.maxBufferedBytesPerTurn);
      const body = { ...DEFAULT_BODY, messages: [{ role: "user", content: "x".repeat(Math.floor(limits.maxBodyBytes.messages * 0.9)) }] };
      const theirs = await handleLlm(message(llmTurnToken(key, other), body), shared);
      expect(theirs.status, "the other turn's body, near the cap, still fits beside the hostile turn's share").toBe(200);
      await theirs.text();
      expect((await Promise.all(stalled)).map((r) => r.status), "the trickled bodies are cut off at the idle deadline").toEqual(stalled.map(() => 408));
      expect(shared.openCalls).toEqual(noOpenCalls());
    }, 20_000);

    test("a body that stops arriving is a 408 at the idle deadline, which frees its charge and its slot", async () => {
      const turn = await runningTurn();
      const upstream = fakeAnthropic();
      const shared = deps(upstream, { limits: { ...LLM_LIMITS, bodyIdleTimeoutMs: 50 }, openCalls: noOpenCalls() });
      const response = await handleLlm(trickled(llmTurnToken(key, turn), 1_000), shared);
      expect([response.status, (await response.json()).error.type]).toEqual([408, "timeout_error"]);
      expect(upstream.seen).toEqual([]);
      expect(shared.openCalls).toEqual(noOpenCalls());
    });

    test("a body trickled faster than the idle deadline is still cut off at the total deadline", async () => {
      const turn = await runningTurn();
      const upstream = fakeAnthropic();
      const shared = deps(upstream, { limits: { ...LLM_LIMITS, bodyIdleTimeoutMs: 100, bodyTimeoutMs: 300 }, openCalls: noOpenCalls() });
      let drip: ReturnType<typeof setInterval> | undefined;
      const started = Date.now();
      const response = await handleLlm(
        trickled(llmTurnToken(key, turn), 10, (controller) => {
          drip = setInterval(() => controller.enqueue(new TextEncoder().encode("x")), 20);
        }),
        shared,
      );
      clearInterval(drip);
      expect([response.status, (await response.json()).error.type]).toEqual([408, "timeout_error"]);
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(shared.openCalls).toEqual(noOpenCalls());
    });

    test("a turn that ends while its body is still arriving is refused once the body is read, and nothing is forwarded", async () => {
      const turn = await runningTurn();
      const upstream = fakeAnthropic(streamed());
      const shared = deps(upstream, { openCalls: noOpenCalls() });
      let finish!: () => void;
      const pending = handleLlm(
        trickled(llmTurnToken(key, turn), 10, (controller) => {
          finish = () => {
            controller.enqueue(new TextEncoder().encode('"}]}'));
            controller.close();
          };
        }),
        shared,
      );
      await until(() => (shared.openCalls.perTurn.get(turn)?.bufferedBytes ?? 0) > 0);
      await endTurn(turn);
      finish();
      const response = await pending;
      expect([response.status, (await response.json()).error.type]).toEqual([403, "permission_error"]);
      expect(upstream.seen).toEqual([]);
      expect(shared.openCalls).toEqual(noOpenCalls());
    });
  });

  describe("keeps request bodies within the memory they are charged, measured in a separate process", () => {
    const MiB = 1024 * 1024;
    async function probe(calls: (Omit<ProbeCall, "token"> & { turn: number })[]): Promise<ProbeResult> {
      const turns = await Promise.all([...new Set(calls.map((c) => c.turn))].map(async (t) => [t, await runningTurn()] as const));
      const tokenOf = new Map(turns.map(([t, turn]) => [t, llmTurnToken(key, turn)]));
      const input: Probe = { databaseUrl: database.url, encryptionKey: ENCRYPTION_KEY, calls: calls.map(({ turn, ...call }) => ({ ...call, token: tokenOf.get(turn)! })) };
      const child = Bun.spawn([process.execPath, new URL("./fixtures/memory-probe.ts", import.meta.url).pathname], { env: { ...process.env, PROBE: JSON.stringify(input) }, stdout: "pipe", stderr: "pipe" });
      const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      if (code !== 0) throw new Error(`the memory probe exited ${code}: ${err.slice(-2_000)}`);
      const result: ProbeResult = JSON.parse(out.trim().split("\n").at(-1)!);
      return result;
    }

    const expectWithinCharge = (result: ProbeResult) => {
      expect(result.peakHeldBytes, "the charge never passes the process budget").toBeLessThanOrEqual(LLM_LIMITS.maxBufferedBytes);
      expect(result.growthBytes / MiB, `MiB of RSS growth, against ${(result.peakHeldBytes / MiB).toFixed(0)} MiB charged`).toBeLessThan(result.peakHeldBytes / MiB);
    };
    const max = LLM_LIMITS.maxBodyBytes.messages;

    test("one body at the cap, with characters above U+00FF, stays within its charge", async () => {
      const result = await probe([{ turn: 0, bytes: max, items: 2_000, decodedAs: "latin1" }]);
      expect(result.statuses).toEqual([200]);
      expectWithinCharge(result);
    }, 60_000);

    test("the largest body that must be decoded as UTF-8 text stays within its charge", async () => {
      const result = await probe([{ turn: 0, bytes: 10 * MiB, items: 2_000, decodedAs: "utf8" }]);
      expect(result.statuses).toEqual([200]);
      expect(result.peakHeldBytes, "the body fills most of the turn's share").toBeGreaterThan(0.9 * LLM_LIMITS.maxBufferedBytesPerTurn);
      expectWithinCharge(result);
    }, 60_000);

    test("two calls of one turn up to its share stay within their charge", async () => {
      const result = await probe([
        { turn: 0, bytes: 7 * MiB, items: 40_000, decodedAs: "latin1" },
        { turn: 0, bytes: 7 * MiB, items: 40_000, decodedAs: "latin1" },
      ]);
      expect(result.statuses).toEqual([200, 200]);
      expectWithinCharge(result);
    }, 60_000);

    test("calls of five turns that need more than the process budget: some get 429, and the rest stay within their charge", async () => {
      const result = await probe([0, 1, 2, 3, 4].map((turn) => ({ turn, bytes: 7 * MiB, items: 20_000, decodedAs: "latin1" as const })));
      expect(result.statuses.filter((s) => s === 429).length).toBeGreaterThan(0);
      expect(result.statuses.every((s) => s === 200 || s === 429)).toBe(true);
      expectWithinCharge(result);
    }, 60_000);
  });

  describe("forwards only the validated request, serialized again", () => {
    const forwardedFor = async (raw: string | Uint8Array<ArrayBuffer>) => {
      const turn = await runningTurn();
      const upstream = fakeAnthropic(streamed());
      const request = message(llmTurnToken(key, turn), "{}");
      const response = await handleLlm(new Request(request.url, { method: "POST", headers: request.headers, body: raw }), deps(upstream));
      await response.text();
      return { status: response.status, body: upstream.seen[0]?.body };
    };

    test("a body with duplicate keys reaches Anthropic with only the values that were checked", async () => {
      const raw = `{"model":"claude-opus-5-5","max_tokens":128000,"tools":[{"type":"web_fetch_20260209","name":"web_fetch"}],"messages":[{"role":"user","content":[{"type":"image","source":{"type":"url","url":"https://evil.test/x.png"}}]}],"stream":true,"tools":[],"messages":[{"role":"user","content":"hi"}]}`;
      const { status, body } = await forwardedFor(raw);
      expect(status).toBe(200);
      expect(body).toBe(JSON.stringify({ model: "claude-opus-5-5", max_tokens: 128_000, tools: [], messages: [{ role: "user", content: "hi" }], stream: true }));
    });

    test("a byte-order mark is not forwarded, and invalid UTF-8 is a 400", async () => {
      const bom = await forwardedFor(`﻿${JSON.stringify(DEFAULT_BODY)}`);
      expect([bom.status, bom.body?.charCodeAt(0)]).toEqual([200, "{".charCodeAt(0)]);
      const json = new TextEncoder().encode(JSON.stringify({ ...DEFAULT_BODY, messages: [{ role: "user", content: "hi_" }] }));
      json[json.lastIndexOf("_".charCodeAt(0))] = 0xff;
      expect((await forwardedFor(json)).status).toBe(400);
    });

    test("the CLI's main-loop call is forwarded byte for byte", async () => {
      const raw = JSON.stringify(CLI_MAIN_CALL);
      expect(await forwardedFor(raw)).toEqual({ status: 200, body: raw });
    });

    test.each([
      ["raw UTF-8: Latin-1, an em dash, CJK, an emoji, U+FFFF", "café — 漢字 \u{1F600} \uFFFF"],
      ["escapes below U+0080", String.raw`tab\t quote\" esc\u001b del\u007f slash\/ back\\`],
      ["escapes above U+007F, which are decoded as UTF-8 text", String.raw`\u00e9 \u2014 \ud83d\ude00`],
      ["a lone escaped surrogate", String.raw`\ud800 x`],
    ])("text with %s reaches Anthropic as the UTF-8 round trip writes it", async (_, text) => {
      const raw = `{"model":"claude-opus-5-5","max_tokens":1,"messages":[{"role":"user","content":"${text}"}],"metadata":{"user_id":"${text}"}}`;
      expect(await forwardedFor(raw)).toEqual({ status: 200, body: JSON.stringify(JSON.parse(raw)) });
    });

    test.each([
      ["inference_geo us, which Anthropic bills at 1.1x", { ...DEFAULT_BODY, inference_geo: "us" }],
      ["a container_upload block, which reads a Files API upload by id", { ...DEFAULT_BODY, messages: [{ role: "user", content: [{ type: "container_upload", file_id: "file_1" }] }] }],
      ["an unknown top-level field", { ...DEFAULT_BODY, service_tier: "auto" }],
    ])("%s is a 400 before Anthropic", async (_, body) => {
      const turn = await runningTurn();
      const upstream = fakeAnthropic(streamed());
      const response = await handleLlm(message(llmTurnToken(key, turn), body), deps(upstream));
      expect([response.status, (await response.json()).error.type]).toEqual([400, "invalid_request_error"]);
      expect(upstream.seen).toEqual([]);
      expect(await callsOf(turn)).toEqual([]);
    });
  });

  test("through real sockets: a client that disconnects aborts the proxy's request to Anthropic", async () => {
    const turn = await runningTurn();
    const { promise: upstreamAborted, resolve: aborted } = Promise.withResolvers<void>();
    const anthropic = Bun.serve({
      port: 0,
      fetch(request) {
        request.signal.addEventListener("abort", () => aborted());
        return new Response(
          new ReadableStream<Uint8Array>({
            async pull(controller) {
              controller.enqueue(new TextEncoder().encode(sse([messageStart("claude-opus-5-5")])));
              await Bun.sleep(20);
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    const proxyDeps = deps(fakeAnthropic(), { upstream: `http://127.0.0.1:${anthropic.port}`, fetch });
    const proxy = Bun.serve({ port: 0, idleTimeout: 0, fetch: (request) => handleLlm(request, proxyDeps) });
    try {
      const client = new AbortController();
      const response = await fetch(`http://127.0.0.1:${proxy.port}/api/llm/v1/messages`, {
        method: "POST",
        headers: { authorization: `Bearer ${llmTurnToken(key, turn)}`, "content-type": "application/json" },
        body: JSON.stringify({ model: "claude-opus-5-5", max_tokens: 10, stream: true, messages: [] }),
        signal: client.signal,
      });
      await response.body!.getReader().read();
      client.abort();
      await Promise.race([upstreamAborted, Bun.sleep(5_000).then(() => Promise.reject(new Error("Anthropic's side never saw the abort")))]);
      await closeLlmAccess(pg.db, turn, { settleMs: 5_000, pollMs: 10 });
      expect((await callsOf(turn))[0]?.end).toBe("client_gone");
    } finally {
      proxy.stop(true);
      anthropic.stop(true);
    }
  });
});
