import { computeUsd, type CredentialSource, type FailureCause, formatRate, knownSpendUsd, type ModelSpend, type SpendLine, SCREENSHOT_LIMITS, type Stage, type ScreenshotRejection, totalTokens, type TurnMetering, type TurnOutcome, type TurnState, type TurnTokens } from "@factory/core";

const usd2 = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** The one money rule: two decimals, `<$0.01` for a nonzero amount under a cent. `preciseUsd` keeps four decimals for a hover title. */
export const formatUsd = (usd: number) => (usd === 0 ? "$0.00" : usd < 0.01 ? "<$0.01" : usd2.format(usd));

export const preciseUsd = (usd: number) => `$${usd.toFixed(4)}`;

/** An estimate gets `~`, except where `<$0.01` or `$0.00` already says how much. */
export const estimateUsd = (usd: number) => (usd < 0.01 ? formatUsd(usd) : `~${formatUsd(usd)}`);

/** Token-only turns are "unpriced"; turns that reported neither cost nor tokens are "not metered". */
export const UNPRICED = "unpriced";
export const NOT_METERED = "not metered";

/** What a model spend leaves out, as flags, so a sum of buckets can be classified the same way as one line. */
export interface Missing {
  tokens: boolean;
  unmetered: boolean;
}

export const missingOf = (model: ModelSpend): Missing => ({ tokens: (model.usd === null ? model.tokens : model.unpricedTokens) !== null, unmetered: model.unmeteredTurns > 0 });

/** The one classification of left-out turns: `unpriced` for tokens with no price, `not metered` for neither, both when both. Null when nothing is left out. */
export function missingLabel({ tokens, unmetered }: Missing): string | null {
  if (tokens && unmetered) return `${UNPRICED} + ${NOT_METERED}`;
  return tokens ? UNPRICED : unmetered ? NOT_METERED : null;
}

export function formatTokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 999_950) return `${(n / 1000).toFixed(1)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

export interface SpendText {
  text: string;
  title: string | null;
}

export const formatCount = (n: number) => n.toLocaleString("en-US");
const count = formatCount;

export const tokensTitle = (t: TurnTokens) => `${count(t.input)} in, ${count(t.output)} out, ${count(t.cacheRead)} cache read, ${count(t.cacheWrite)} cache write`;

const tokensText = (t: TurnTokens) => `${formatTokens(totalTokens(t))} tokens`;

const priceTitle = (usd: number, tokens: TurnTokens | null) => [usd > 0 && usd < 0.01 ? preciseUsd(usd) : null, tokens && tokensTitle(tokens)].filter(Boolean).join(". ") || null;

export function meteringText(metering: TurnMetering): SpendText {
  switch (metering.kind) {
    case "cost":
      return { text: formatUsd(metering.usd), title: priceTitle(metering.usd, metering.tokens) };
    case "tokens":
      return { text: tokensText(metering.tokens), title: `${tokensTitle(metering.tokens)}. Unpriced: the harness reports no price.` };
    case "not_metered":
      return { text: NOT_METERED, title: "The harness reported no cost and no tokens for this turn." };
  }
}

const turnsText = (n: number) => `${n} ${n === 1 ? "turn" : "turns"}`;

export function modelSpendText(spend: ModelSpend, empty = "No cost yet"): SpendText {
  const unmetered = spend.unmeteredTurns > 0 ? `${turnsText(spend.unmeteredTurns)} ${NOT_METERED}` : null;
  const parts = [spend.usd === null ? null : formatUsd(spend.usd), spend.unpricedTokens && tokensText(spend.unpricedTokens), unmetered].filter((p) => p !== null);
  if (parts.length === 0) return { text: empty, title: null };
  if (parts.length === 1 && unmetered) return { text: NOT_METERED, title: `${unmetered}: the harness reported no cost and no tokens.` };
  const notes = [
    spend.usd !== null && spend.usd > 0 && spend.usd < 0.01 ? preciseUsd(spend.usd) : null,
    spend.tokens && tokensTitle(spend.tokens),
    spend.unpricedTokens && (spend.usd === null ? "Unpriced: the harness reports no price" : `${formatTokens(totalTokens(spend.unpricedTokens))} of them came from ${UNPRICED} turns`),
    unmetered && `${unmetered}: the harness reported no cost and no tokens`,
  ];
  return { text: parts.join(" + "), title: notes.filter((n) => n !== null).join(". ") || null };
}

export const CREDENTIAL_TEXT: Record<CredentialSource, string> = { subscription: "Subscription", api_key: "API key", proxy: "Server key" };

export const computePrice = (seconds: number, usdPerHour: number): string => estimateUsd(computeUsd(seconds, usdPerHour));

/** The known spend of a line: its priced model spend plus the compute estimate, marked `~` when the estimate is in it. With nothing priced and no compute, what `missingLabel` calls the turns. */
export function spendText(line: SpendLine, usdPerHour: number): string {
  const compute = computeUsd(line.computeSeconds, usdPerHour);
  if (line.model.usd === null && compute === 0) return missingLabel(missingOf(line.model)) ?? formatUsd(0);
  const usd = knownSpendUsd(line, usdPerHour);
  return compute === 0 ? formatUsd(usd) : estimateUsd(usd);
}

/** The turns a known spend leaves out: unpriced tokens, and turns not metered at all. Null when every turn has a price. */
export function unpricedText(model: ModelSpend): string | null {
  const tokens = model.usd === null ? model.tokens : model.unpricedTokens;
  const parts = [tokens && `${formatTokens(totalTokens(tokens))} tokens ${UNPRICED}`, model.unmeteredTurns > 0 && `${turnsText(model.unmeteredTurns)} ${NOT_METERED}`].filter(Boolean);
  return parts.length > 0 ? parts.join(", ") : null;
}

export function computeText(seconds: number, usdPerHour: number): SpendText {
  return {
    text: `${computePrice(seconds, usdPerHour)} compute`,
    title: `Estimate: the sandbox was awake about ${formatDuration(seconds * 1000)}, at up to ${formatRate(usdPerHour)}. The factory records no suspend, so each piece of work counts until 15 minutes after it ends.`,
  };
}

export const OUTCOME_TEXT: Record<TurnOutcome, string> = {
  done: "done",
  cancelled: "stopped",
  failed_agent: "the agent failed",
  failed_lost: "the driver was lost",
  failed_start: "could not start",
  failed_protocol: "the driver's log broke protocol",
  failed_sandbox: "the sandbox is gone",
  stopped_deadline: "stopped at the deadline",
  failed_no_github_app: "no GitHub App is set up",
  failed_github_not_installed: "GitHub App not installed",
  failed_not_connected: "the harness is not connected; connect it under Settings, Harnesses",
  failed_setup: "the repository's setup failed",
  interrupted: "interrupted",
};

export function outcomeText(outcome: TurnOutcome, repo: string | null): string {
  if (outcome === "failed_github_not_installed" && repo) return `GitHub App not installed on ${repo}`;
  return OUTCOME_TEXT[outcome];
}

export const STATE_TEXT: Record<TurnState, string> = { pending: "Starting", running: "Running", done: "Done", cancelled: "Stopped", failed: "Failed" };

/** The one line for an ended turn, in the job header, the activity row and the trace: "Turn 2 ended: interrupted". `reason` is `outcomeText`. */
export const turnEndLine = (n: number, reason: string) => `Turn ${n} ended: ${reason}`;

export const turnEndText = (n: number, outcome: TurnOutcome, repo: string | null) => turnEndLine(n, outcomeText(outcome, repo));

/** A span of time: "<1s", "12s", "3m 12s", "2h 5m", "3d 4h". Every duration and running clock uses it. */
export function formatDuration(ms: number): string {
  if (ms > 0 && ms < 1000) return "<1s";
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

/** How long ago, in one unit for a dense row: "12s", "4m", "3h", "2d". */
export function formatAge(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h`;
  return `${Math.floor(h / 24)}d`;
}

/** How long ago, in a sentence or a detail row: "just now", "4m ago". A time that never happened reads `NEVER`. */
export const formatAgo = (ms: number): string => (ms < 60_000 ? "just now" : `${formatAge(ms)} ago`);

export const NEVER = "never";

const formats = new Map<string, Intl.DateTimeFormat>();
function dateFormat(options: Intl.DateTimeFormatOptions, timeZone: string | undefined): Intl.DateTimeFormat {
  const key = JSON.stringify([options, timeZone]);
  let format = formats.get(key);
  if (!format) {
    format = new Intl.DateTimeFormat("en-US", { hourCycle: "h23", ...options, timeZone });
    formats.set(key, format);
  }
  return format;
}

/*
 * Absolute times read in the viewer's zone, so they render in the browser (`LocalTime`); `timeZone` is for tests and for
 * the few UTC times, which say "UTC". 24-hour clock, no seconds, en-US month names.
 */
export const formatClock = (at: Date, timeZone?: string) => dateFormat({ hour: "2-digit", minute: "2-digit" }, timeZone).format(at);

export const formatDate = (at: Date, timeZone?: string) => dateFormat({ month: "short", day: "numeric", year: "numeric" }, timeZone).format(at);

/** "14:05" today, "Dec 13, 23:25" this year, "Dec 13, 2025, 23:25" before. */
export function formatDateTime(at: Date, now: Date, timeZone?: string, withDay = false): string {
  if (!withDay && formatDate(at, timeZone) === formatDate(now, timeZone)) return formatClock(at, timeZone);
  const sameYear = dateFormat({ year: "numeric" }, timeZone).format(at) === dateFormat({ year: "numeric" }, timeZone).format(now);
  const day = sameYear ? dateFormat({ month: "short", day: "numeric" }, timeZone).format(at) : formatDate(at, timeZone);
  return `${day}, ${formatClock(at, timeZone)}`;
}

/** The hover title of every absolute time: the full date, seconds and the zone. */
export function formatFullTime(at: Date, timeZone?: string): string {
  const day = dateFormat({ weekday: "short", month: "short", day: "numeric", year: "numeric" }, timeZone).format(at);
  const parts = dateFormat({ hour: "2-digit", minute: "2-digit", second: "2-digit", timeZoneName: "short" }, timeZone).formatToParts(at);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value ?? "";
  return `${day}, ${part("hour")}:${part("minute")}:${part("second")} ${part("timeZoneName")}`;
}

/**
 * A span between two times. Both ends always carry their day, so neither end reads as "today" next to a dated start:
 * "Nov 14, 00:13 to Dec 14, 00:13". Only when both ends fall on one day does the end drop it: "Dec 14, 09:00 to 17:30".
 */
export function formatRange(from: Date, to: Date, now: Date, timeZone?: string): string {
  const start = formatDateTime(from, now, timeZone, true);
  const end = formatDate(from, timeZone) === formatDate(to, timeZone) ? formatClock(to, timeZone) : formatDateTime(to, now, timeZone, true);
  return `${start} to ${end}`;
}

/** Whole UTC days, both included: "Jan 1 – Feb 1, 2020", "Dec 1 – 14, 2026", "Dec 30, 2025 – Jan 2, 2026". */
export function formatDayRange(firstDay: Date, lastDay: Date): string {
  const utc = (options: Intl.DateTimeFormatOptions) => dateFormat(options, "UTC");
  const year = (at: Date) => utc({ year: "numeric" }).format(at);
  if (year(firstDay) !== year(lastDay)) return `${formatDate(firstDay, "UTC")} – ${formatDate(lastDay, "UTC")}`;
  if (utc({ month: "short" }).format(firstDay) === utc({ month: "short" }).format(lastDay)) {
    if (firstDay.getUTCDate() === lastDay.getUTCDate()) return formatDate(firstDay, "UTC");
    return `${utc({ month: "short", day: "numeric" }).format(firstDay)} – ${lastDay.getUTCDate()}, ${year(lastDay)}`;
  }
  return `${utc({ month: "short", day: "numeric" }).format(firstDay)} – ${formatDate(lastDay, "UTC")}`;
}

/** A time the server renders, which cannot know the viewer's zone: "Dec 13, 23:25 UTC". */
export const formatUtc = (at: Date, now: Date) => `${formatDateTime(at, now, "UTC")} UTC`;

export const FAILURE_TEXT: Readonly<Record<FailureCause, string>> = {
  stop: "Stopped",
  closed: "PR closed on GitHub",
  turn_failed: "A turn failed",
  report: "The agent could not do the task",
  watchdog: "Given up by an older factory",
  reclaim: "Given up by an older factory",
};

const mib = (bytes: number) => `${bytes / 2 ** 20} MiB`;

export const SCREENSHOT_REJECTION_TEXT: Readonly<Record<ScreenshotRejection, string>> = {
  missing: "the file was not in the screenshot directory",
  not_regular: "it was not a regular file, such as a link or a folder",
  too_large: `the file was over ${mib(SCREENSHOT_LIMITS.fileBytes)}`,
  over_total: `the screenshots together were over ${mib(SCREENSHOT_LIMITS.totalBytes)}`,
  unreadable: "the file could not be read",
  not_png: "it was not a PNG",
  corrupt_png: "the PNG was damaged",
  oversized_image: `the image was over ${SCREENSHOT_LIMITS.maxEdge} pixels on a side, ${SCREENSHOT_LIMITS.maxPixels / 1_000_000} megapixels, or ${SCREENSHOT_LIMITS.rawBytes / (1024 * 1024)} MiB once decoded`,
  secret: "it looked like it held a secret",
  store_refused: "GitHub refused to store it",
};

/** What the job page and an Inbox card both know about an open Retry job. */
export interface RetryFacts {
  stage: Stage;
  attempt: number;
  retrying: boolean;
  /** The attempt dispatched a PR for some turn, or holds one. */
  prDispatched: boolean;
}

/**
 * What an open Retry job waits for, said the same in the header's pill, the retry card and the Inbox. An attempt that
 * dispatched a PR waits on GitHub first: the reactor reads the branch's PR, and closes an open one as superseded,
 * before attempt n + 1 starts.
 */
export function retryWaitOf({ stage, attempt, retrying, prDispatched }: RetryFacts): string | null {
  if (stage !== "failed" || !retrying) return null;
  return prDispatched ? "Waiting on GitHub" : `Starting attempt ${attempt + 1}`;
}
