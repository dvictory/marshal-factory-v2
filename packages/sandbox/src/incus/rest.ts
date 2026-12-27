import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import type { IncusRequest, IncusResponse, IncusTransport } from "./transport";

export class IncusError extends Error {
  override readonly name = "IncusError";
  constructor(
    message: string,
    /** Read by `statusOf`, so retries and failure classes treat Incus like any other sandbox host. */
    readonly statusCode: number,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

const Operation = z.object({
  id: z.string().regex(/^[0-9a-f-]{36}$/),
  status_code: z.number(),
  err: z.string().default(""),
  metadata: z.record(z.string(), z.unknown()).nullish(),
});
export type Operation = z.output<typeof Operation>;

const Envelope = z.discriminatedUnion("type", [
  z.object({ type: z.literal("sync"), metadata: z.unknown() }),
  z.object({ type: z.literal("async"), metadata: Operation }),
  z.object({ type: z.literal("error"), error: z.string(), error_code: z.number() }),
]);

const OPERATION_SUCCEEDED = 200;
const OPERATION_RUNNING_BELOW = 200;
/** Incus holds an instance while another operation works on it and refuses the next one with a 400 or a 500. */
const BUSY = /instance is busy|already running a|currently being used|is being set up/i;
/** Two instances of which one was cloned from the other, deleted at once: ZFS renames a volume while Incus reads it. The delete succeeds when it is repeated. */
const DELETE_RACE = /dataset does not exist/i;
const BUSY_RETRY_MS = 500;
const BUSY_ATTEMPTS = 20;

export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

export const isBusy = (error: unknown): boolean => error instanceof IncusError && BUSY.test(error.message);

export class IncusRest {
  constructor(
    private readonly transport: IncusTransport,
    private readonly project: string,
    private readonly busyRetryMs = BUSY_RETRY_MS,
  ) {}

  /** Every id in a path was matched against its own pattern first, and query values are encoded here. */
  path(resource: string, query: Record<string, string> = {}): string {
    return `/1.0/${resource}?${new URLSearchParams({ project: this.project, ...query })}`;
  }

  async raw(request: IncusRequest): Promise<IncusResponse> {
    try {
      return await this.transport.request(request);
    } catch (error) {
      if (request.signal && (request.signal as unknown as { aborted: boolean }).aborted) throw error;
      throw unreachable(error);
    }
  }

  private async call(method: IncusRequest["method"], resource: string, { body, query, signal }: { body?: Json; query?: Record<string, string>; signal?: AbortSignal } = {}) {
    const response = await this.raw({
      method,
      path: this.path(resource, query),
      ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
      ...(signal ? { signal } : {}),
    });
    return parseEnvelope(response, `${method} ${resource}`);
  }

  async get<T>(resource: string, schema: z.ZodType<T>, query?: Record<string, string>): Promise<T> {
    const answer = await this.call("GET", resource, query ? { query } : {});
    return schema.parse(answer.metadata);
  }

  async patch(resource: string, body: Json): Promise<void> {
    await this.settle(await this.call("PATCH", resource, { body }));
  }

  /** Starts an operation and returns it without waiting for its end. */
  async start(method: "POST" | "PUT" | "DELETE", resource: string, body?: Json): Promise<Operation> {
    const answer = await this.call(method, resource, body === undefined ? {} : { body });
    if (answer.type !== "async") throw new IncusError(`${method} ${resource} did not answer with an operation`, 502);
    return answer.metadata;
  }

  /** Starts an operation and waits for it, and tries again while Incus reports the instance busy or a delete lost a race. */
  async run(method: "POST" | "PUT" | "DELETE", resource: string, body?: Json): Promise<Operation> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.wait((await this.start(method, resource, body)).id);
      } catch (error) {
        const passes = isBusy(error) || (method === "DELETE" && error instanceof IncusError && DELETE_RACE.test(error.message));
        if (!passes || attempt >= BUSY_ATTEMPTS) throw error;
        await sleep(this.busyRetryMs);
      }
    }
  }

  async wait(operation: string, signal?: AbortSignal): Promise<Operation> {
    return succeeded(await this.reached(operation, "-1", signal));
  }

  /** Waits at most `ms`; null means the operation is still running. */
  async waitAtMost(operation: string, ms: number): Promise<Operation | null> {
    const reached = await this.reached(operation, String(Math.ceil(ms / 1_000)));
    return reached.status_code < OPERATION_RUNNING_BELOW ? null : succeeded(reached);
  }

  private async reached(operation: string, timeout: string, signal?: AbortSignal): Promise<Operation> {
    try {
      const answer = await this.call("GET", `operations/${operation}/wait`, { query: { timeout }, ...(signal ? { signal } : {}) });
      return Operation.parse(answer.metadata);
    } catch (error) {
      // Incus forgets an operation 5 s after its end. Its 404 is about the operation, and must not read as "the sandbox is gone".
      if (error instanceof IncusError && error.statusCode === 404) throw new IncusError(`Incus no longer knows operation ${operation}`, 500, { cause: error });
      throw error;
    }
  }

  private async settle(answer: { type: "sync" | "async"; metadata?: unknown }): Promise<void> {
    if (answer.type === "async") await this.wait(Operation.parse(answer.metadata).id);
  }

  websocket(operation: string, secret: string, handlers: Parameters<IncusTransport["websocket"]>[1]) {
    return this.transport.websocket(`/1.0/operations/${operation}/websocket?${new URLSearchParams({ project: this.project, secret })}`, handlers);
  }
}

function succeeded(operation: Operation): Operation {
  if (operation.status_code !== OPERATION_SUCCEEDED) throw new IncusError(operation.err || `operation ${operation.id} ended with status ${operation.status_code}`, 500);
  return operation;
}

function unreachable(error: unknown): IncusError {
  const code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";
  const hint = code === "EACCES" ? "; the service user may not open the Incus socket" : "";
  return new IncusError(`the Incus daemon did not answer (${code || (error instanceof Error ? error.message : String(error))})${hint}`, 503, { cause: error });
}

export function errorOf(response: IncusResponse, what: string): IncusError {
  try {
    const parsed = Envelope.parse(JSON.parse(response.body.toString("utf8")));
    if (parsed.type === "error") return new IncusError(`${what}: ${parsed.error}`, parsed.error_code || response.status);
  } catch {
    // The body is no Incus envelope, so the status has to say it.
  }
  return new IncusError(`${what} returned ${response.status}`, response.status);
}

function parseEnvelope(response: IncusResponse, what: string) {
  if (response.status >= 400) throw errorOf(response, what);
  let parsed: z.output<typeof Envelope>;
  try {
    parsed = Envelope.parse(JSON.parse(response.body.toString("utf8")));
  } catch (error) {
    throw new IncusError(`${what} answered with something other than an Incus response`, 502, { cause: error });
  }
  if (parsed.type === "error") throw new IncusError(`${what}: ${parsed.error}`, parsed.error_code);
  return parsed;
}
