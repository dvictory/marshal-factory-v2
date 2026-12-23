import type { Ingress } from "./deployment";
import { z } from "zod";
import type { LoginState } from "./connect-login";
import type { ConnectionMethod, ProviderId } from "./harness";
import type { Source } from "./ids";
import { RECONCILE_CADENCE } from "./reconcile-gate";
import type { BaseSnapshotPhase } from "./setup";
import type { WarmSnapshotState } from "./snapshot-build";
import { SWEEP_REASONS } from "./sweep";

export const HEALTH = { tickStaleMs: 3 * 60_000, tickDeadMs: 15 * 60_000, sweepStaleMs: 25 * 60_000, sandboxWarnShare: 0.8, stepMessageChars: 200 } as const;

export const HEARTBEAT_NAMES = ["reconcile", "sweep", "cron"] as const;
export type HeartbeatName = (typeof HEARTBEAT_NAMES)[number];

export const GroupLimit = z.union([z.number().int().positive(), z.literal("none"), z.literal("unreadable")]);
export type GroupLimit = z.infer<typeof GroupLimit>;

export const SweepGroup = z.discriminatedUnion("state", [
  z.object({ state: z.literal("counted"), inGroup: z.number().int().nonnegative(), limit: GroupLimit }),
  z.object({ state: z.literal("not_listed") }),
  z.object({ state: z.literal("list_failed") }),
  z.object({ state: z.literal("invalid_id") }),
]);
export type SweepGroup = z.infer<typeof SweepGroup>;

export const SweepReading = z.object({
  listed: z.number().int().nonnegative(),
  group: SweepGroup,
  swept: z.partialRecord(z.enum(SWEEP_REASONS), z.number().int().positive()),
});
export type SweepReading = z.infer<typeof SweepReading>;

const Instant = z.iso.datetime({ offset: true });

export const FailureStreak = z.object({ kind: z.string(), message: z.string(), since: Instant, lastAt: Instant });
export type FailureStreak = z.infer<typeof FailureStreak>;

export const TickStep = z.discriminatedUnion("state", [
  z.object({ name: z.string(), state: z.literal("ran") }),
  z.object({ name: z.string(), state: z.literal("skipped"), failure: FailureStreak.optional() }),
  z.object({ name: z.string(), state: z.literal("failed"), failure: FailureStreak }),
]);
export type TickStep = z.infer<typeof TickStep>;
export const TickSteps = z.array(TickStep);

export type StepFailure = { kind: string; error: string };

export const stepFailure = (error: unknown): StepFailure => (error instanceof Error ? { kind: error.name, error: error.message } : { kind: "Error", error: String(error) });

const failure = (result: unknown): StepFailure | null =>
  typeof result === "object" && result !== null && "kind" in result && "error" in result && typeof result.kind === "string" && typeof result.error === "string"
    ? { kind: result.kind, error: result.error }
    : null;

/** The first line only, since a failed query's later lines hold its parameters. */
const shortMessage = (message: string): string => {
  const line = message.split("\n", 1)[0]?.trim() ?? "";
  return line.length > HEALTH.stepMessageChars ? `${line.slice(0, HEALTH.stepMessageChars - 1)}…` : line;
};

export const streakOf = (step: TickStep | undefined): FailureStreak | undefined => (step?.state === "ran" ? undefined : step?.failure);

export function tickSteps(tick: Record<string, unknown>, previous: readonly TickStep[], at: Date): TickStep[] {
  return Object.entries(tick).map(([name, result]): TickStep => {
    const streak = streakOf(previous.find((step) => step.name === name));
    if (result === "not_this_minute") return streak ? { name, state: "skipped", failure: streak } : { name, state: "skipped" };
    const failed = failure(result);
    if (!failed) return { name, state: "ran" };
    const lastAt = at.toISOString();
    return { name, state: "failed", failure: { kind: failed.kind, message: shortMessage(failed.error), since: streak?.since ?? lastAt, lastAt } };
  });
}

export type HookReading = "not_asked" | "no_app" | "here" | "elsewhere" | "missing" | "unknown";

export interface SourceReading {
  source: Source;
  last: { at: Date; event: string; verdict: string } | null;
  lastDay: number;
}

export interface ConnectionReading {
  provider: ProviderId;
  method: ConnectionMethod;
  updatedAt: Date;
  login: LoginState | null;
}

export interface WarmReading {
  repo: string;
  ready: boolean;
  newest: "building" | "ready" | "failed" | "gone";
  /** The same state /repos shows, from `warmSnapshotState`. */
  state: WarmSnapshotState;
}

export interface HealthReadings {
  ingress: Ingress;
  sources: readonly SourceReading[];
  hook: HookReading;
  connections: readonly ConnectionReading[];
  serverKey: boolean;
  tick: { at: Date; steps: readonly TickStep[] } | null;
  /** The cron's last minute, which starts reconcile only when something is due. Null before the cron recorded one. */
  cron: { at: Date } | null;
  sweep: { at: Date; reading: SweepReading } | null;
  base: BaseSnapshotPhase;
  warm: readonly WarmReading[];
}

export type HealthLevel = "ok" | "warn" | "error";
export const HEALTH_SECTIONS = ["sources", "connections", "sandboxes", "reconcile", "snapshots"] as const;
export type HealthSection = (typeof HEALTH_SECTIONS)[number];

export interface SectionHealth {
  level: HealthLevel;
  reasons: string[];
}

export type Health = Record<HealthSection, SectionHealth>;

type Finding = { level: Exclude<HealthLevel, "ok">; reason: string };

const RANK: Record<HealthLevel, number> = { ok: 0, warn: 1, error: 2 };

export const worstLevel = (levels: readonly HealthLevel[]): HealthLevel => levels.reduce<HealthLevel>((worst, level) => (RANK[level] > RANK[worst] ? level : worst), "ok");

const sectionOf = (findings: readonly (Finding | null)[]): SectionHealth => {
  const found = findings.filter((finding): finding is Finding => finding !== null);
  return { level: worstLevel(found.map((finding) => finding.level)), reasons: found.map((finding) => finding.reason) };
};

const warn = (reason: string): Finding => ({ level: "warn", reason });
const error = (reason: string): Finding => ({ level: "error", reason });
const minutes = (ms: number) => {
  const n = Math.floor(ms / 60_000);
  return n === 1 ? "1 minute" : `${n} minutes`;
};

const HOOK: Record<HookReading, Finding | null> = {
  not_asked: null,
  no_app: error("No GitHub App is set up, so GitHub delivers nothing."),
  here: null,
  elsewhere: error("The GitHub App sends its webhooks to another URL."),
  missing: error("The GitHub App has no webhook."),
  unknown: warn("GitHub did not answer, so the webhook state is unknown."),
};

function sources(r: HealthReadings): SectionHealth {
  // A polling factory reads GitHub itself, so a webhook that is missing or silent is how it is meant to be.
  if (r.ingress === "poll") return sectionOf([r.hook === "no_app" ? error("No GitHub App is set up, so the factory cannot read GitHub.") : null]);
  const github = r.sources.find((source) => source.source === "github");
  return sectionOf([HOOK[r.hook], github?.last ? null : warn("GitHub has delivered nothing yet.")]);
}

function connections(r: HealthReadings): SectionHealth {
  return sectionOf([r.connections.length === 0 && !r.serverKey ? error("No harness is connected and Claude has no server key, so no job can run.") : null]);
}

const GROUP: Record<Exclude<SweepGroup["state"], "counted">, Finding> = {
  not_listed: warn("The factory's sandbox group is not on the sandbox host, so its limit is unknown. Check FACTORY_SANDBOX_GROUP_ID."),
  list_failed: warn("The sandbox host did not answer, so the group's count and limit are unknown."),
  invalid_id: error("FACTORY_SANDBOX_GROUP_ID is not a sandbox group id (sbg-…), so no sandbox can start. Fix it in the host's factory.env."),
};

function groupFinding(group: SweepGroup): Finding | null {
  if (group.state !== "counted") return GROUP[group.state];
  const { inGroup, limit } = group;
  if (limit === "none") return null;
  if (limit === "unreadable") return warn("The sandbox host reported a limit for the group that the factory cannot read, so the count is not judged against it.");
  if (inGroup >= limit) return error(`${inGroup} live sandboxes fill the group's limit of ${limit}, so new turns wait.`);
  return inGroup >= Math.ceil(limit * HEALTH.sandboxWarnShare) ? warn(`${inGroup} of the group's ${limit} sandboxes are live.`) : null;
}

function sandboxes(r: HealthReadings, now: Date): SectionHealth {
  if (!r.sweep) return sectionOf([warn("No sweep has recorded a sandbox count yet.")]);
  const age = now.getTime() - r.sweep.at.getTime();
  return sectionOf([groupFinding(r.sweep.reading.group), age > HEALTH.sweepStaleMs ? warn(`The count is ${minutes(age)} old, so it may be out of date.`) : null]);
}

/** `restMs` is how long reconcile may rest between ticks while the cron finds nothing due. */
function tickFinding(tickAge: number, restMs: number): Finding | null {
  if (tickAge - restMs > HEALTH.tickDeadMs) return error(`Reconcile has not ticked for ${minutes(tickAge)}. Check factory-reconcile.timer on the host.`);
  return tickAge - restMs > HEALTH.tickStaleMs ? warn(`The last tick was ${minutes(tickAge)} ago.`) : null;
}

function cronFinding(cronAge: number): Finding | null {
  if (cronAge > HEALTH.tickDeadMs) return error(`factory-reconcile.timer has not run for ${minutes(cronAge)}. Check it on the host.`);
  return cronAge > HEALTH.tickStaleMs ? warn(`factory-reconcile.timer last ran ${minutes(cronAge)} ago.`) : null;
}

function stepFinding(step: TickStep): Finding | null {
  const streak = streakOf(step);
  if (!streak) return null;
  const streakMs = new Date(streak.lastAt).getTime() - new Date(streak.since).getTime();
  return streakMs > 0 ? error(`The ${step.name} step has failed on every run for ${minutes(streakMs)} (${streak.kind}).`) : warn(`The ${step.name} step failed (${streak.kind}).`);
}

function reconcile(r: HealthReadings, now: Date): SectionHealth {
  if (!r.tick) return sectionOf([error("Reconcile has never recorded a tick. Check factory-reconcile.timer on the host.")]);
  const { at, steps } = r.tick;
  const tickAge = now.getTime() - at.getTime();
  const sweepAge = r.sweep ? now.getTime() - r.sweep.at.getTime() : null;
  return sectionOf([
    r.cron ? cronFinding(now.getTime() - r.cron.at.getTime()) : null,
    tickFinding(tickAge, r.cron ? RECONCILE_CADENCE.sweepEveryMinutes * 60_000 : 0),
    ...steps.map(stepFinding),
    sweepAge === null ? warn("No sweep has run yet.") : sweepAge > HEALTH.sweepStaleMs ? warn(`The last sweep was ${minutes(sweepAge)} ago.`) : null,
  ]);
}

const BASE: Record<BaseSnapshotPhase, Finding | null> = {
  ready: null,
  building: warn("The base snapshot is building. Jobs wait for it."),
  not_started: warn("No base snapshot is built yet. Jobs wait for it."),
  failed: error("The last base snapshot build failed. Reconcile tries again."),
  exhausted: error("Three base snapshot builds failed in a row. Read the error below and click Build again."),
};

function snapshots(r: HealthReadings): SectionHealth {
  const failedWarm = r.warm.filter((repo) => !repo.ready && repo.newest === "failed").map((repo) => repo.repo);
  return sectionOf([BASE[r.base], failedWarm.length > 0 ? warn(`The warm snapshot build failed for ${failedWarm.join(", ")}. Jobs there start from the base.`) : null]);
}

export function healthOf(readings: HealthReadings, now: Date): Health {
  return { sources: sources(readings), connections: connections(readings), sandboxes: sandboxes(readings, now), reconcile: reconcile(readings, now), snapshots: snapshots(readings) };
}
