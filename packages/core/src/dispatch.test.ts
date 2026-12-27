import { describe, expect, test } from "bun:test";
import { JobId } from "./ids";
import { hintKick, kickKey, localFactoryRequested, RETRY, SCHEMA_WAIT_SHARE, schemaWaitMs, TASK_TIMEOUT_SECONDS, type TaskName, WAKE_REKICK_MS, wakeKick, watchHintKick } from "./dispatch";

describe("wakeKick", () => {
  const job = JobId.parse("dashboard:j1");
  const wakeAt = new Date("2026-11-26T10:00:00Z");
  const key = (minutesLate: number) => kickKey(job, wakeKick(wakeAt, new Date(wakeAt.getTime() + minutesLate * 60_000)));

  test("every tick within 15 min of a wake gives one key, so overlapping ticks start one reactor", () => {
    expect(new Set([0, 1, 2, 14].map(key))).toEqual(new Set([`advanceJob:${job}:wake:${wakeAt.getTime()}`]));
  });

  test("a wake still due 15 min on gets a new key, so a reactor that failed for good is started again", () => {
    expect(key(WAKE_REKICK_MS / 60_000)).toBe(`advanceJob:${job}:wake:${wakeAt.getTime()}+1`);
    expect(key(31)).toBe(`advanceJob:${job}:wake:${wakeAt.getTime()}+2`);
  });
});

describe("watchHintKick", () => {
  test("a watched merge's hints start one run per 30 s, where an open PR's start one per 5 s", () => {
    const job = JobId.parse("dashboard:j1");
    const at = (seconds: number) => new Date(Date.UTC(2026, 10, 27, 10, 0, seconds));
    const keys = (kick: (now: Date) => ReturnType<typeof hintKick>) => new Set(Array.from({ length: 60 }, (_, s) => kickKey(job, kick(at(s))))).size;
    expect(keys(watchHintKick), "a push to main every second for a minute").toBe(2);
    expect(keys(hintKick)).toBe(12);
  });
});

test.each([
  [{ FACTORY_LOCAL_DEV: "true" }, true],
  [{ FACTORY_LOCAL_DEV: "true", FACTORY_ENV: "production" }, false],
  [{}, false],
])("local workflows are requested for %p: %p", (env, expected) => {
  expect(localFactoryRequested(env)).toBe(expected);
});

describe("schemaWaitMs", () => {
  test("a task with no retry and no schedule waits up to 2 min for web's migrate, a retried or scheduled one 30 s, each at most a quarter of its timeout", () => {
    const waits = Object.fromEntries((Object.keys(RETRY) as TaskName[]).map((task) => [task, schemaWaitMs(task) / 1_000]));
    expect(waits).toEqual({
      runTurn: 30, openPr: 30, advanceJob: 30, reconcile: 30, configureWebhook: 30, runCommand: 75, connectLogin: 120, syncRepo: 30, buildBaseSnapshot: 120,
      runChecks: 30, buildWarmSnapshot: 120, ingestSource: 30, pollSources: 30, retention: 30, connectLinear: 30, connectSlack: 15, slackSync: 30,
    });
  });

  test("every task keeps at least three quarters of its timeout for its work after the longest wait", () => {
    for (const task of Object.keys(RETRY) as TaskName[]) expect(TASK_TIMEOUT_SECONDS[task] * 1_000 - schemaWaitMs(task), task).toBeGreaterThanOrEqual(TASK_TIMEOUT_SECONDS[task] * 1_000 * (1 - SCHEMA_WAIT_SHARE));
  });
});
