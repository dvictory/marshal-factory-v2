import {
  type ActionState,
  ActorId,
  foldReactorFailure,
  NO_REACTOR_FAILURES,
  type ReactorFailures,
  REACTOR_STUCK_AFTER,
  reactorFailureText,
  addModelSpend,
  clockWith,
  awakeSeconds,
  jobAwake,
  isTerminalTurn,
  meteringOf,
  type ModelSpend,
  modelSpendOf,
  NO_SANDBOX_CLOCK,
  type SandboxClock,
  type TurnMetering,
  type TurnTokens,
  agentQuestionId,
  type CommandFact,
  type CommandId,
  type CredentialSource,
  type CommandOutcome,
  commandsOf,
  endsHold,
  type Answer,
  answerText,
  type ControlKind,
  type ControlReason,
  controlOf,
  type DecisionRow,
  type EvidenceCheck,
  DEFAULT_JOB_HARNESS,
  type EffectResult,
  type FailureCause,
  factoryQuestionId,
  isFailureCause,
  isAfter,
  shortSha,
  JOB_START,
  type HarnessFrom,
  type JobHarness,
  type JobCursor,
  OUTCOMES,
  parseCursor,
  type Question,
  reportMoveId,
  sanitizeDisplay,
  type QuestionId,
  type RetryRecord,
  type RetryRow,
  type Stage,
  type StoredCause,
  type TurnId,
  type TurnOutcome,
  type TurnState,
  type WatchEnd,
  type WatchRow,
  supersededHead,
} from "@factory/core";
import type { FeedEvent } from "@factory/db";
import { type Activity, activityOf, clip, clockEventOf, clockFactsOf, driverTokens, isRetriablePrFailure, type PrEvidence, type PrRequest, prFailureQuestion, type StageReport, type StoredPrFailure } from "@factory/events";
import { type RetryClose, retryRefusedText, type RetryRefusal } from "../jobs/refusals";
import { type AttemptTrace, EMPTY_TRACE, traceCallEnded, traceWith } from "./attempt-trace";
import { outcomeText, type RetryFacts } from "./format";

export type TurnMark = { phase: "requested"; prompt: string } | { phase: "started"; sandboxId: string; credential: CredentialSource | null } | { phase: "resumed"; generation: number } | { phase: "ended"; outcome: TurnOutcome; text: string; metering: TurnMetering };

export type Diff = { path: string; added: number; removed: number };

/** A tool call's state. `interrupted`: its turn ended before the agent reported the call finished, so it will never finish. */
export type ToolStatus = "running" | "completed" | "failed" | "interrupted";

/** The stages a job walks from filing to merge. `waiting` and `failed` are not on it: they halt the job at one of these. */
export const MAIN_PATH = ["queued", "triage", "investigating", "implementing", "verifying", "pr", "merged"] as const satisfies readonly Stage[];
export type PathStage = (typeof MAIN_PATH)[number];

export const onPath = (stage: Stage): stage is PathStage => (MAIN_PATH as readonly Stage[]).includes(stage);

/**
 * The main-path stage after a row: a stage move or an agent report onto the path moves it, and an attempt starts over
 * at queued. A resume, which parks an answered job in Queued until its turn starts, leaves the agent at the stage it
 * waited on, so it does not move it.
 */
export function pathStageAfter(stage: PathStage, item: TimelineItem): PathStage {
  if (item.kind === "attempt") return "queued";
  if (item.kind === "stage" && item.cause === "resume") return stage;
  if (item.kind === "stage" && onPath(item.to)) return item.to;
  if (item.kind === "report" && onPath(item.report.stage)) return item.report.stage;
  return stage;
}

/** The attempt's walk with one more row: each stage the row enters is appended, so a stage entered again appears again. */
export function walkPath(path: readonly PathStage[], item: TimelineItem): PathStage[] {
  if (item.kind === "attempt") return ["queued"];
  const last = path.at(-1) ?? "queued";
  const next = pathStageAfter(last, item);
  return next === last ? [...path] : [...path, next];
}

/** The newest PR request of the attempt: which turn asked, and the title it asked with. */
export interface PrRequestFact {
  turn: TurnId;
  title: string | null;
}

/** The agent's newest assistant message of the attempt, as it streamed in so far. */
export interface LatestMessage {
  turn: TurnId;
  messageId: string;
  text: string;
  clipped: boolean;
}

export type TimelineItem = { key: string; at: string } & (
  | { kind: "queued"; title: string; repo: string }
  | { kind: "stage"; from: Stage; to: Stage; cause: StoredCause }
  | { kind: "stage_refused"; from: Stage; to: Stage; reason: string }
  | { kind: "turn"; turn: TurnId; n: number; mark: TurnMark }
  | { kind: "message"; turn: TurnId; messageId: string; role: "assistant" | "thought"; text: string; clipped: boolean }
  | { kind: "tool"; turn: TurnId; callId: string; title: string; toolKind: string; status: ToolStatus; input: string; output: string | null; diffs: Diff[]; endedAt: string | null }
  | { kind: "plan"; turn: TurnId; entries: { content: string; status: string }[] }
  | { kind: "report"; turn: TurnId; report: StageReport }
  | { kind: "pr"; turn: TurnId; request: PrRequest | null }
  | { kind: "pr_opened"; turn: TurnId; number: number; url: string; evidence: PrEvidence | null }
  | { kind: "pr_failed"; turn: TurnId; reason: StoredPrFailure; detail: string }
  | { kind: "setup"; result: { ok: true } | { ok: false; step: string; exitCode: number | null; excerpt: string } }
  | { kind: "checks"; sha: string; checks: EvidenceCheck[]; error: string | null }
  | { kind: "answer"; by: string; text: string }
  | { kind: "control"; control: ControlView }
  | { kind: "notice"; turn: TurnId | null; level: "info" | "warn" | "error"; text: string; actor?: string; detail?: string }
  | ({ kind: "attempt"; n: number } & AttemptStart)
  | { kind: "driver"; how: DriverHow; by: string; driver: string | null; previous: string | null; note: string | null }
);

export type DriverHow = "take_over" | "hand_back" | "force";

export interface DriverView {
  by: ActorId;
  since: string;
  how: Exclude<DriverHow, "hand_back">;
}

export interface AttemptStart {
  by: string;
  note: string | null;
  failure: FailureCause;
  outcome: TurnOutcome | null;
  pr: AttemptRow["pr"];
}

/** An earlier attempt's row comes from its retry record, the current one's from the live view. */
export interface AttemptRow {
  n: number;
  cause: FailureCause | null;
  outcome: TurnOutcome | null;
  pr: { number: number; url: string; closedBy: "factory" | "human" | null } | null;
  model: ModelSpend;
  clock: SandboxClock;
  keepSandboxUntil: string | null;
}

/** A control's states on the page, from facts (contract §3.1): recorded, delivered, then applied, or settled with nothing to act on. */
export type ControlPhase = "recorded" | "delivered" | "applied" | "no_turn" | "superseded_by_stop" | "superseded_by_interrupt";

export interface ControlView {
  id: string;
  kind: ControlKind;
  text: string | null;
  by: string;
  reason: ControlReason;
  phase: ControlPhase;
  /** How a steer was applied: inside its turn, or as a turn of its own after its turn ended without it. */
  appliedAs: "prompt" | "turn" | null;
  /** The attempt's newest turn when the control was recorded: the turn an interrupt is aimed at. Null before any turn. */
  turn: TurnId | null;
}

export type TurnPrResult = { kind: "failed"; reason: StoredPrFailure } | { kind: "opened" };

export interface TurnPr {
  result: TurnPrResult | null;
  retrying: boolean;
  /** Each openPr run settles once, and a run may settle before its dispatch is recorded, so the counts say whether one is in flight. */
  dispatches: number;
  failures: number;
}

export interface TurnSummary {
  id: TurnId;
  n: number;
  state: TurnState;
  outcome: TurnOutcome | null;
  credential: CredentialSource | null;
  costUsd: number | null;
  tokens: TurnTokens | null;
  started: boolean;
  pr: TurnPr | null;
  session: { id: string; reportedBeforeUsd: number; reportedUsd: number | null } | null;
}

export type CommandChunk = { seq: number; stream: "out" | "err"; text: string };

export type CommandPhase = { kind: "requested" } | { kind: "running"; runId: string } | { kind: "ended"; outcome: CommandOutcome; exitCode: number | null; bytes: number; truncated: boolean };

/** One command of the current attempt, with its output in seq order. */
export interface CommandRun {
  id: CommandId;
  text: string;
  by: string;
  requestId: string;
  at: string;
  phase: CommandPhase;
  output: CommandChunk[];
}

/** The current attempt's sandbox facts, read as the board reads its attempts row. */
/** The latest checks.started or checks.finished of the attempt: what the PR stage shows. */
export interface ChecksView {
  sha: string;
  at: string;
  running: boolean;
  checks: EvidenceCheck[];
  error: string | null;
}

export interface SandboxFacts {
  attached: boolean;
  prepared: boolean;
  released: boolean;
}

const NO_SANDBOX: SandboxFacts = { attached: false, prepared: false, released: false };

export type OpenQuestion = Omit<Question, "askedAt">;

/** An answer as recorded, with the request id of the intent that gave it, which tells a tab whether the answer was its own. */
export type GivenAnswer = Omit<Answer, "questionId"> & { requestId: string | null };

/** The job-wide fields and the current attempt's. attempt.started resets every field of the current attempt (contract §0). */
export interface JobView {
  title: string | null;
  harness: JobHarness;
  harnessFrom: HarnessFrom | null;
  repo: string | null;
  prompt: string | null;
  stage: Stage;
  attempt: number;
  earlier: AttemptRow[];
  /** The open Retry job request, until its attempt starts or the reactor refuses it. */
  retry: RetryRow | null;
  retryRefused: (RetryRefusal & { requestId: string }) | null;
  closing: (RetryClose & { effectId: string }) | null;
  failedBy: FailureCause | null;
  question: OpenQuestion | null;
  /** The last waiting report, which becomes the question when its own move lands (the projection's rule). */
  reported: { moveId: string; question: OpenQuestion } | null;
  answers: Partial<Record<QuestionId, GivenAnswer>>;
  controls: Record<string, ControlView>;
  /** control.received per control id: the turn and the turn stream seq it was received at. */
  received: Record<string, { turn: TurnId; seq: number }>;
  turns: TurnSummary[];
  pr: { number: number; url: string } | null;
  merge: MergeView;
  driver: DriverView | null;
  commandFacts: CommandFact[];
  commands: CommandRun[];
  sandbox: SandboxFacts;
  clock: SandboxClock;
  checks: ChecksView | null;
  /** The heads whose checks started this attempt, in log order: which result the panel shows. */
  checkHeads: string[];
  activity: Activity[];
  items: TimelineItem[];
  hasOlder: boolean;
  /** The main-path stage the first loaded row started from, walked through every row the window dropped. */
  windowStage: PathStage;
  /**
   * The current attempt's walk along the main path, folded over every row, loaded or not: the stages in the order the
   * attempt entered them, a stage entered again listed again. The last is the stage the job stands on.
   */
  path: PathStage[];
  /** The attempt's newest PR request, folded over every row, so it holds after its row leaves the window. */
  prRequest: PrRequestFact | null;
  /** The current attempt recorded a pr.dispatched, the fact the board row and the reactor read for a retry. */
  prDispatched: boolean;
  /** The current attempt's turns, stage stretches, tool calls and trace marks, folded over every row, loaded or not. */
  trace: AttemptTrace;
  /** The attempt's newest assistant message, folded over every row, so it holds after its row leaves the window. */
  latestMessage: LatestMessage | null;
  /** The attempt's running reactor failures and newest give-up, folded as the projection folds them: what the job page's failure lines say. */
  reactorFailure: ReactorFailures;
  cursor: string;
  events: number;
  rowKeyBySlot: Record<string, string>;
  unloadedUpdates: FeedEvent[];
}

export interface MergeView {
  prState: "open" | "closed" | "merged" | null;
  decision: DecisionRow | null;
  merging: string | null;
  /** The watch on the factory's own merge; null for a human merge or before any merge. */
  watch: WatchRow | null;
}

const NO_MERGE: MergeView = { prState: null, decision: null, merging: null, watch: null };

const attemptReset = (): Partial<JobView> => ({ driver: null, commandFacts: [], commands: [], sandbox: NO_SANDBOX, clock: NO_SANDBOX_CLOCK, checks: null, checkHeads: [], prompt: null, question: null, reported: null, answers: {}, controls: {}, received: {}, turns: [], pr: null, merge: NO_MERGE, retry: null, retryRefused: null, closing: null, failedBy: null, path: ["queued"], prRequest: null, prDispatched: false, trace: EMPTY_TRACE, latestMessage: null, reactorFailure: NO_REACTOR_FAILURES });

export const EMPTY_VIEW: JobView = { title: null, harness: DEFAULT_JOB_HARNESS, harnessFrom: null, repo: null, prompt: null, stage: "queued", attempt: 1, earlier: [], retry: null, retryRefused: null, closing: null, failedBy: null, question: null, reported: null, answers: {}, controls: {}, received: {}, turns: [], pr: null, merge: NO_MERGE, driver: null, commandFacts: [], commands: [], sandbox: NO_SANDBOX, clock: NO_SANDBOX_CLOCK, checks: null, checkHeads: [], activity: [], items: [], hasOlder: false, windowStage: "queued", path: ["queued"], prRequest: null, prDispatched: false, trace: EMPTY_TRACE, latestMessage: null, reactorFailure: NO_REACTOR_FAILURES, cursor: "0-0", events: 0, rowKeyBySlot: {}, unloadedUpdates: [] };

export const retryAnswered = (view: JobView, requestId: string): boolean => view.retryRefused?.requestId === requestId;

export const driverOfView = (view: JobView): DriverView | null => (endsHold(view.stage) ? null : view.driver);

export function actsOf(view: JobView): ActionState {
  const commands = commandsOf(view.commandFacts);
  return {
    stage: view.stage,
    attempt: view.attempt,
    stopRequested: stopOf(view) !== null,
    ...view.merge,
    retryOpen: view.retry !== null,
    dismissible: null,
    turns: view.turns.length,
    live: view.turns.some((t) => t.state === "pending" || t.state === "running"),
    pushing: prInFlight(view.turns.at(-1)?.pr),
    question: openQuestion(view) !== null,
    driver: driverOfView(view)?.by ?? null,
    commandOpen: commands.open !== null,
    commandsUnpushed: commands.unpushed.length,
    sandbox: sandboxOf(view),
  };
}

const prInFlight = (pr: TurnPr | null | undefined) => pr !== null && pr !== undefined && pr.result?.kind !== "opened" && pr.dispatches > pr.failures;

function sandboxOf(view: JobView): ActionState["sandbox"] {
  const { attached, prepared, released } = view.sandbox;
  if (!attached || !prepared || released) return "none";
  return view.stage === "failed" ? "kept" : "attached";
}

export const TIMELINE_WINDOW = 200;
export const MESSAGE_TEXT_MAX = 64_000;

export interface FoldWindow {
  keepNewest?: number;
  onlyBefore?: string;
}

export interface OlderRows {
  before: string;
  through: string;
  items: TimelineItem[];
  hasOlder: boolean;
  windowStage: PathStage;
}

const cursorOf = (wire: string): JobCursor => parseCursor(wire) ?? JOB_START;

export const latestTurn = (view: JobView): TurnSummary | null => view.turns.at(-1) ?? null;

export function retriablePrTurn(view: JobView): TurnId | null {
  const turn = latestTurn(view);
  const result = turn?.pr?.result;
  const settled = stopOf(view) !== null || view.stage === "failed" || view.stage === "merged";
  return !settled && turn?.outcome === "done" && result?.kind === "failed" && isRetriablePrFailure(result.reason) ? turn.id : null;
}

export const openQuestion = (view: JobView): OpenQuestion | null => (view.stage === "waiting" ? view.question : null);

export const stopOf = (view: JobView): ControlView | null => Object.values(view.controls).find((c) => c.kind === "stop") ?? null;

export const isStopping = (view: JobView): boolean => stopOf(view) !== null && view.stage !== "failed" && view.stage !== "merged";

export const CANCEL_DEADLINE_TEXT = "The agent did not stop in time, so the factory ended the turn.";

export const retryFactsOf = (view: JobView): RetryFacts => ({ stage: view.stage, attempt: view.attempt, retrying: view.retry !== null, prDispatched: view.pr !== null || view.prDispatched });

/** What the message box does in this state, as the reactor routes it (contract §3.1). Null: the job takes no message. */
export type MessageRoute = "steer" | "continue" | "send_back";

export function messageRoute(view: JobView): MessageRoute | null {
  if (stopOf(view) || view.stage === "waiting" || view.stage === "merged" || view.stage === "failed") return null;
  const turn = latestTurn(view);
  if (!turn || turn.state === "pending" || turn.state === "running") return "steer";
  return view.stage === "pr" || turn.state === "done" ? "send_back" : "continue";
}

/**
 * Whether the job sits idle until a person writes: its turn was interrupted and nothing else is under way. The factory
 * starts no turn on its own here, and the Inbox lists the job as idle.
 */
export const idleAfterInterrupt = (view: JobView, turn: TurnSummary | null = latestTurn(view)): boolean =>
  turn?.outcome === "interrupted" && stopOf(view) === null && driverOfView(view) === null && view.stage !== "failed" && view.stage !== "merged" && view.stage !== "waiting";

export const canInterrupt = (view: JobView): boolean => messageRoute(view) !== null && latestTurn(view)?.state === "running";

/**
 * The interrupt the running turn is ending from: one recorded while this turn was the attempt's newest, not yet settled.
 * Null when no turn runs, so an interrupt aimed at an earlier turn never counts.
 */
export function interruptOf(view: JobView): ControlView | null {
  const turn = latestTurn(view);
  if (turn?.state !== "running" || stopOf(view) !== null) return null;
  const ending = (c: ControlView) => c.kind === "interrupt" && c.turn === turn.id && (c.phase === "recorded" || c.phase === "delivered" || c.phase === "applied");
  return Object.values(view.controls).find(ending) ?? null;
}

const sessionReportBefore = (turns: readonly TurnSummary[], turn: TurnSummary, sessionId: string): number =>
  turns.findLast((t) => t.n < turn.n && t.session?.id === sessionId && t.session.reportedUsd !== null)?.session?.reportedUsd ?? 0;

export const turnMetering = (turn: Pick<TurnSummary, "credential" | "costUsd" | "tokens">): TurnMetering => meteringOf({ costUsd: turn.costUsd, tokens: turn.tokens, unmetered: turn.credential === "subscription" });

export const attemptModel = (view: JobView): ModelSpend => modelSpendOf(view.turns.map((t) => ({ metering: turnMetering(t), ran: t.started && isTerminalTurn(t.state) })));

export const jobModel = (view: JobView): ModelSpend => view.earlier.reduce((total, row) => addModelSpend(total, row.model), attemptModel(view));

export const jobComputeSeconds = (view: JobView, now: number): number => awakeSeconds(jobAwake([...view.earlier.map((row) => row.clock), view.clock]), now);

export function attemptsOf(view: JobView): AttemptRow[] {
  const current: AttemptRow = {
    n: view.attempt,
    cause: view.stage === "failed" ? view.failedBy : null,
    outcome: view.stage === "failed" ? (latestTurn(view)?.outcome ?? null) : null,
    pr: view.pr && { ...view.pr, closedBy: null },
    model: attemptModel(view),
    clock: view.clock,
    keepSandboxUntil: null,
  };
  return [...view.earlier, current];
}

const earlierOf = (record: RetryRecord, model: ModelSpend, clock: SandboxClock): AttemptRow => ({
  n: record.of,
  cause: record.failure.cause,
  outcome: record.failure.outcome,
  pr: record.pr,
  model,
  clock,
  keepSandboxUntil: record.keepSandboxUntil,
});

function tickClock(view: JobView, feed: FeedEvent): void {
  const event = clockEventOf(feed.event.type, feed.event.payload);
  if (!event) return;
  const { attempt, facts } = clockFactsOf(event, Date.parse(feed.at), feed.attempt);
  if (attempt === view.attempt) view.clock = facts.reduce(clockWith, view.clock);
  else view.earlier = view.earlier.map((row) => (row.n === attempt ? { ...row, clock: facts.reduce(clockWith, row.clock) } : row));
}

export function foldFeed(view: JobView, events: readonly FeedEvent[], window: FoldWindow = {}): JobView {
  let last = cursorOf(view.cursor);
  const fresh = events.filter((event) => {
    const at = cursorOf(event.cursor);
    if (!isAfter(at, last)) return false;
    last = at;
    return true;
  });
  if (fresh.length === 0) return view;
  const next: JobView = { ...view, commandFacts: [...view.commandFacts], commands: [...view.commands], answers: { ...view.answers }, controls: { ...view.controls }, received: { ...view.received }, turns: view.turns.map((t) => ({ ...t })), items: [...view.items], rowKeyBySlot: { ...view.rowKeyBySlot }, unloadedUpdates: [...view.unloadedUpdates] };
  const before = window.onlyBefore === undefined ? undefined : cursorOf(window.onlyBefore);
  // A windowed fold runs on the server, and every older page it hands out is folded through its cursor or a later one.
  const serverFold = window.keepNewest !== undefined;
  for (const event of fresh) {
    if (apply(next, event, before) === "outside" && !serverFold) next.unloadedUpdates.push(event);
  }
  if (window.keepNewest !== undefined && next.items.length > window.keepNewest) {
    const dropped = next.items.length - window.keepNewest;
    next.windowStage = next.items.slice(0, dropped).reduce(pathStageAfter, next.windowStage);
    next.items = next.items.slice(dropped);
    next.hasOlder = true;
  }
  next.activity = [...view.activity, ...activityOf(fresh.flatMap(({ cursor, at, source, event }) => (event.type === "feed.unreadable" ? [] : [{ key: cursor, at, source, event }])))];
  next.cursor = fresh.at(-1)!.cursor;
  next.events += fresh.length;
  return next;
}

export function withOlder(view: JobView, page: OlderRows): JobView {
  if (view.items[0]?.key !== page.before) return view;
  const through = cursorOf(page.through);
  const rows: JobView = { ...EMPTY_VIEW, items: [...page.items], rowKeyBySlot: view.rowKeyBySlot };
  const unloadedUpdates = view.unloadedUpdates.filter((event) => isAfter(cursorOf(event.cursor), through) && apply(rows, event, undefined) === "outside");
  return { ...view, items: [...rows.items, ...view.items], hasOlder: page.hasOlder, windowStage: page.windowStage, unloadedUpdates };
}

type Applied = "applied" | "outside";

function apply(view: JobView, feed: FeedEvent, before: JobCursor | undefined): Applied {
  let applied: Applied = "applied";
  const add: Add = (item, slot) => {
    if (slot) view.rowKeyBySlot[slot] = item.key;
    const stage = view.path.at(-1) ?? "queued";
    const after = pathStageAfter(stage, item);
    view.trace = traceWith(view.trace, item, stage, after);
    if (after !== stage || item.kind === "attempt") view.path = walkPath(view.path, item);
    if (item.kind === "pr") view.prRequest = { turn: item.turn, title: item.request?.title ?? null };
    if (before === undefined || isAfter(before, cursorOf(item.key))) view.items.push(item);
  };
  const update: Update = (slot, change) => {
    const rowKey = view.rowKeyBySlot[slot];
    if (rowKey === undefined) return false;
    const index = view.items.findLastIndex((item) => item.key === rowKey);
    if (index < 0) applied = "outside";
    else view.items[index] = change(view.items[index]!);
    return true;
  };
  applyEvent(view, feed, add, update);
  return applied;
}

type Add = (item: TimelineItem, slot?: string) => void;
type Update = (slot: string, change: (item: TimelineItem) => TimelineItem) => boolean;

function applyEvent(view: JobView, feed: FeedEvent, add: Add, update: Update): void {
  const { event, cursor: key, at } = feed;
  const turn = feed.turn;
  const summary = (id: TurnId | null) => (id ? view.turns.find((t) => t.id === id) : undefined);
  const nOf = (id: TurnId) => summary(id)?.n ?? 0;
  const notice = (level: "info" | "warn" | "error", text: string) => add({ key, at, kind: "notice", turn, level, text });
  const setPr = (id: TurnId, change: Partial<TurnPr>) => {
    const t = summary(id);
    if (t) t.pr = { result: null, retrying: false, dispatches: 0, failures: 0, ...t.pr, ...change };
  };
  /** The row changes from its own control, so an older page whose view never saw control.requested still updates it. */
  const setControl = (id: string, change: (c: ControlView) => ControlView) => {
    const control = view.controls[id];
    if (control) view.controls[id] = change(control);
    update(`control:${id}`, (item) => (item.kind === "control" ? { ...item, control: change(item.control) } : item));
  };
  const setCommand = (id: CommandId, change: (c: CommandRun) => CommandRun) => {
    const index = view.commands.findIndex((c) => c.id === id);
    if (index >= 0) view.commands[index] = change(view.commands[index]!);
  };
  const advance = (phase: "delivered" | "applied", appliedAs: ControlView["appliedAs"] = null) => (c: ControlView): ControlView =>
    c.phase === "applied" || (phase === "delivered" && c.phase !== "recorded") ? c : { ...c, phase, appliedAs };

  tickClock(view, feed);
  switch (event.type) {
    case "job.claimed":
      view.title = event.payload.title;
      view.harness = { harness: event.payload.harness, model: event.payload.model };
      view.harnessFrom = event.payload.harness_from;
      view.repo = event.payload.repo;
      return add({ key, at, kind: "queued", title: event.payload.title, repo: event.payload.repo });
    case "job.stage_changed":
      if (event.payload.cause === "stop" || event.payload.cause === "closed") {
        const stop = stopOf(view);
        if (stop) setControl(stop.id, advance("applied"));
      }
      view.stage = event.payload.to;
      if (event.payload.to === "failed" && isFailureCause(event.payload.cause)) view.failedBy = event.payload.cause;
      if (event.payload.to !== "waiting") view.question = null;
      else if (view.reported?.moveId === event.payload.move_id) view.question = view.reported.question;
      if (event.payload.cause === "report") return;
      return add({ key, at, kind: "stage", from: event.payload.from, to: event.payload.to, cause: event.payload.cause });
    case "job.stage_refused":
      return add({ key, at, kind: "stage_refused", from: event.payload.from, to: event.payload.to, reason: event.payload.reason });
    case "turn.requested": {
      const cause = event.payload.cause;
      const control = cause ? controlOf(cause) : null;
      if (control) setControl(control, advance("applied", "turn"));
      view.prompt ??= event.payload.prompt;
      view.commandFacts.push({ kind: "turn_requested", turn: event.payload.turn_id });
      view.turns.push({ id: event.payload.turn_id, n: event.payload.n, state: "pending", outcome: null, credential: null, costUsd: null, tokens: null, started: false, pr: null, session: null });
      return add({ key, at, kind: "turn", turn: event.payload.turn_id, n: event.payload.n, mark: { phase: "requested", prompt: event.payload.prompt } });
    }
    case "turn.dispatched":
      if (event.payload.generation === 1) return;
      return add({ key, at, kind: "turn", turn: event.payload.turn_id, n: nOf(event.payload.turn_id), mark: { phase: "resumed", generation: event.payload.generation } });
    case "turn.started": {
      const credential = event.payload.credential ?? null;
      const t = summary(event.payload.turn_id);
      if (t) Object.assign(t, { state: "running", started: true, credential });
      return add({ key, at, kind: "turn", turn: event.payload.turn_id, n: nOf(event.payload.turn_id), mark: { phase: "started", sandboxId: event.payload.sandbox_id, credential } });
    }
    case "turn.ended": {
      const { turn_id, outcome, cost_usd } = event.payload;
      const t = summary(turn_id);
      if (t) Object.assign(t, { state: OUTCOMES[outcome].state, outcome, costUsd: cost_usd ?? t.costUsd });
      const metering = turnMetering(t ?? { credential: null, costUsd: cost_usd, tokens: null });
      view.items.forEach((item, i) => {
        if (item.kind === "tool" && item.turn === turn_id && item.status === "running") view.items[i] = { ...item, status: "interrupted", endedAt: at };
      });
      return add({ key, at, kind: "turn", turn: turn_id, n: nOf(turn_id), mark: { phase: "ended", outcome, text: outcomeText(outcome, view.repo), metering } });
    }
    case "pr.dispatched": {
      const { turn_id, generation = 1 } = event.payload;
      if (feed.attempt === null || feed.attempt === view.attempt) view.prDispatched = true;
      setPr(turn_id, { dispatches: (summary(turn_id)?.pr?.dispatches ?? 0) + 1 });
      if (generation === 1) return;
      setPr(turn_id, { retrying: true });
      return add({ key, at, kind: "notice", turn: turn_id, level: "info", text: "Retrying the PR." });
    }
    case "pr.pushing":
      return;
    case "pr_retry.requested":
      return add({ key, at, kind: "notice", turn: event.payload.turn_id, level: "info", actor: event.payload.by, text: "asked to retry the PR." });
    case "answer.recorded": {
      const { question_id, option, text, by, request_id } = event.payload;
      view.answers[question_id] = { option, text, by, requestId: request_id };
      const asked = view.question?.id === question_id ? view.question : null;
      return add({ key, at, kind: "answer", by, text: asked ? answerText(asked, { option, text }) : text });
    }
    case "control.requested": {
      const { control_id, kind, text, by, reason } = event.payload;
      const control: ControlView = { id: control_id, kind, text, by, reason, phase: "recorded", appliedAs: null, turn: latestTurn(view)?.id ?? null };
      view.controls[control_id] = control;
      return add({ key, at, kind: "control", control }, `control:${control_id}`);
    }
    case "control.delivered":
      return setControl(event.payload.control_id, advance("delivered"));
    case "control.settled": {
      const phase = event.payload.result;
      return setControl(event.payload.control_id, (c) => (c.phase === "applied" ? c : { ...c, phase }));
    }
    case "pr.observed":
      view.merge = { ...view.merge, prState: event.payload.observation.state };
      if (event.payload.observation.state !== "closed") return;
      return add({ key, at, kind: "notice", turn: null, level: "warn", text: `PR #${event.payload.observation.number} was closed on GitHub.` });
    case "merge.decided": {
      const { head_sha, outcome, blockers, reasons } = event.payload;
      const merging = view.merge.merging?.includes(`:${head_sha}:`) ? view.merge.merging : null;
      view.merge = { ...view.merge, decision: { headSha: head_sha, outcome, blockers, reasons }, merging };
      return add({ key, at, kind: "notice", turn: null, level: outcome === "handover" ? "warn" : "info", text: decisionText(outcome, head_sha, blockers[0] ?? reasons[0]) });
    }
    case "merge.approved": {
      const { head_sha, by, request_id } = event.payload;
      view.merge = { ...view.merge, merging: `approval:${head_sha}:${request_id}` };
      return add({ key, at, kind: "notice", turn: null, level: "info", actor: by, text: `pressed Merge at ${head_sha.slice(0, 7)}.` });
    }
    case "effect.started": {
      const { args, effect_id } = event.payload;
      if (args.op === "merge_pr") view.merge = { ...view.merge, merging: effect_id };
      if (args.op === "revert_pr" && view.merge.watch?.state === null) view.merge = { ...view.merge, watch: { ...view.merge.watch, state: "reverting" } };
      if (args.op === "close_pr") view.closing = { effectId: effect_id, number: args.number, merged: false };
      return;
    }
    case "effect.finished": {
      const { effect_id, result } = event.payload;
      if (view.merge.merging === effect_id) view.merge = { ...view.merge, merging: null };
      const closing = view.closing?.effectId === effect_id ? view.closing : null;
      if (closing && result.kind === "already_merged") view.closing = { ...closing, merged: true };
      const text = closing && result.kind === "refused" ? `PR #${closing.number} was not closed: ${result.reasons.join(" ")}` : effectText(result);
      return text ? add({ key, at, kind: "notice", turn: null, level: result.kind === "blocked" || result.kind === "refused" ? "warn" : "info", text }) : undefined;
    }
    case "effect.failed": {
      const { effect_id, error, next_at } = event.payload;
      if (next_at === null && view.merge.merging === effect_id) view.merge = { ...view.merge, merging: null };
      return add({ key, at, kind: "notice", turn: null, level: next_at ? "warn" : "error", text: next_at ? `A GitHub write failed and is retried: ${error}` : `A GitHub write gave up: ${error}` });
    }
    case "reactor.failed": {
      const { attempt, step, error, n, since, retry_at } = event.payload;
      if (attempt !== view.attempt) return;
      const failure = { step, error, n, since: new Date(since), at: new Date(at), retryAt: retry_at === null ? null : new Date(retry_at) };
      view.reactorFailure = foldReactorFailure(view.reactorFailure, { kind: "failed", failure });
      const text = retry_at === null ? reactorFailureText(failure) : `A factory run failed at ${step} (${n} in a row), and the factory tries again later: ${error}`;
      return add({ key, at, kind: "notice", turn: null, level: retry_at === null || n >= REACTOR_STUCK_AFTER ? "error" : "warn", text });
    }
    case "reactor.recovered": {
      if (event.payload.attempt !== view.attempt) return;
      view.reactorFailure = foldReactorFailure(view.reactorFailure, { kind: "recovered" });
      return add({ key, at, kind: "notice", turn: null, level: "info", text: `The factory advanced the job again after ${event.payload.n} failed ${event.payload.n === 1 ? "run" : "runs"}.` });
    }
    case "merge.recorded": {
      const { number, via, by } = event.payload;
      view.merge = { ...view.merge, prState: "merged", merging: null, watch: via === "factory" ? { at: new Date(at), state: null, detail: null, revertNumber: null, retried: false } : null };
      return add({ key, at, kind: "notice", turn: null, level: "info", text: via === "human" ? `PR #${number} was merged on GitHub${by ? ` by ${by}` : ""}.` : `PR #${number} was merged.` });
    }
    case "watch.ended": {
      const { state, detail, revert_number } = event.payload;
      const watch = view.merge.watch ?? { at: new Date(at), state: null, detail: null, revertNumber: null, retried: false };
      view.merge = { ...view.merge, watch: { ...watch, state, detail, revertNumber: revert_number } };
      return add({ key, at, kind: "notice", turn: null, level: WATCH_LEVEL[state], text: watchText(state, detail) });
    }
    case "revert.retry_requested": {
      const watch = view.merge.watch ?? { at: new Date(at), state: null, detail: null, revertNumber: null, retried: false };
      view.merge = { ...view.merge, watch: { ...watch, state: "retrying", retried: true } };
      return add({ key, at, kind: "notice", turn: null, level: "info", actor: event.payload.by, text: "pressed Retry revert." });
    }
    case "sandbox.release_requested":
      return add({ key, at, kind: "notice", turn: null, level: "warn", text: event.payload.reason === "stop_undelivered" ? "The stop never reached the agent, so the factory terminates the sandbox." : "A command could not be stopped, so the factory terminates the sandbox." });
    case "sandbox.released":
      if (event.payload.attempt === view.attempt) view.sandbox = { ...view.sandbox, released: true };
      return add({ key, at, kind: "notice", turn: null, level: "info", text: "The sandbox was released." });
    case "job.archived":
      return add({ key, at, kind: "notice", turn: null, level: "info", text: "The job was archived and left the board." });
    case "pr.opened": {
      const { turn_id, number, url, evidence } = event.payload;
      view.pr = { number, url };
      view.commandFacts.push({ kind: "pr_settled", turn: turn_id, failure: null });
      setPr(turn_id, { result: { kind: "opened" }, retrying: false });
      return add({ key, at, kind: "pr_opened", turn: turn_id, number, url, evidence: evidence ?? null });
    }
    case "pr.failed": {
      const { turn_id, reason, detail } = event.payload;
      view.commandFacts.push({ kind: "pr_settled", turn: turn_id, failure: reason });
      setPr(turn_id, { result: { kind: "failed", reason }, retrying: false, failures: (summary(turn_id)?.pr?.failures ?? 0) + 1 });
      const text = prFailureQuestion(reason, detail);
      if (text) view.question = { id: factoryQuestionId(turn_id), source: "factory", text, options: [], turn: turn_id };
      return add({ key, at, kind: "pr_failed", turn: turn_id, reason, detail });
    }
    case "agent.message": {
      if (!turn) return;
      const { message_id, role, text } = event.payload;
      const slot = `message:${turn}:${message_id}`;
      if (role === "assistant") {
        const latest = view.latestMessage;
        view.latestMessage = grow(latest && latest.turn === turn && latest.messageId === message_id ? latest : { turn, messageId: message_id, text: "", clipped: false }, text);
      }
      if (update(slot, (item) => (item.kind === "message" ? grow(item, text) : item))) return;
      return add(grow({ key, at, kind: "message" as const, turn, messageId: message_id, role, text: "", clipped: false }, text), slot);
    }
    case "agent.plan":
      if (!turn) return;
      if (update(`plan:${turn}`, (item) => (item.kind === "plan" ? { ...item, entries: event.payload.entries } : item))) return;
      return add({ key, at, kind: "plan", turn, entries: event.payload.entries }, `plan:${turn}`);
    case "tool.started": {
      if (!turn) return;
      const { call_id, title, kind, input } = event.payload;
      return add({ key, at, kind: "tool", turn, callId: call_id, title, toolKind: kind, status: "running", input, output: null, diffs: [], endedAt: null }, `tool:${turn}:${call_id}`);
    }
    case "tool.finished": {
      if (!turn) return;
      const { call_id, status, output, diffs } = event.payload;
      view.trace = traceCallEnded(view.trace, turn, call_id);
      if (update(`tool:${turn}:${call_id}`, (item) => (item.kind === "tool" ? { ...item, status, output, diffs, endedAt: at } : item))) return;
      return add({ key, at, kind: "tool", turn, callId: call_id, title: call_id, toolKind: "other", status, input: "", output, diffs, endedAt: at }, `tool:${turn}:${call_id}`);
    }
    case "permission.decided":
      if (event.payload.decision === "allow") return;
      return notice("warn", `Denied ${event.payload.title}: ${event.payload.reason}`);
    case "stage.reported":
      if (!turn) return;
      if (event.payload.stage === "waiting") {
        const { text, options } = event.payload.question;
        view.reported = { moveId: reportMoveId(turn, feed.streamVersion), question: { id: agentQuestionId(turn, feed.streamVersion), source: "agent", text, options, turn } };
      }
      return add({ key, at, kind: "report", turn, report: event.payload });
    case "pr.requested":
      if (!turn) return;
      return add({ key, at, kind: "pr", turn, request: event.payload });
    case "agent.usage": {
      const t = summary(turn);
      if (!t) return;
      if (t.session) t.session.reportedUsd = event.payload.session_cost_usd;
      if (t.outcome === null) t.costUsd = Math.max(0, event.payload.session_cost_usd - (t.session?.reportedBeforeUsd ?? 0));
      return;
    }
    case "control.received":
      if (turn && view.controls[event.payload.control_id]) {
        view.received[event.payload.control_id] = { turn, seq: feed.streamVersion };
        return;
      }
      return notice("info", `The driver received ${event.payload.control === "stop" ? "a stop" : event.payload.control === "cancel" ? "a cancel" : "a steer"} (${event.payload.control_id}).`);
    case "driver.notice":
      return notice(event.payload.level, event.payload.message || event.payload.code);
    case "driver.finished": {
      const t = summary(turn);
      if (t) t.tokens = driverTokens(event.payload.tokens);
      if (event.payload.stopped_by) setControl(event.payload.stopped_by, advance("applied"));
      const { stop, error } = event.payload;
      if (!error) return;
      // The driver ends a turn `stopped` only after a cancel, which a person's stop, interrupt or steer sent: an agent slow to obey it is no fault.
      if (stop === "stopped") return add({ key, at, kind: "notice", turn, level: "info", text: CANCEL_DEADLINE_TEXT, detail: error });
      return notice("error", error);
    }
    case "line.rejected":
      return notice("warn", `A ${event.payload.type} line was rejected (${event.payload.reason}): ${event.payload.detail}`);
    case "feed.unreadable":
      return notice("warn", `A stored ${event.payload.type} event (${event.payload.stream}#${feed.streamVersion}) could not be read: ${event.payload.reason}`);
    case "session.ready": {
      const { session_id, resumed } = event.payload;
      const t = summary(turn);
      if (t) t.session = { id: session_id, reportedBeforeUsd: sessionReportBefore(view.turns, t, session_id), reportedUsd: null };
      const later = turn !== null && nOf(turn) > 1;
      return notice("info", resumed ? `Resumed session ${session_id}.` : later ? `New session ${session_id} (the old one could not be loaded).` : `New session ${session_id}.`);
    }
    case "attempt.started": {
      const record = event.payload.retry;
      if (!record) {
        view.merge = NO_MERGE;
        return;
      }
      Object.assign(view, attemptReset(), { attempt: record.of + 1, earlier: [...view.earlier, earlierOf(record, attemptModel(view), view.clock)] });
      return add({ key, at, kind: "attempt", n: record.of + 1, by: record.by, note: record.note, failure: record.failure.cause, outcome: record.failure.outcome, pr: record.pr });
    }
    case "attempt.retry_requested": {
      const { from, note, by, request_id } = event.payload;
      view.retry = { requestId: request_id, from, note, by };
      view.retryRefused = null;
      view.closing = null;
      // The note shows once, in the retry panel and then the new attempt's card.
      return add({ key, at, kind: "notice", turn: null, level: "info", actor: by, text: "pressed Retry job." });
    }
    case "attempt.retry_refused": {
      const close = view.closing && { number: view.closing.number, merged: view.closing.merged };
      const refusal = { requestId: event.payload.request_id, reason: event.payload.reason, detail: event.payload.detail, close };
      view.retry = null;
      view.retryRefused = refusal;
      return add({ key, at, kind: "notice", turn: null, level: "warn", text: `Retry job was refused. ${retryRefusedText(refusal)}` });
    }
    case "driver.changed": {
      const { attempt, how, driver, previous, note, by } = event.payload;
      if (attempt !== view.attempt) return;
      view.driver = driver === null || how === "hand_back" ? null : { by: ActorId.parse(driver), since: at, how };
      return add({ key, at, kind: "driver", how, by, driver, previous, note });
    }
    case "command.requested": {
      const { id, text, by, request_id } = event.payload;
      view.commandFacts.push({ kind: "command_requested", id, text, by });
      view.commands.push({ id, text: sanitizeDisplay(text), by, requestId: request_id, at, phase: { kind: "requested" }, output: [] });
      return;
    }
    case "command.started": {
      const { id, run_id } = event.payload;
      view.commandFacts.push({ kind: "command_started", id, runId: run_id });
      return setCommand(id, (c) => (c.phase.kind === "requested" ? { ...c, phase: { kind: "running", runId: run_id } } : c));
    }
    case "command.output": {
      const { id, seq, stream, text } = event.payload;
      return setCommand(id, (c) => (c.output.some((chunk) => chunk.seq === seq) ? c : { ...c, output: [...c.output, { seq, stream, text }].sort((a, b) => a.seq - b.seq) }));
    }
    case "command.ended": {
      const { id, outcome, exit_code, bytes, truncated } = event.payload;
      view.commandFacts.push({ kind: "command_ended", id, outcome, exitCode: exit_code });
      return setCommand(id, (c) => ({ ...c, phase: { kind: "ended", outcome, exitCode: exit_code, bytes, truncated } }));
    }
    case "sandbox.attached":
      view.sandbox = { ...view.sandbox, attached: true };
      return;
    case "workspace.prepared":
      view.sandbox = { ...view.sandbox, prepared: true };
      return;
    case "workspace.set_up": {
      const { payload } = event;
      return add({ key, at, kind: "setup", result: payload.ok ? { ok: true } : { ok: false, step: payload.step, exitCode: payload.exit_code, excerpt: payload.excerpt } });
    }
    case "checks.started": {
      const { sha } = event.payload;
      view.checkHeads = [...view.checkHeads, sha];
      view.checks = { sha, at, running: true, checks: [], error: null };
      return add({ key, at, kind: "notice", turn: null, level: "info", text: `Started the recipe's checks at ${shortSha(sha)} in a sandbox of their own.` });
    }
    case "checks.finished": {
      const { sha, checks, error } = event.payload;
      // A superseded head's late result stays in the timeline only.
      if (!supersededHead(view.checkHeads, sha)) view.checks = { sha, at, running: false, checks, error };
      return add({ key, at, kind: "checks", sha, checks, error });
    }
    case "sandbox.reserved": {
      const { recipe_hash: recipe, base_branch: branch } = event.payload;
      const pinned = [...(recipe ? [`Pinned the repository's recipe ${recipe.slice(0, 12)} for this attempt.`] : []), ...(branch ? [`This attempt works from ${branch}.`] : [])];
      return pinned.length > 0 ? add({ key, at, kind: "notice", turn: null, level: "info", text: pinned.join(" ") }) : undefined;
    }
    case "attention.dismissed":
    case "delivery.recorded":
    case "member.invited":
    case "member.joined":
    case "member.removed":
    case "settings.changed":
    case "repo.policy_changed":
    case "repo.added":
    case "repo.enabled_changed":
    case "repo.secret_saved":
    case "repo.secret_removed":
    case "repo.secret_checks_changed":
    case "identity.linked":
    case "identity.unlinked":
    case "key_backup.confirmed":
    case "source.saved":
      return;
    case "base.refreshed":
      return add({ key, at, kind: "notice", turn: event.payload.turn_id, level: "info", text: `Fetched the base branch at ${event.payload.base_sha.slice(0, 7)} so the agent can merge it.` });
    case "prompt.sent":
      if (event.payload.source !== "steer" || !turn) return;
      for (const [id, received] of Object.entries(view.received)) {
        if (received.turn === turn && received.seq < feed.streamVersion && view.controls[id]?.kind === "steer") setControl(id, advance("applied", "prompt"));
      }
      return;
    default: {
      const unhandled: never = event;
      throw new Error(`the timeline has no row for ${(unhandled as { type: string }).type}`);
    }
  }
}

function decisionText(outcome: DecisionRow["outcome"], head: string, why: string | undefined): string {
  const at = head.slice(0, 7);
  switch (outcome) {
    case "merge":
      return `The factory decided to merge ${at}.`;
    case "would_merge":
      return `Would merge ${at}. Autonomy is trial, so the owner presses Merge.`;
    case "pending":
      return `Waiting at ${at}${why ? `: ${why}` : "."}`;
    case "handover":
      return `Handed over at ${at}${why ? `: ${why}` : "."}`;
  }
}

const WATCH_LEVEL: Readonly<Record<WatchEnd, "info" | "warn" | "error">> = { green: "info", expired: "info", red_preexisting: "warn", reverted: "warn", revert_failed: "error" };

function watchText(state: WatchEnd, detail: string): string {
  switch (state) {
    case "green":
      return `The watch ended green. ${detail}`;
    case "expired":
      return `The watch ended without a verdict. ${detail}`;
    case "red_preexisting":
      return `Main is red, but not from this merge. ${detail}`;
    case "reverted":
      return detail;
    case "revert_failed":
      return `Main is red, and the revert failed: ${detail}`;
  }
}

function effectText(result: EffectResult): string | null {
  switch (result.kind) {
    case "revert_opened":
      return `${result.found ? "Found" : "Opened"} the revert PR #${result.number}.`;
    case "merged":
    case "marked":
      return null;
    case "head_moved":
      return "The head moved before the merge, so nothing was merged.";
    case "blocked":
      return `GitHub refused the merge: ${result.message}`;
    case "refused":
      return `Not merged: ${result.reasons.join(" ")}`;
    case "commented":
      return result.action === "created" ? "Posted the status comment on the PR." : "Updated the status comment on the PR.";
    case "closed":
      return "Closed the superseded PR.";
    case "already_closed":
      return "The superseded PR was already closed.";
    case "already_merged":
      return "The superseded PR was merged before the factory could close it.";
  }
}

function grow<M extends { text: string; clipped: boolean }>(message: M, text: string): M {
  if (message.clipped) return message;
  const whole = message.text + text;
  return whole.length <= MESSAGE_TEXT_MAX ? { ...message, text: whole } : { ...message, text: clip(whole, MESSAGE_TEXT_MAX), clipped: true };
}
