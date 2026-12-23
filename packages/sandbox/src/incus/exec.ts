import { z } from "zod";
import { type IncusRest, IncusError, type Operation } from "./rest";
import type { WebSocketClient } from "./websocket";

type OutputEvent = { type: "output"; stream: "stdout" | "stderr"; data: string };
export type ExecEvent = OutputEvent | { type: "exit"; exit_code: number };

const Fds = z.object({ fds: z.object({ "0": z.string(), "1": z.string(), "2": z.string() }) });
const Exit = z.object({ return: z.number().int() });
/** Output a slow reader has not taken yet. Past this the sockets pause, and the command blocks on its pipe. */
const BUFFER_MAX_CHARS = 4 * 1024 * 1024;

/** Under bun-types, @types/node 26 types AbortSignal instances as `{}`. */
type Signal = { aborted: boolean; addEventListener(type: "abort", listener: () => void): void; removeEventListener(type: "abort", listener: () => void): void };

const aborted = () => Object.assign(new Error("This operation was aborted"), { name: "AbortError" });

/**
 * Follows one exec operation. Incus runs the command once stdin, stdout and stderr are connected. The control socket stays
 * unconnected, and then Incus kills the command when its stdout socket goes away, so an abort ends the attached command.
 * What the command detached with setsid lives on, which is how a turn's driver survives a dropped follow.
 */
export async function followExec(rest: IncusRest, operation: Operation, abort?: AbortSignal): Promise<AsyncIterable<ExecEvent>> {
  const signal = abort as unknown as Signal | undefined;
  const { fds } = Fds.parse(operation.metadata);
  const queue: OutputEvent[] = [];
  const clients: WebSocketClient[] = [];
  const waiting = new AbortController();
  let buffered = 0;
  let paused = false;
  let failure: Error | null = null;
  let exitCode: number | null = null;
  let open = 2;
  let wake: (() => void) | null = null;

  const notify = () => wake?.();
  const fail = (error: Error) => {
    failure ??= error;
    notify();
  };
  const onAbort = () => fail(aborted());
  const close = () => {
    signal?.removeEventListener("abort", onAbort);
    for (const client of clients) client.destroy();
    waiting.abort();
  };
  const push = (event: OutputEvent) => {
    if (event.data === "") return;
    buffered += event.data.length;
    if (!paused && buffered > BUFFER_MAX_CHARS) {
      paused = true;
      for (const client of clients) client.pause();
    }
    queue.push(event);
    notify();
  };

  function reader(stream: "stdout" | "stderr") {
    const decoder = new TextDecoder();
    let ended = false;
    const end = () => {
      if (ended) return;
      ended = true;
      push({ type: "output", stream, data: decoder.decode() });
      open--;
      notify();
    };
    return { onBinary: (data: Buffer) => push({ type: "output", stream, data: decoder.decode(data, { stream: true }) }), onEnd: end, onError: fail };
  }

  // Asked for first: Incus forgets an operation 5 s after its end, and a short command may end before its output is read.
  const ended = rest.wait(operation.id, waiting.signal);
  ended.catch(() => {});

  signal?.addEventListener("abort", onAbort);
  try {
    if (signal?.aborted) throw aborted();
    const attach = async (secret: string, handlers: Parameters<IncusRest["websocket"]>[2]) => {
      const client = await rest.websocket(operation.id, secret, handlers);
      clients.push(client);
      return client;
    };
    const attached = await Promise.allSettled([attach(fds["0"], { onBinary: () => {}, onEnd: () => {}, onError: () => {} }), attach(fds["1"], reader("stdout")), attach(fds["2"], reader("stderr"))]);
    const refused = attached.find((result) => result.status === "rejected");
    if (refused) throw new IncusError(`could not attach to the command: ${(refused.reason as Error).message}`, 503, { cause: refused.reason });
    if (attached[0].status === "fulfilled") attached[0].value.sendEnd();
  } catch (error) {
    close();
    throw error;
  }

  ended.then(
    (done) => {
      const exit = Exit.safeParse(done.metadata);
      if (!exit.success || exit.data.return < 0) return fail(new IncusError("the command ended without an exit code", 500));
      exitCode = exit.data.return;
      notify();
    },
    (error: Error) => fail(error),
  );

  async function* events(): AsyncGenerator<ExecEvent> {
    try {
      for (;;) {
        const event = queue.shift();
        if (event) {
          buffered -= event.data.length;
          if (paused && buffered < BUFFER_MAX_CHARS / 2) {
            paused = false;
            for (const client of clients) client.resume();
          }
          yield event;
          continue;
        }
        if (failure) throw failure;
        if (exitCode !== null && open === 0) return yield { type: "exit", exit_code: exitCode };
        await new Promise<void>((resolve) => (wake = resolve));
        wake = null;
      }
    } finally {
      close();
    }
  }
  return events();
}
