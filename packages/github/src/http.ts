import { localFactoryRequested } from "@factory/core";
import { z } from "zod";

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export const GITHUB_API = "https://api.github.com";
const TIMEOUT_MS = 30_000;

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

/**
 * The verify harness serves a fake GitHub on a loopback port. FACTORY_LOCAL_GITHUB_API_URL reaches it only off production, with a
 * local factory requested, and at a loopback address, so a stray value on a deploy leaves every caller on api.github.com.
 */
export function gitHubFetch(env: Record<string, string | undefined>, fetchFn: Fetch = fetch): Fetch {
  const local = env.FACTORY_LOCAL_GITHUB_API_URL;
  if (!local || !localFactoryRequested(env) || !LOOPBACK.has(new URL(local).hostname)) return fetchFn;
  const base = local.replace(/\/$/, "");
  return (url, init) => fetchFn(url.startsWith(GITHUB_API) ? base + url.slice(GITHUB_API.length) : url, init);
}

export const GitSha = z.string().regex(/^[0-9a-f]{40}$/, "expected a 40-character git sha");

const FieldError = z.union([z.string(), z.object({ resource: z.string(), field: z.string(), code: z.string(), message: z.string() }).partial()]);
const ErrorBody = z.object({ message: z.string(), errors: z.array(FieldError), documentation_url: z.string() }).partial();
const DETAIL_MAX = 1_000;

function errorDetail(text: string): string {
  const parsed = ErrorBody.safeParse(safeJson(text));
  if (!parsed.success) return "";
  const { message, errors, documentation_url } = parsed.data;
  const parts = [message, errors?.length ? `errors ${JSON.stringify(errors)}` : undefined, documentation_url ? `see ${documentation_url}` : undefined];
  return parts.filter(Boolean).join("; ").slice(0, DETAIL_MAX);
}

export class GitHubError extends Error {
  constructor(
    readonly status: number,
    readonly method: string,
    readonly path: string,
    detail: string,
    readonly githubMessage: string | null = null,
    readonly waitExceeded = false,
  ) {
    super(`GitHub ${method} ${path} returned ${status}${detail ? `: ${detail}` : ""}`);
    this.name = "GitHubError";
  }
}

/** A success whose body is not what the API documents, such as a proxy's HTML page. */
export class UnexpectedBody extends Error {
  override readonly name = "UnexpectedBody";
}

export interface GitHubRequest {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  authorization?: string;
  body?: unknown;
  signal?: AbortSignal;
}

export interface RetryPolicy {
  attempts: number;
  maxWaitMs: number;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}

export const RATE_LIMIT_RETRY: RetryPolicy = {
  attempts: 6,
  maxWaitMs: 5 * 60_000,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => Date.now(),
};

const SECONDARY_WAIT_MS = 60_000;

/**
 * How long GitHub asks us to wait, or null when the response is not a rate limit. A 403 is one only
 * with a rate-limit sign, so a permission error still fails at once. Without retry-after or a reset,
 * GitHub asks for at least a minute, doubling on each repeat.
 * https://docs.github.com/en/rest/using-the-rest-api/best-practices-for-using-the-rest-api#handle-rate-limit-errors-appropriately
 */
function rateLimitWaitMs(response: Response, text: string, attempt: number, now: number): number | null {
  const retryAfter = Number(response.headers.get("retry-after") ?? Number.NaN);
  const exhausted = response.headers.get("x-ratelimit-remaining") === "0";
  const said = /rate limit/i.test(ErrorBody.safeParse(safeJson(text)).data?.message ?? "");
  if (response.status !== 429 && !(response.status === 403 && (Number.isFinite(retryAfter) || exhausted || said))) return null;
  if (Number.isFinite(retryAfter)) return Math.max(0, retryAfter) * 1000;
  const reset = Number(response.headers.get("x-ratelimit-reset") ?? Number.NaN);
  if (exhausted && Number.isFinite(reset)) return Math.max(0, reset * 1000 - now) + 1000;
  return SECONDARY_WAIT_MS * 2 ** (attempt - 1);
}

export async function gitHubCall<S extends z.ZodType>(fetchFn: Fetch, request: GitHubRequest, schema: S, retry: RetryPolicy = RATE_LIMIT_RETRY): Promise<z.output<S>> {
  for (let attempt = 1; ; attempt++) {
    const response = await fetchFn(`${GITHUB_API}${request.path}`, {
      method: request.method,
      headers: {
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "marshal-factory",
        ...(request.authorization ? { authorization: request.authorization } : {}),
        ...(request.body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
      signal: request.signal ? AbortSignal.any([request.signal, AbortSignal.timeout(TIMEOUT_MS)]) : AbortSignal.timeout(TIMEOUT_MS),
    });
    const text = await response.text();
    if (response.ok) return parsed(request, schema, text);
    const wait = rateLimitWaitMs(response, text, attempt, retry.now());
    if (wait === null || attempt >= retry.attempts || wait > retry.maxWaitMs) {
      throw new GitHubError(response.status, request.method, request.path, errorDetail(text), ErrorBody.safeParse(safeJson(text)).data?.message ?? null, wait !== null);
    }
    await retry.sleep(wait);
  }
}

export class GraphQLRefused extends Error {
  override readonly name = "GraphQLRefused";
  constructor(
    readonly operation: string,
    readonly errors: readonly { type: string | null; message: string }[],
  ) {
    super(`GitHub GraphQL ${operation} answered: ${errors.map((e) => (e.type ? `${e.type}: ${e.message}` : e.message)).join("; ")}`);
  }
  get rateLimited() {
    return this.errors.some((e) => e.type === "RATE_LIMITED");
  }
}

const GraphQLErrors = z.array(z.object({ type: z.string().nullish(), message: z.string() }));

export async function gitHubGraphQL<S extends z.ZodType>(
  fetchFn: Fetch,
  authorization: string,
  request: { operation: string; query: string; variables: Record<string, unknown> },
  data: S,
  retry: RetryPolicy = RATE_LIMIT_RETRY,
): Promise<z.output<S>> {
  const body = { operationName: request.operation, query: request.query, variables: request.variables };
  const answer = await gitHubCall(fetchFn, { method: "POST", path: "/graphql", authorization, body }, z.object({ data: z.unknown(), errors: GraphQLErrors.optional() }), retry);
  if (answer.errors?.length) throw new GraphQLRefused(request.operation, answer.errors.map((e) => ({ type: e.type ?? null, message: e.message })));
  return parsed({ method: "POST", path: `/graphql ${request.operation}` }, data, JSON.stringify(answer.data));
}

function parsed<S extends z.ZodType>(request: GitHubRequest, schema: S, text: string): z.output<S> {
  const result = schema.safeParse(safeJson(text));
  if (!result.success) throw new UnexpectedBody(`GitHub ${request.method} ${request.path} returned an unexpected body: ${z.prettifyError(result.error)}`);
  return result.data;
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export const repoPath = (repo: string) => `/repos/${repo.split("/").map(encodeURIComponent).join("/")}`;
