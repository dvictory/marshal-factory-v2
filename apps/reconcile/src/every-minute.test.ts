import { expect, test } from "bun:test";
import { everyMinute } from "./every-minute";

test("the local scheduler ticks at once and then on each minute, and a failed tick does not end it", async () => {
  const stopping = new AbortController();
  const at: number[] = [];
  const failures: unknown[] = [];
  let clock = 90_500;
  await everyMinute(
    async () => {
      at.push(clock);
      if (at.length === 2) throw new Error("Postgres is restarting");
      if (at.length === 4) stopping.abort();
      clock += 1_200;
    },
    { signal: stopping.signal, onError: (error) => failures.push(error), now: () => clock, wait: async (ms) => void (clock += ms) },
  );
  expect(at).toEqual([90_500, 120_000, 180_000, 240_000]);
  expect(failures).toEqual([new Error("Postgres is restarting")]);
});

test("stopping ends the wait between ticks at once", async () => {
  const stopping = new AbortController();
  let ticks = 0;
  const running = everyMinute(async () => void ticks++, { signal: stopping.signal, onError: () => {} });
  await Bun.sleep(5);
  stopping.abort();
  await running;
  expect(ticks).toBe(1);
});
