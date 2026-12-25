import { describe, expect, test } from "bun:test";
import { HEALTH, type HealthReadings, healthOf, stepFailure, streakOf, type SweepGroup, tickSteps, worstLevel } from "./health";

const NOW = new Date("2026-12-08T12:00:00Z");
const ago = (ms: number) => new Date(NOW.getTime() - ms);

const HEALTHY: HealthReadings = {
  ingress: "webhook",
  sources: [{ source: "github", last: { at: ago(60_000), event: "issues.labeled", verdict: "filing 7" }, lastDay: 4 }],
  hook: "here",
  connections: [{ provider: "codex", method: "api_key", updatedAt: ago(86_400_000), login: null }],
  serverKey: true,
  tick: { at: ago(30_000), steps: [{ name: "kicks", state: "ran" }, { name: "sweep", state: "skipped" }] },
  cron: null,
  sweep: { at: ago(5 * 60_000), reading: { listed: 3, group: { state: "counted", inGroup: 2, limit: 10 }, swept: {} } },
  base: "ready",
  warm: [{ repo: "acme/web", ready: true, newest: "ready", state: "ready" }],
};

const levels = (readings: HealthReadings) => Object.fromEntries(Object.entries(healthOf(readings, NOW)).map(([section, health]) => [section, health.level]));

describe("healthOf", () => {
  test("a factory that ticks, sweeps, has a key and a ready base is ok everywhere, with no reasons", () => {
    const health = healthOf(HEALTHY, NOW);
    expect(levels(HEALTHY)).toEqual({ sources: "ok", connections: "ok", sandboxes: "ok", reconcile: "ok", snapshots: "ok" });
    expect(Object.values(health).flatMap((section) => section.reasons)).toEqual([]);
  });

  test("a tick older than 3 minutes and a sweep older than 25 minutes warn, and exactly at the threshold do not", () => {
    expect(levels({ ...HEALTHY, tick: { at: ago(HEALTH.tickStaleMs), steps: [] } }).reconcile).toBe("ok");
    const stale = { ...HEALTHY, tick: { at: ago(HEALTH.tickStaleMs + 1), steps: [] }, sweep: { ...HEALTHY.sweep!, at: ago(HEALTH.sweepStaleMs + 60_000) } };
    expect(healthOf(stale, NOW).reconcile).toEqual({ level: "warn", reasons: ["The last tick was 3 minutes ago.", "The last sweep was 26 minutes ago."] });
  });

  test("a tick older than 15 minutes is an error that points at the cron job, and exactly at 15 minutes it only warns", () => {
    expect(levels({ ...HEALTHY, tick: { at: ago(HEALTH.tickDeadMs), steps: [] } }).reconcile).toBe("warn");
    expect(healthOf({ ...HEALTHY, tick: { at: ago(3 * 3_600_000), steps: [] } }, NOW).reconcile).toEqual({
      level: "error",
      reasons: ["Reconcile has not ticked for 180 minutes. Check factory-reconcile.timer on the host."],
    });
  });

  test("while the cron runs each minute, reconcile may rest up to the sweep cadence before its tick counts as stale", () => {
    const resting = { ...HEALTHY, cron: { at: ago(30_000) }, tick: { at: ago(10 * 60_000 + HEALTH.tickStaleMs), steps: [] } };
    expect(levels(resting).reconcile).toBe("ok");
    expect(healthOf({ ...resting, tick: { at: ago(10 * 60_000 + HEALTH.tickStaleMs + 60_000), steps: [] } }, NOW).reconcile).toEqual({ level: "warn", reasons: ["The last tick was 14 minutes ago."] });
    expect(healthOf({ ...resting, cron: { at: ago(HEALTH.tickStaleMs + 60_000) } }, NOW).reconcile).toEqual({ level: "warn", reasons: ["factory-reconcile.timer last ran 4 minutes ago."] });
    expect(healthOf({ ...resting, cron: { at: ago(HEALTH.tickDeadMs + 60_000) } }, NOW).reconcile.level).toBe("error");
  });

  test("a factory whose reconcile never ticked is an error, a step's first failure warns with its kind and no message, and a repeated failure is an error", () => {
    expect(healthOf({ ...HEALTHY, tick: null }, NOW).reconcile.level).toBe("error");
    const lastAt = ago(0).toISOString();
    const failing = (since: Date) => ({ ...HEALTHY, tick: { at: ago(0), steps: [{ name: "sweep", state: "failed" as const, failure: { kind: "DrizzleQueryError", message: "Failed query: select secret", since: since.toISOString(), lastAt } }] } });
    expect(healthOf(failing(ago(0)), NOW).reconcile).toEqual({ level: "warn", reasons: ["The sweep step failed (DrizzleQueryError)."] });
    expect(healthOf(failing(ago(10 * 60_000)), NOW).reconcile).toEqual({ level: "error", reasons: ["The sweep step has failed on every run for 10 minutes (DrizzleQueryError)."] });
  });

  test("a step that runs every 10 minutes keeps its failure through the minutes it skips", () => {
    const at = (minute: number) => new Date(Date.UTC(2026, 11, 8, 12, minute));
    const failed = { kind: "Error", error: "Incus 500" };
    const reconcileAt = (minute: number, steps: ReturnType<typeof tickSteps>) => healthOf({ ...HEALTHY, tick: { at: at(minute), steps }, sweep: { ...HEALTHY.sweep!, at: at(minute) } }, at(minute)).reconcile;
    const first = tickSteps({ sweep: failed }, [], at(0));
    const afterFirst = tickSteps({ sweep: "not_this_minute" }, first, at(5));
    const second = tickSteps({ sweep: failed }, afterFirst, at(10));
    const afterSecond = tickSteps({ sweep: "not_this_minute" }, second, at(15));
    expect(reconcileAt(5, afterFirst)).toEqual({ level: "warn", reasons: ["The sweep step failed (Error)."] });
    expect(reconcileAt(15, afterSecond)).toEqual({ level: "error", reasons: ["The sweep step has failed on every run for 10 minutes (Error)."] });
    expect(reconcileAt(25, tickSteps({ sweep: "not_this_minute" }, tickSteps({ sweep: { listed: 0 } }, afterSecond, at(20)), at(25))).level, "a run that succeeds ends the streak").toBe("ok");
  });

  test("an unreadable group limit warns, no limit is ok, and a malformed group id is an error", () => {
    const sandboxes = (group: SweepGroup) => healthOf({ ...HEALTHY, sweep: { at: ago(0), reading: { listed: 2, group, swept: {} } } }, NOW).sandboxes;
    expect(sandboxes({ state: "counted", inGroup: 2, limit: "none" }).level).toBe("ok");
    expect(sandboxes({ state: "counted", inGroup: 2, limit: "unreadable" })).toEqual({ level: "warn", reasons: ["The sandbox host reported a limit for the group that the factory cannot read, so the count is not judged against it."] });
    expect(sandboxes({ state: "invalid_id" }).level).toBe("error");
  });

  test("sandboxes warn from 80% of the group's limit and are an error at it; an unknown limit is ok", () => {
    const at = (inGroup: number, limit: number | "none") => levels({ ...HEALTHY, sweep: { at: ago(0), reading: { listed: inGroup + 5, group: { state: "counted", inGroup, limit }, swept: {} } } }).sandboxes;
    expect([at(7, 10), at(8, 10), at(10, 10), at(12, 10), at(50, "none")]).toEqual(["ok", "warn", "error", "error", "ok"]);
    expect(levels({ ...HEALTHY, sweep: null }).sandboxes).toBe("warn");
  });

  test("a group that is missing from the workspace or whose list failed warns instead of reading as ok", () => {
    const group = (state: "not_listed" | "list_failed") => healthOf({ ...HEALTHY, sweep: { at: ago(0), reading: { listed: 2, group: { state }, swept: {} } } }, NOW).sandboxes;
    expect(group("not_listed")).toEqual({ level: "warn", reasons: ["The factory's sandbox group is not on the sandbox host, so its limit is unknown. Check FACTORY_SANDBOX_GROUP_ID."] });
    expect(group("list_failed")).toEqual({ level: "warn", reasons: ["The sandbox host did not answer, so the group's count and limit are unknown."] });
  });

  test("a count older than the sweep threshold says it may be out of date, on top of what the count itself says", () => {
    const old = (inGroup: number) => healthOf({ ...HEALTHY, sweep: { at: ago(HEALTH.sweepStaleMs + 60_000), reading: { listed: 9, group: { state: "counted", inGroup, limit: 10 }, swept: {} } } }, NOW).sandboxes;
    expect(old(2)).toEqual({ level: "warn", reasons: ["The count is 26 minutes old, so it may be out of date."] });
    expect(old(10).level).toBe("error");
  });

  test("a webhook pointed elsewhere or missing is an error, an unreadable one warns, and a member's unread hook judges deliveries only", () => {
    expect(["here", "no_app", "elsewhere", "missing", "unknown"].map((hook) => levels({ ...HEALTHY, hook: hook as HealthReadings["hook"] }).sources)).toEqual(["ok", "error", "error", "error", "warn"]);
    expect(levels({ ...HEALTHY, hook: "not_asked" }).sources).toBe("ok");
    expect(healthOf({ ...HEALTHY, hook: "not_asked", sources: [{ source: "github", last: null, lastDay: 0 }] }, NOW).sources).toEqual({ level: "warn", reasons: ["GitHub has delivered nothing yet."] });
  });

  test("a quiet day is not a problem: a GitHub delivery older than 24 hours is still ok", () => {
    expect(levels({ ...HEALTHY, sources: [{ source: "github", last: { at: ago(3 * 86_400_000), event: "push", verdict: "no job" }, lastDay: 0 }] }).sources).toBe("ok");
  });

  test("no connection and no server key is an error; either one alone is ok", () => {
    expect(levels({ ...HEALTHY, connections: [], serverKey: false }).connections).toBe("error");
    expect(levels({ ...HEALTHY, connections: [], serverKey: true }).connections).toBe("ok");
    expect(levels({ ...HEALTHY, serverKey: false }).connections).toBe("ok");
  });

  test("a failed or exhausted base is an error, a missing or building one warns, and a warm build that failed with nothing ready warns", () => {
    expect((["ready", "building", "not_started", "failed", "exhausted"] as const).map((base) => levels({ ...HEALTHY, base }).snapshots)).toEqual(["ok", "warn", "warn", "error", "error"]);
    expect(levels({ ...HEALTHY, warm: [{ repo: "acme/web", ready: true, newest: "failed", state: "failed" }] }).snapshots, "an older ready snapshot still serves").toBe("ok");
    expect(healthOf({ ...HEALTHY, warm: [{ repo: "acme/web", ready: false, newest: "failed", state: "failed" }] }, NOW).snapshots.level).toBe("warn");
  });
});

describe("tickSteps", () => {
  const at = (minute: number) => new Date(Date.UTC(2026, 11, 8, 12, minute));

  test("reads each stored step as ran, skipped or failed, in the tick's order", () => {
    expect(tickSteps({ kicks: { due: 0, kicked: 0, lagMs: null }, sweep: { kind: "Error", error: "Incus 500" }, poll: "not_this_minute" }, [], at(0))).toEqual([
      { name: "kicks", state: "ran" },
      { name: "sweep", state: "failed", failure: { kind: "Error", message: "Incus 500", since: at(0).toISOString(), lastAt: at(0).toISOString() } },
      { name: "poll", state: "skipped" },
    ]);
  });

  test("keeps only the first line of a failure's message, at most 200 characters", () => {
    const [query] = tickSteps({ kicks: stepFailure(Object.assign(new Error("Failed query: select * from jobs\nparams: ghp_secret,42"), { name: "DrizzleQueryError" })) }, [], at(0));
    expect(query).toMatchObject({ failure: { kind: "DrizzleQueryError", message: "Failed query: select * from jobs" } });
    const [long] = tickSteps({ kicks: stepFailure(new Error("x".repeat(500))) }, [], at(0));
    expect(long?.state === "failed" ? long.failure.message.length : 0).toBe(HEALTH.stepMessageChars);
    expect(tickSteps({ kicks: stepFailure("a thrown string") }, [], at(0))[0]).toMatchObject({ failure: { kind: "Error", message: "a thrown string" } });
  });

  test("a streak of failures keeps its first run's time across skipped minutes and ends when the step runs", () => {
    const failed = { kind: "Error", error: "Incus 500" };
    const first = tickSteps({ sweep: failed }, [], at(0));
    const skipped = tickSteps({ sweep: "not_this_minute" }, first, at(1));
    const again = tickSteps({ sweep: failed }, skipped, at(10));
    const ran = tickSteps({ sweep: { listed: 0 } }, again, at(20));
    const fresh = tickSteps({ sweep: failed }, ran, at(30));
    expect([skipped, again, fresh].map((steps) => streakOf(steps[0])?.since)).toEqual([at(0).toISOString(), at(0).toISOString(), at(30).toISOString()]);
    expect(ran).toEqual([{ name: "sweep", state: "ran" }]);
    expect(tickSteps({ sweep: failed }, first, at(0)), "a retried tick keeps its streak at its own minute").toEqual(first);
  });
});

test("worstLevel picks the most severe level, and ok for none", () => {
  expect([worstLevel([]), worstLevel(["ok", "warn"]), worstLevel(["warn", "error", "ok"])]).toEqual(["ok", "warn", "error"]);
});
