"use client";

import { HARNESS_FROM_TEXT, harnessLine, isAfter, isTerminalTurn, JOB_START, jobActions, modelLabel, parseCursor, totalTokens } from "@factory/core";
import { AnimatePresence, MotionConfig, motion, useReducedMotion, useSpring, useTransform } from "motion/react";
import { BotIcon, CheckIcon, ChevronDownIcon, ChevronUpIcon, CopyIcon, FileDiffIcon, GitPullRequestIcon, HandIcon, MinusIcon, SquareIcon, XIcon } from "lucide-react";
import { type ReactNode, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useTransition } from "react";
import { StopButton } from "@/app/(dashboard)/jobs/[id]/controls";
import { STAGE_META } from "@/components/board/stage-meta";
import { PageHeading } from "@/components/shell/page";
import { useMe } from "@/components/me";
import { Spend } from "@/components/spend";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { WaitingForSlot } from "@/components/waiting-for-slot";
import { useHydrated } from "@/components/kit/use-form-action";
import { cn } from "@/lib/utils";
import { CREDENTIAL_TEXT, FAILURE_TEXT, formatDuration, formatUsd, modelSpendText, retryWaitOf, STATE_TEXT, turnEndText } from "../../../live/format";
import { actsOf, driverOfView, idleAfterInterrupt, interruptOf, isStopping, jobComputeSeconds, jobModel, type JobView, latestTurn, retryFactsOf, stopOf } from "../../../live/timeline";
import type { FeedStatus } from "../../../live/use-event-source";
import { useNow } from "../../../live/use-now";
import { ChecksPill } from "../checks";
import { DriverBar, useHoldFocus } from "../driver-bar";
import type { JobTab } from "../job-tab";
import { NextAction } from "../next-action";
import { ActivityRow } from "./activity";
import { AgentText } from "./agent-text";
import type { MarkKind } from "../../../live/attempt-trace";
import { type Entry, entriesOf, type Halt, type PathStage, type PlanStep, planOf, settledStep, STARTING, type StepStatus, type Trace, traceOf } from "./model";
import { WorkingOutLoud } from "./working-out-loud";

const easeOut = [0.23, 1, 0.32, 1] as const;
const spring = { type: "spring", duration: 0.3, bounce: 0 } as const;
const enter = { duration: 0.2, ease: easeOut } as const;
const press = "transition-[transform,box-shadow,background-color] duration-150 ease-out active:scale-[0.97]";

type Tone = "info" | "primary" | "success" | "muted" | "destructive";
const toneBg: Record<Tone, string> = {
  destructive: "bg-destructive",
  info: "bg-info",
  primary: "bg-primary",
  success: "bg-success",
  muted: "bg-muted-foreground",
};

/**
 * Whether to run an endless pulse: never under reduced motion, and only once hydrated, since the server cannot know the
 * preference and a pulse it rendered would not match the client's first render.
 */
function usePulse(): boolean {
  const reduce = useReducedMotion();
  return useHydrated() && !reduce;
}

function LiveDot({ tone, live }: { tone: Tone; live: boolean }) {
  const pulse = usePulse();
  return (
    <span aria-hidden className="relative inline-flex size-4 shrink-0 items-center justify-center">
      {live && pulse && (
        <motion.span
          animate={{ scale: [1, 2.2], opacity: [0.45, 0] }}
          className={cn("absolute size-2 rounded-full", toneBg[tone])}
          key={tone}
          transition={{ duration: 1.6, repeat: Infinity, ease: "easeOut" }}
        />
      )}
      <span className={cn("relative size-2 rounded-full transition-colors duration-300", toneBg[tone])} />
    </span>
  );
}

function Rolling({ value, format }: { value: number; format: (n: number) => string }) {
  const reduce = useReducedMotion();
  const mv = useSpring(value, { stiffness: 120, damping: 22 });
  useEffect(() => {
    if (reduce) mv.jump(value);
    else mv.set(value);
  }, [value, reduce, mv]);
  const text = useTransform(mv, format);
  return <motion.span className="tabular-nums">{text}</motion.span>;
}

const nodeIn = { opacity: 0, scale: 0.9 };
const nodeShown = { opacity: 1, scale: 1 };

/** `live`: a turn is under way, so the current step spins. Without one it holds still, as nothing is happening there. */
function StepNode({ status, live }: { status: StepStatus; live: boolean }) {
  const pulse = usePulse();
  const solid = "flex size-5 items-center justify-center rounded-full";
  return (
    <span className="relative z-10 flex size-5 shrink-0 items-center justify-center bg-background">
      <AnimatePresence initial={false} mode="popLayout">
        {status === "done" ? (
          <motion.span animate={nodeShown} className={cn(solid, "bg-success text-white")} exit={nodeIn} initial={nodeIn} key="done" transition={enter}>
            <CheckIcon className="size-3" strokeWidth={3} />
          </motion.span>
        ) : status === "running" ? (
          <motion.span animate={nodeShown} className="relative size-5" exit={nodeIn} initial={nodeIn} key="run" transition={enter}>
            <span className="absolute inset-0 rounded-full border-2 border-info/24" />
            <svg aria-hidden className={cn("absolute inset-0 size-5 text-info", live ? "animate-spin motion-reduce:animate-none" : "opacity-48")} viewBox="0 0 20 20">
              <circle cx="10" cy="10" fill="none" r="8" stroke="currentColor" strokeDasharray="14 60" strokeLinecap="round" strokeWidth="2.5" />
            </svg>
          </motion.span>
        ) : status === "waiting" ? (
          <motion.span animate={nodeShown} className={cn(solid, "relative bg-primary text-primary-foreground")} exit={nodeIn} initial={nodeIn} key="wait" transition={enter}>
            {pulse ? <motion.span animate={{ scale: [1, 1.8], opacity: [0.5, 0] }} className="absolute inset-0 rounded-full bg-primary" transition={{ duration: 1.4, repeat: Infinity, ease: "easeOut" }} /> : null}
            <HandIcon className="relative size-3" strokeWidth={2.5} />
          </motion.span>
        ) : status === "revisit" ? (
          <motion.span animate={nodeShown} className={cn(solid, "bg-success/16 text-success-foreground")} exit={nodeIn} initial={nodeIn} key="revisit" transition={enter}>
            <CheckIcon className="size-3" strokeWidth={3} />
          </motion.span>
        ) : status === "stopped" ? (
          <motion.span animate={nodeShown} className={cn(solid, "bg-muted text-foreground")} exit={nodeIn} initial={nodeIn} key="stop" transition={enter}>
            <SquareIcon className="size-2.5" fill="currentColor" strokeWidth={0} />
          </motion.span>
        ) : status === "skipped" ? (
          <motion.span animate={nodeShown} className={cn(solid, "bg-muted text-muted-foreground")} exit={nodeIn} initial={nodeIn} key="skip" transition={enter}>
            <MinusIcon className="size-3" strokeWidth={3} />
          </motion.span>
        ) : status === "failed" ? (
          <motion.span animate={nodeShown} className={cn(solid, "bg-destructive text-white")} exit={nodeIn} initial={nodeIn} key="fail" transition={enter}>
            <XIcon className="size-3" strokeWidth={3} />
          </motion.span>
        ) : (
          <motion.span animate={nodeShown} className="size-5 rounded-full border-2 border-dashed border-input" exit={nodeIn} initial={nodeIn} key="pending" transition={enter} />
        )}
      </AnimatePresence>
    </span>
  );
}

const STEP_TEXT: Record<StepStatus, string> = { done: "done", skipped: "skipped", running: "current", waiting: "needs you", stopped: "stopped", failed: "failed", revisit: "done earlier", pending: "upcoming" };

/** Queued reads as Starting once a turn worked there, before the agent's first stage report. */
const stepLabel = (step: PlanStep) => (step.stage === "queued" && step.ms > 0 ? STARTING : STAGE_META[step.stage].label);

function stepDetail(step: PlanStep, live: boolean, slotWait: boolean): string {
  if (slotWait && step.stage === "queued" && step.status === "running") return "Waiting for a slot";
  const calls = step.tools > 0 ? `${step.tools} tool call${step.tools > 1 ? "s" : ""} · ${formatDuration(step.ms)}` : step.ms > 0 ? formatDuration(step.ms) : null;
  switch (step.status) {
    case "running":
      return step.calling ? `Calling ${step.calling}` : live ? "Thinking…" : (calls ?? "In progress");
    case "waiting":
      return "Needs you";
    case "stopped":
      return calls ? `Stopped · ${calls}` : "Stopped";
    case "failed":
      return calls ? `Failed · ${calls}` : "Failed";
    case "done":
      return calls ?? "Done";
    case "revisit":
      return calls ? `Done earlier · ${calls}` : "Done earlier";
    case "skipped":
      return "Skipped";
    case "pending":
      return "Upcoming";
  }
}

/** `slotWait`: the attempt has no turn yet and waits in Queued for a free slot, so its first step says so and holds still. */
function Plan({ steps, live, slotWait, footer }: { steps: PlanStep[]; live: boolean; slotWait: boolean; footer: ReactNode }) {
  const [planOpen, setPlanOpen] = useState(false);
  const doneCount = steps.filter(settledStep).length;
  const notCurrent = (s: PlanStep) => settledStep(s) || s.status === "pending";
  const current = steps.findIndex((s) => !notCurrent(s));
  const activeStep = current >= 0 ? current : Math.max(steps.findLastIndex((s) => s.status === "done"), 0);
  return (
    <>
      <div>
        <div className="mb-2 flex items-baseline justify-between">
          <h2 className="font-medium">Plan</h2>
          <span className="text-xs text-muted-foreground tabular-nums">
            Step {activeStep + 1} of {steps.length}
          </span>
        </div>
        <div className="h-1 overflow-hidden rounded-full bg-muted">
          <motion.div animate={{ scaleX: doneCount / steps.length }} className="h-full origin-left rounded-full bg-success" initial={false} transition={spring} />
        </div>
      </div>
      <ol aria-label="Stages" className="flex flex-col">
        {steps.map((s, i) => {
          const last = i === steps.length - 1;
          const collapsed = !planOpen && i !== activeStep;
          return (
            <li
              aria-current={notCurrent(s) ? undefined : "step"}
              data-state={s.status}
              className={cn("relative gap-3 pb-4 last:pb-0 @3xl:flex", collapsed ? "hidden" : "flex", !planOpen && "@max-3xl:pb-0")}
              key={s.stage}
            >
              {!last && (
                <span aria-hidden className={cn("absolute top-6 bottom-1 left-[9px] w-0.5 overflow-hidden rounded-full bg-border", !planOpen && "hidden @3xl:block")}>
                  <motion.span animate={{ scaleY: s.status === "done" ? 1 : 0 }} className="block h-full origin-top bg-success" initial={false} transition={spring} />
                </span>
              )}
              <StepNode status={s.status} live={live} />
              <div className="min-w-0 flex-1">
                <div className={cn("font-medium transition-colors", (s.status === "pending" || s.status === "skipped") && "text-muted-foreground", s.status === "failed" && "text-destructive-foreground", s.status === "waiting" && "text-primary-text")}>
                  <span aria-hidden>{stepLabel(s)}</span>
                  <span className="sr-only">{`${stepLabel(s)}, ${STEP_TEXT[s.status]}`}</span>
                </div>
                <div className="truncate text-xs text-muted-foreground tabular-nums">{stepDetail(s, live, slotWait)}</div>
              </div>
            </li>
          );
        })}
      </ol>
      <button
        aria-expanded={planOpen}
        className="-my-2 -ms-2 flex h-8 cursor-pointer items-center gap-1 self-start rounded-md px-2 text-xs text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring @3xl:hidden"
        onClick={() => setPlanOpen((o) => !o)}
        type="button"
      >
        {planOpen ? "Show current step" : `Show all ${steps.length} steps`}
        <ChevronDownIcon className={cn("size-3.5 transition-transform", planOpen && "rotate-180")} />
      </button>
      {footer}
    </>
  );
}

function Stats({ view, computeSeconds }: { view: JobView; computeSeconds: number }) {
  const model = jobModel(view);
  const tokens = model.tokens ? totalTokens(model.tokens) : null;
  // The header's Spend reads the same model spend with the same empty rule, so the two never disagree.
  const cost = modelSpendText(model, computeSeconds > 0 ? formatUsd(0) : undefined);
  const toolCalls = Object.values(view.trace.tools).reduce((n, calls) => n + calls, 0);
  const harness = harnessLine(view.harness);
  return (
    <dl className="grid grid-cols-3 gap-x-3 gap-y-1.5 border-t pt-3 text-xs @3xl:mt-auto @3xl:grid-cols-1">
      {[
        { label: "Tokens", node: tokens === null ? "—" : <Rolling format={(n) => Math.round(n).toLocaleString("en-US")} value={tokens} />, title: undefined },
        { label: "Cost", node: cost.text, title: cost.title ?? undefined },
        { label: "Tool calls", node: <Rolling format={(n) => String(Math.round(n))} value={toolCalls} />, title: undefined },
        { label: "Model", node: view.harness.model === null ? "Default" : modelLabel(view.harness.model), title: harness },
      ].map((s) => (
        <div className={cn("flex min-w-0 flex-col gap-0.5 @3xl:flex-row @3xl:justify-between", s.label === "Model" && "hidden @3xl:flex")} key={s.label}>
          <dt className="text-muted-foreground">{s.label}</dt>
          <dd className="truncate font-medium tabular-nums" title={s.title}>
            {s.node}
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** One look per kind of mark: the legend names each once, so no two share a look. */
const MARK: Record<MarkKind, { label: string; dot: string }> = {
  question: { label: "Question", dot: "bg-primary" },
  people: { label: "People", dot: "bg-foreground/72" },
  report: { label: "Stage report", dot: "bg-muted-foreground/48" },
  pr_opened: { label: "PR opened", dot: "bg-stage-pr" },
  no_pr: { label: "No PR", dot: "bg-warning" },
  turn_ended: { label: "Turn ended", dot: "border border-muted-foreground bg-background" },
  failed: { label: "Failed", dot: "bg-destructive" },
  merged: { label: "Merged", dot: "bg-success" },
};

const barLabel = (stage: PathStage) => (stage === "queued" ? STARTING : STAGE_META[stage].label);

/** What the strip's colours and dots stand for: the stages its bars show and the kinds of marks on it, each once. It wraps on a narrow screen, so every entry stays readable. */
function TraceLegend({ trace }: { trace: Trace }) {
  const stages = [...new Set(trace.bars.map((bar) => bar.stage))];
  const kinds = [...new Set(trace.marks.map((mark) => mark.kind))];
  return (
    <ul aria-label="Legend" className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] leading-4 whitespace-nowrap text-muted-foreground">
      {stages.map((stage) => (
        <li key={stage} className="flex shrink-0 items-center gap-1.5">
          <span aria-hidden className={cn("h-2 w-3 rounded-[2px]", STAGE_META[stage].dot)} />
          {barLabel(stage)}
        </li>
      ))}
      {kinds.map((kind) => (
        <li key={kind} className="flex shrink-0 items-center gap-1.5">
          <span aria-hidden className={cn("size-1.5 rounded-full", MARK[kind].dot)} />
          {MARK[kind].label}
        </li>
      ))}
    </ul>
  );
}

/** devl's trace strip as the attempt's turns: each turn's stretch at a stage in that stage's color, idle stretches shrunk to a gap, and what people and the factory did as dots. */
function TraceStrip({ trace, starting }: { trace: Trace; starting: boolean }) {
  // Bars already there at the first render draw at once, so the server's page shows them; only later bars grow in.
  const grow = useHydrated();
  const summary = trace.turns === 0 || (trace.turns === 1 && starting) ? "No turns yet" : `${trace.turns} ${trace.turns === 1 ? "turn" : "turns"} · ${formatDuration(trace.ms)}`;
  return (
    <div className="flex flex-col gap-1.5 border-b px-4 py-2.5">
      <div className="flex items-center gap-3">
        <span className="hidden w-14 shrink-0 text-xs font-medium text-muted-foreground @md:block">Trace</span>
        <div role="img" aria-label={`Trace of this attempt: ${summary}`} className="relative h-5 min-w-0 flex-1">
          <div className="absolute inset-x-0 top-1/2 h-px -translate-y-1/2 bg-border" />
          {trace.turns > 0 ? <div className="absolute inset-y-0 left-0 rounded-sm bg-foreground/[0.04] dark:bg-foreground/[0.06]" style={{ width: `${(trace.head ?? 1) * 100}%` }} /> : null}
          {trace.bars.map((bar) => (
            <motion.span
              animate={{ opacity: 1, scaleY: 1 }}
              className={cn("absolute top-1/2 h-2.5 -translate-y-1/2 rounded-[calc(var(--radius)*0.3)]", STAGE_META[bar.stage].dot, bar.live && "animate-pulse motion-reduce:animate-none")}
              initial={grow ? { opacity: 0, scaleY: 0.4 } : false}
              key={bar.key}
              style={{ left: `calc(${bar.from * 100}% + 1px)`, width: `max(3px, calc(${(bar.to - bar.from) * 100}% - 2px))` }}
              title={`Turn ${bar.turn} · ${barLabel(bar.stage)} · ${formatDuration(bar.ms)}`}
              transition={enter}
            />
          ))}
          {trace.marks.map((mark) => (
            <span className={cn("absolute top-1/2 size-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full ring-2 ring-background", MARK[mark.kind].dot)} key={mark.key} style={{ left: `${mark.at * 100}%` }} title={mark.title} />
          ))}
          {trace.head !== null ? <span aria-hidden className="pointer-events-none absolute inset-y-0 w-px bg-foreground/48" style={{ left: `${trace.head * 100}%` }} /> : null}
        </div>
        <span className="shrink-0 text-right font-mono text-[11px] whitespace-nowrap text-muted-foreground tabular-nums">{summary}</span>
      </div>
      <div className="@md:ps-[4.25rem] [@media(max-height:32rem)]:hidden">
        <TraceLegend trace={trace} />
      </div>
    </div>
  );
}

const STATUS_TEXT: Record<FeedStatus, string> = { connecting: "Connecting", live: "Live", reconnecting: "Reconnecting", signed_out: "Signed out" };

/**
 * Visually hidden while live or first connecting: the footer already says Live, a settled job's second Live reads as
 * running, and the first second's Connecting would only push the header down and back. The live region stays mounted,
 * so a later drop to Reconnecting is announced as a change.
 */
function Connection({ status }: { status: FeedStatus }) {
  const live = status === "live" || status === "connecting";
  return (
    <span className={cn("flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground", live && "sr-only")} aria-live="polite" data-feed-status={status}>
      {status === "live" ? null : (
        <>
          <span aria-hidden className="size-1.5 rounded-full bg-muted-foreground/40" />
          {STATUS_TEXT[status]}
        </>
      )}
    </span>
  );
}

/** Why the job stands still at its stage: the Plan's current step and the header's pill read the same halt. */
function haltOf(view: JobView): Halt {
  if (view.stage === "waiting" || idleAfterInterrupt(view)) return "waiting";
  if (view.stage === "failed") return view.failedBy === "stop" ? "stopped" : "failed";
  return null;
}

function statusOf(view: JobView): { label: string; tone: Tone; live: boolean } {
  const turn = latestTurn(view);
  if (isStopping(view)) return { label: "Stopping", tone: "muted", live: true };
  if (interruptOf(view) !== null) return { label: "Interrupting", tone: "info", live: true };
  // At Queued, before the agent's first stage report, the turn's work reads Starting, as the list row and the Plan say.
  if (turn && !isTerminalTurn(turn.state) && view.stage === "queued") return { label: STARTING, tone: "info", live: true };
  if (turn && !isTerminalTurn(turn.state)) return { label: `Turn ${turn.n} ${STATE_TEXT[turn.state].toLowerCase()}`, tone: "info", live: true };
  const retrying = retryWaitOf(retryFactsOf(view));
  if (retrying) return { label: retrying, tone: "info", live: true };
  const halt = haltOf(view);
  if (halt === "waiting") return { label: STAGE_META.waiting.label, tone: "primary", live: true };
  if (halt === "stopped") return { label: FAILURE_TEXT.stop, tone: "muted", live: false };
  if (halt === "failed") return { label: "Failed", tone: "destructive", live: false };
  if (view.stage === "merged") return { label: "Merged", tone: "success", live: false };
  return { label: STAGE_META[view.stage].label, tone: "muted", live: false };
}


/** When the turn under way was requested, for the header's clock and the working header's. */
function liveSinceOf(view: JobView): number | null {
  const turn = latestTurn(view);
  if (!turn || isTerminalTurn(turn.state) || stopOf(view) !== null) return null;
  const requested = view.trace.turns.findLast((t) => t.turn === turn.id);
  return requested ? Date.parse(requested.start) : null;
}

/** devl's run replay top bar as the job's header: the title and repository, a meta line, the status pill with the running turn's clock, and the job's own Take over and Stop. It sits above the tab bar, which stays one mounted instance across tabs. */
export function ReplayHeader({ job, view, status, readAt, titled = true }: { job: string; view: JobView; status: FeedStatus; readAt: number; titled?: boolean }) {
  return (
    <MotionConfig reducedMotion="user">
      <Header job={job} view={view} status={status} now={useNow() ?? readAt} liveSince={liveSinceOf(view)} titled={titled} />
    </MotionConfig>
  );
}

/**
 * A meta line that wraps. Each item draws its separator in the padding before it, and the line starts that far left of
 * its clipping box, so a wrapped line never begins with a separator. A visually hidden item, such as the live
 * connection status while Live, takes no separator. A screen reader reads each separator as a comma, so the items do not run together.
 * Below the container's md width the line holds three lines from the start, so a cost or sandbox that arrives later
 * never pushes the tabs down. How the last turn ended, which the pill and the activity already say, shows only from
 * the container's 6xl width, where the line keeps to one row and that item alone truncates, so a turn's end never wraps it.
 */
const META =
  "-ms-3 flex min-w-0 flex-wrap content-start items-center gap-y-0.5 @max-md:min-h-[3.25rem] @6xl:flex-nowrap @6xl:[&>*]:shrink-0 @6xl:[&>*]:whitespace-nowrap text-xs text-muted-foreground [&>*:not(.sr-only)]:relative [&>*:not(.sr-only)]:ps-3 [&>*:not(.sr-only)]:before:absolute [&>*:not(.sr-only)]:before:start-1 [&>*:not(.sr-only)]:before:text-faint-foreground [&>*:not(.sr-only)]:before:content-['·'_/_',_']";

/** How the last turn ended, in the meta line only where that line has room for it: the one item that truncates. */
function TurnEnd({ text, failed }: { text: string; failed: boolean }) {
  return (
    <span title={text} className={cn("hidden min-w-0 truncate @6xl:block @6xl:shrink!", failed && "text-destructive-foreground")}>
      {text}
    </span>
  );
}

/**
 * The header's one error: the latest failed header action, floating under the header's actions so the header keeps
 * its shape. A new failure replaces it.
 */
function HeaderError({ message, onDismiss }: { message: string | null; onDismiss: () => void }) {
  return (
    <div aria-live="polite" className="pointer-events-none absolute end-4 top-full z-20 mt-1.5 flex max-w-[min(22rem,calc(100%-2rem))] justify-end">
      {message ? (
        <p role="alert" className="pointer-events-auto flex items-start gap-2 rounded-lg border border-destructive/24 bg-popover px-3 py-2 text-xs text-destructive-foreground shadow-md/5">
          <span className="min-w-0 text-pretty">{message}</span>
          <button type="button" onClick={onDismiss} aria-label="Dismiss" className="-me-1 -mt-0.5 cursor-pointer rounded-sm p-0.5 text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">
            <XIcon aria-hidden className="size-3.5" />
          </button>
        </p>
      ) : null}
    </div>
  );
}

function Header({ job, view, status, now, liveSince, titled }: { job: string; view: JobView; status: FeedStatus; now: number; liveSince: number | null; titled: boolean }) {
  const turn = latestTurn(view);
  const total = jobModel(view);
  const acts = actsOf(view);
  const can = jobActions(acts, useMe());
  const sandbox = acts.sandbox;
  const state = statusOf(view);
  // A job that is over runs no turn again in this attempt, so it keeps no clock slot.
  const over = view.stage === "failed" || view.stage === "merged";
  const [error, setError] = useState<string | null>(null);
  useHoldFocus(job, view);
  return (
    <header className="relative flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b px-4 py-2.5">
      <HeaderError message={error} onDismiss={() => setError(null)} />
      {titled ? (
        <span className="flex size-8 shrink-0 items-center justify-center rounded-lg border bg-card text-foreground shadow-xs/5">
          <BotIcon aria-hidden className="size-4" />
        </span>
      ) : null}
      <div className="min-w-48 flex-1">
        {titled ? (
          <div className="flex min-w-0 items-center gap-2">
            <PageHeading className="break-words @max-6xl:line-clamp-2 @6xl:truncate" title={view.title ?? undefined}>
              {view.title}
            </PageHeading>
            {view.repo ? <span className="hidden max-w-[40%] shrink-0 truncate rounded-md bg-muted px-1.5 font-mono text-[11px] text-muted-foreground @md:inline" title={view.repo}>{view.repo}</span> : null}
          </div>
        ) : null}
        <div className="overflow-hidden">
          <p className={META}>
            <span data-credential={turn?.credential ?? undefined} title={view.harnessFrom ? `Harness ${HARNESS_FROM_TEXT[view.harnessFrom]}` : undefined}>
              {harnessLine(view.harness)}
              {turn?.credential ? ` · ${CREDENTIAL_TEXT[turn.credential]}` : null}
            </span>
            <span className="tabular-nums">Attempt {view.attempt}</span>
            {sandbox !== "none" ? <span data-sandbox={sandbox}>{sandbox === "kept" ? "Sandbox kept" : "Sandbox"}</span> : null}
            {!turn && view.stage === "queued" ? (
              <WaitingForSlot />
            ) : turn && isTerminalTurn(turn.state) ? (
              <TurnEnd text={turn.outcome ? turnEndText(turn.n, turn.outcome, view.repo) : `Turn ${turn.n} ${STATE_TEXT[turn.state].toLowerCase()}`} failed={turn.state === "failed"} />
            ) : null}
            <Spend model={total} computeSeconds={jobComputeSeconds(view, now)} suffix={view.attempt > 1 && total.usd !== null ? " in total" : undefined} />
            {view.repo ? <span className={cn("max-w-full truncate font-mono", titled && "@md:hidden")}>{view.repo}</span> : null}
            {view.pr ? (
              <a href={view.pr.url} target="_blank" rel="noreferrer" className="flex items-center gap-1 font-medium text-foreground underline-offset-4 hover:underline">
                <GitPullRequestIcon aria-hidden className="size-3.5" />
                PR #{view.pr.number}
              </a>
            ) : null}
            <Connection status={status} />
          </p>
        </div>
      </div>
      <div className="flex w-full flex-col items-start gap-2 @4xl:ms-auto @4xl:w-auto @4xl:flex-row @4xl:items-center">
        {/* The pill sits at the far end with the clock's slot before it, so neither a header action that comes or goes nor an empty clock moves it. */}
        <div className="flex items-center gap-2 @4xl:order-last">
          {view.checks ? <ChecksPill checks={view.checks} className="hidden @4xl:flex" /> : null}
          <span className={cn("inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full ps-1.5 pe-2.5 text-xs font-medium whitespace-nowrap", PILL[state.tone])}>
            <LiveDot live={state.live} tone={state.tone} />
            <AnimatePresence initial={false} mode="wait">
              <motion.span animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -6 }} initial={{ opacity: 0, y: 6 }} key={state.label} transition={enter}>
                {state.label}
              </motion.span>
            </AnimatePresence>
          </span>
          {over ? null : <time aria-hidden={liveSince === null} className="min-w-10 text-center text-xs text-muted-foreground tabular-nums @4xl:order-first @4xl:text-end">{liveSince !== null ? formatDuration(now - liveSince) : null}</time>}
        </div>
        <div className="flex items-start gap-2 empty:hidden">
          {driverOfView(view) === null ? <DriverBar job={job} view={view} onError={setError} /> : null}
          {can.stop === true ? <StopButton job={job} pr={view.pr !== null} /> : null}
        </div>
      </div>
    </header>
  );
}

/** A tint, no border: the pill states, it does not invite a click. */
const PILL: Record<Tone, string> = {
  destructive: "bg-destructive/8 text-destructive-foreground",
  info: "bg-info/8",
  primary: "bg-primary/8 text-primary-text",
  success: "bg-success/8 text-success-foreground",
  muted: "bg-muted",
};

type PrBadge = { label: string; variant: "info" | "success" | "secondary" | "outline" | "warning" };

/**
 * The PR's state, read from the attempt's newest PR request and that request's own turn, both folded over every row,
 * so a later turn that asked for nothing yet, or a request whose row left the window, leaves it as it was.
 */
export function prBadgeOf(view: JobView): PrBadge {
  if (view.merge.prState === "merged" || view.stage === "merged") return { label: "Merged", variant: "success" };
  if (view.merge.prState === "closed") return { label: "Closed", variant: "secondary" };
  if (view.pr) return { label: "Open", variant: "info" };
  const request = view.prRequest;
  if (!request) return { label: "Not requested", variant: "secondary" };
  const pr = view.turns.find((t) => t.id === request.turn)?.pr;
  if (pr?.result?.kind === "failed") return { label: "No PR", variant: "warning" };
  if (pr && pr.dispatches > pr.failures) return { label: "Opening", variant: "outline" };
  return { label: "Requested", variant: "secondary" };
}

/**
 * A long message keeps to its first lines behind a fade, with Show all to read the rest in place: no scroll box inside
 * the scrolling page, which a keyboard could not always reach.
 */
function Clamped({ children, narrow }: { children: ReactNode; narrow: string }) {
  const box = useRef<HTMLDivElement>(null);
  const [over, setOver] = useState(false);
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const measure = () => setOver(el.scrollHeight > el.clientHeight + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    return () => observer.disconnect();
  }, []);
  return (
    <>
      <div ref={box} className={cn("overflow-hidden", !open && narrow, !open && over && "mask-b-from-60%")}>
        <div>{children}</div>
      </div>
      {over || open ? (
        <button type="button" aria-expanded={open} onClick={() => setOpen((o) => !o)} className="-ms-1.5 mt-0.5 inline-flex h-6 min-w-12 cursor-pointer items-center rounded-md px-1.5 text-xs font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">
          {open ? "Show less" : "Show all"}
        </button>
      ) : null}
    </>
  );
}

/** devl's output card as what the job has produced: its PR and the agent's latest message. Below the widest layout the message keeps to a few lines. */
function JobOutput({ view, live, onTab }: { view: JobView; live: boolean; onTab: (tab: JobTab) => void }) {
  const text = view.latestMessage?.text || null;
  const badge = prBadgeOf(view);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1400);
    return () => clearTimeout(t);
  }, [copied]);
  return (
    <div className="rounded-xl border bg-card">
      <div className="flex items-center gap-3 border-b p-4 @max-6xl:px-3 @max-6xl:py-2.5">
        <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-stage-pr/12 text-stage-pr @max-6xl:size-7">
          <GitPullRequestIcon aria-hidden className="size-4" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="truncate font-medium">
            {view.pr ? (
              <a href={view.pr.url} target="_blank" rel="noreferrer" className="underline-offset-4 hover:underline">
                PR #{view.pr.number}
              </a>
            ) : (
              "PR"
            )}
          </div>
          <div className="truncate text-xs text-muted-foreground">{view.prRequest?.title ?? "The agent has not asked for one yet"}</div>
        </div>
        <AnimatePresence initial={false} mode="popLayout">
          <motion.span animate={{ scale: 1, opacity: 1 }} exit={{ scale: 0.95, opacity: 0 }} initial={{ scale: 0.95, opacity: 0 }} key={badge.label} transition={enter}>
            <Badge variant={badge.variant}>{badge.label}</Badge>
          </motion.span>
        </AnimatePresence>
      </div>
      <div className="p-4 @max-6xl:p-3">
        <h3 className="mb-2 text-xs font-medium text-muted-foreground">Latest from the agent</h3>
        <div className="min-h-16 rounded-xl border p-3 text-sm/6 break-words whitespace-pre-wrap @max-6xl:min-h-0">
          {text ? (
            <Clamped narrow="max-h-[12lh] @max-6xl:max-h-[5lh]">
              <AgentText text={text} />
            </Clamped>
          ) : (
            <span className="flex items-center gap-2 text-xs text-muted-foreground">
              {live ? <span aria-hidden className="size-1.5 animate-pulse rounded-full bg-info motion-reduce:animate-none" /> : null}
              {live ? "No message yet. The agent is working." : "No message yet."}
            </span>
          )}
        </div>
        <div className="mt-3 flex gap-2">
          <Button
            disabled={!text}
            onClick={() => {
              if (text) navigator.clipboard?.writeText(text).catch(() => {});
              setCopied(true);
            }}
            className={cn(press, "min-w-22")}
            variant="outline"
          >
            {copied ? <CheckIcon /> : <CopyIcon />}
            {copied ? "Copied" : "Copy"}
          </Button>
          <Button className={press} onClick={() => onTab("diff")} variant="ghost">
            <FileDiffIcon />
            Open diff
          </Button>
        </div>
      </div>
    </div>
  );
}

function ShowEarlier({ loadOlder }: { loadOlder: () => Promise<void> }) {
  const [pending, startTransition] = useTransition();
  return (
    <Button type="button" variant="ghost" size="sm" disabled={pending} className="press mb-2 self-center" onClick={() => startTransition(loadOlder)}>
      {pending ? <Spinner /> : <ChevronUpIcon />}
      Show earlier
    </Button>
  );
}

const WORKING_TEXT = { pending: "Starting the sandbox", running: "Agent working" } as const;

function workingText(view: JobView, status: FeedStatus): string | null {
  const state = latestTurn(view)?.state;
  if (status !== "live" || stopOf(view) !== null) return null;
  if (interruptOf(view) !== null) return "Interrupting";
  return state === "pending" || state === "running" ? WORKING_TEXT[state] : null;
}

const arrivedLive = (key: string, lastInitialKey: string | null) => lastInitialKey !== null && isAfter(parseCursor(key) ?? JOB_START, parseCursor(lastInitialKey) ?? JOB_START);

/**
 * Each group's heading, at the index of the row it sits above, by one rule that holds whatever comes later: a later turn
 * that opens a group names its stage and turn, and a Queued group where the attempt's first turn was requested reads
 * Starting. A first group the window cut reads Starting once it lies after the first turn's request. An attempt's card
 * heads its group, so the heading sits under the card, above the group's next row.
 */
export function groupHeadings(entries: readonly Entry[], firstTurnAt: string | undefined): (string | null)[] {
  const headings: (string | null)[] = entries.map(() => null);
  let at = -1;
  entries.forEach((entry, i) => {
    const { stage, item } = entry;
    const requested = item.kind === "turn" && item.mark.phase === "requested" ? item.n : null;
    if (entry.heads) {
      const cut = i === 0 && stage === "queued" && firstTurnAt !== undefined && Date.parse(item.at) > Date.parse(firstTurnAt);
      at = item.kind === "attempt" ? -1 : i;
      if (at >= 0) headings[at] = requested !== null && requested > 1 ? `${STAGE_META[stage].label} · Turn ${requested}` : cut ? STARTING : STAGE_META[stage].label;
    } else if (at < 0) {
      at = i;
      headings[at] = STAGE_META[stage].label;
    }
    if (requested === 1 && stage === "queued") headings[at] = STARTING;
  });
  return headings;
}

function GroupHead({ entry, first, label }: { entry: Entry; first: boolean; label: string }) {
  return (
    <div className={cn("flex items-center gap-2 px-2 pb-1 text-xs text-muted-foreground", first ? "pt-0" : "pt-4")}>
      <span aria-hidden className={cn("size-2 rounded-full", STAGE_META[entry.stage].dot)} />
      <span className="truncate font-medium">{label}</span>
    </div>
  );
}

export interface RunReplayProps {
  job: string;
  view: JobView;
  status: FeedStatus;
  lastInitialKey: string | null;
  loadOlder: () => Promise<void>;
  onTab: (tab: JobTab) => void;
  readAt: number;
  /** Prompt, checks, earlier attempts and the message box, under the output. */
  details: ReactNode;
}

/**
 * devl's run replay as a job's Timeline under its header and the tab bar: the attempt's trace, the stages as the plan,
 * every timeline item in the activity log, and the next action with the job's output on the right. Narrower, the output
 * column sits above the activity beside the plan, and on one column it leads, above the plan, so the next action stays first.
 */
export function RunReplay({ job, view, status, lastInitialKey, loadOlder, onTab, readAt, details }: RunReplayProps) {
  const now = Math.max(useNow() ?? readAt, ...view.items.slice(-1).map((item) => Date.parse(item.at)));
  const entries = useMemo(() => entriesOf(view.items, now, view.windowStage, view.trace.stretches), [view.items, now, view.windowStage, view.trace.stretches]);
  const firstTurnAt = view.trace.turns[0]?.start;
  const headings = useMemo(() => groupHeadings(entries, firstTurnAt), [entries, firstTurnAt]);
  const halt = haltOf(view);
  const steps = useMemo(() => planOf(view.stage === "merged", halt, view.path, view.trace, now), [view.stage, halt, view.path, view.trace, now]);
  const trace = useMemo(() => traceOf(view.trace, now), [view.trace, now]);
  const working = workingText(view, status);
  const liveSince = liveSinceOf(view);
  const activityHeading = useId();
  const computeSeconds = jobComputeSeconds(view, now);
  const current = steps.find((s) => s.status === "running" || s.status === "waiting" || s.status === "stopped" || s.status === "failed");
  const calling = view.trace.calling.at(-1)?.title ?? null;
  const step = current ? `${stepLabel(current)}${current.calling ? ` · ${current.calling}` : ""}` : calling;
  return (
    <MotionConfig reducedMotion="user">
      <div className="@container relative isolate flex w-full flex-col bg-background text-sm text-foreground">
        <TraceStrip trace={trace} starting={latestTurn(view)?.started === false} />
        <div className="grid grid-cols-[minmax(0,1fr)] [grid-template-areas:'output'_'rail'_'activity'] @3xl:grid-cols-[17.5rem_minmax(0,1fr)] @3xl:grid-rows-[auto_1fr] @3xl:[grid-template-areas:'rail_output'_'rail_activity'] @6xl:grid-cols-[17.5rem_minmax(0,1fr)_minmax(0,26rem)] @6xl:grid-rows-1 @6xl:[grid-template-areas:'rail_activity_output']">
          {/* The shell's header and footer stick only on windows at least 32rem tall, so below that the rail and output stick to the top. */}
          <aside aria-label="Plan" className="border-b [grid-area:rail] @3xl:border-e @3xl:border-b-0">
            <div className="flex flex-col gap-4 p-4 @3xl:sticky @3xl:top-0 @3xl:h-full @3xl:max-h-svh @3xl:overflow-y-auto @3xl:[@media(min-height:32rem)]:top-11 @3xl:[@media(min-height:32rem)]:max-h-[calc(100svh-5.25rem)]">
              <Plan steps={steps} live={working !== null} slotWait={!latestTurn(view) && view.stage === "queued"} footer={<Stats view={view} computeSeconds={computeSeconds} />} />
            </div>
          </aside>
          <section aria-label="Output" className="border-b p-4 [grid-area:output] @6xl:border-s @6xl:border-b-0">
            <div className="flex flex-col gap-4 @6xl:sticky @6xl:top-4 @6xl:max-h-[calc(100svh-2rem)] @6xl:overflow-y-auto @6xl:[@media(min-height:32rem)]:top-15 @6xl:[@media(min-height:32rem)]:max-h-[calc(100svh-6.25rem)]">
              <h2 className="-mb-2 hidden font-medium @6xl:block">Output</h2>
              <NextAction job={job} view={view} />
              <JobOutput view={view} live={working !== null} onTab={onTab} />
              {details}
            </div>
          </section>
          <section aria-labelledby={activityHeading} className="flex min-w-0 flex-col p-4 [grid-area:activity]">
            <h2 id={activityHeading} className="mb-2 font-medium">
              Activity
            </h2>
            {view.hasOlder ? <ShowEarlier loadOlder={loadOlder} /> : null}
            <ol className="flex flex-col" aria-label="Activity log" data-events={view.events}>
              {entries.map((entry, i) => (
                <li key={entry.item.key} data-key={entry.item.key} className={arrivedLive(entry.item.key, lastInitialKey) ? "timeline-enter" : undefined}>
                  {headings[i] ? <GroupHead entry={entry} first={i === 0} label={headings[i]} /> : null}
                  <ActivityRow entry={entry} job={job} />
                </li>
              ))}
            </ol>
            <div role="status" className="px-2 pt-2 empty:absolute empty:p-0">
              {working ? <WorkingOutLoud title={working} step={step} since={liveSince} /> : null}
            </div>
          </section>
        </div>
      </div>
    </MotionConfig>
  );
}
