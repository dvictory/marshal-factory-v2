import { setTimeout as sleep } from "node:timers/promises";

const MINUTE_MS = 60_000;

export interface EveryMinute {
  signal: AbortSignal;
  onError: (error: unknown) => void;
  now?: () => number;
  wait?: (ms: number, signal: AbortSignal) => Promise<void>;
}

const waitFor = (ms: number, signal: AbortSignal) => sleep(ms, undefined, { signal });

/** The scheduler for a host without systemd: one tick now and one at each minute after, never two at once. A failed tick waits for the next minute. */
export async function everyMinute(tick: () => Promise<void>, { signal, onError, now = Date.now, wait = waitFor }: EveryMinute): Promise<void> {
  while (!signal.aborted) {
    await tick().catch(onError);
    await wait(MINUTE_MS - (now() % MINUTE_MS), signal).catch((error: unknown) => {
      if (!signal.aborted) throw error;
    });
  }
}
