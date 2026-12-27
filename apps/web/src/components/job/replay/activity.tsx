"use client";

import { type CredentialSource, type ExternalSource, JobId, sourceRefOf, type StoredCause } from "@factory/core";
import { PR_FAILURE_HINTS, PR_FAILURE_TEXT, type PrEvidence, shortShas } from "@factory/events";
import {
  ArrowRightIcon,
  BanIcon,
  CheckIcon,
  ChevronDownIcon,
  CircleDashedIcon,
  CircleDotIcon,
  FilePenIcon,
  FlagIcon,
  GitPullRequestIcon,
  HandIcon,
  InfoIcon,
  ListChecksIcon,
  type LucideIcon,
  MessageSquareIcon,
  PlayIcon,
  RotateCcwIcon,
  SearchIcon,
  SparklesIcon,
  SquareIcon,
  SquareTerminalIcon,
  TriangleAlertIcon,
  UndoDotIcon,
  WrenchIcon,
  XIcon,
} from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { type ReactNode, useId, useState, useSyncExternalStore } from "react";
import { Who } from "@/components/activity/actor-names";
import { CheckList, checksTitle } from "@/components/job/checks";
import { StageBadge } from "@/components/stage-badge";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { Tooltip, TooltipPopup, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { FAILURE_TEXT, formatDuration, formatFullTime, meteringText, outcomeText, SCREENSHOT_REJECTION_TEXT, turnEndLine } from "../../../live/format";
import type { ControlPhase, TimelineItem, TurnMark } from "../../../live/timeline";
import { useNow } from "../../../live/use-now";
import type { Entry } from "./model";
import { AgentText, inputSummary } from "./agent-text";
import { ToolReceipt } from "./tool-receipt";

type Of<K extends TimelineItem["kind"]> = Extract<TimelineItem, { kind: K }>;

const spring = { type: "spring", duration: 0.3, bounce: 0 } as const;

const TOOL: Record<string, { icon: LucideIcon; text: string; bar: string }> = {
  execute: { icon: SquareTerminalIcon, text: "text-tool-execute-foreground", bar: "bg-tool-execute" },
  edit: { icon: FilePenIcon, text: "text-tool-edit-foreground", bar: "bg-tool-edit" },
  delete: { icon: FilePenIcon, text: "text-tool-edit-foreground", bar: "bg-tool-edit" },
  move: { icon: FilePenIcon, text: "text-tool-edit-foreground", bar: "bg-tool-edit" },
  read: { icon: SearchIcon, text: "text-info-foreground", bar: "bg-info" },
  search: { icon: SearchIcon, text: "text-info-foreground", bar: "bg-info" },
  fetch: { icon: SearchIcon, text: "text-info-foreground", bar: "bg-info" },
  think: { icon: SparklesIcon, text: "text-muted-foreground", bar: "bg-muted-foreground" },
};
const OTHER_TOOL = { icon: WrenchIcon, text: "text-muted-foreground", bar: "bg-muted-foreground" };

type Tone = "muted" | "success" | "warning" | "destructive" | "primary";
const TONE: Record<Tone, string> = {
  muted: "text-muted-foreground",
  success: "text-success-foreground",
  warning: "text-warning-foreground",
  destructive: "text-destructive-foreground",
  primary: "text-primary-text",
};

const noSubscription = () => () => {};

/** The time since the group began, with the wall-clock time on hover once in the browser. */
function Offset({ entry }: { entry: Entry }) {
  const inBrowser = useSyncExternalStore(noSubscription, () => true, () => false);
  return (
    <time dateTime={entry.item.at} title={inBrowser ? formatFullTime(new Date(entry.item.at)) : undefined} className="whitespace-nowrap pt-px text-right font-mono text-[11px] text-muted-foreground tabular-nums">
      {formatDuration(entry.offset)}
    </time>
  );
}

/** devl's activity row: offset, icon, then what happened. */
function Line({ entry, icon: Icon, tone = "muted", children }: { entry: Entry; icon: LucideIcon; tone?: Tone; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[3.25rem_1rem_minmax(0,1fr)] items-start gap-x-3 px-2 py-2 text-xs">
      <Offset entry={entry} />
      <Icon aria-hidden className={cn("mt-px size-4", TONE[tone])} />
      <div className="flex min-w-0 flex-col gap-1.5 pt-px leading-relaxed">{children}</div>
    </div>
  );
}

/** devl's tool row: a button over the row that opens its details below it. */
function Expandable({ entry, icon: Icon, iconClass, head, aside, label, children }: { entry: Entry; icon: LucideIcon; iconClass: string; head: ReactNode; aside?: ReactNode; label?: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  return (
    <div className={cn("rounded-lg transition-colors duration-150", open && "bg-muted/48")}>
      <button
        aria-controls={panelId}
        aria-expanded={open}
        aria-label={label}
        className="grid w-full cursor-pointer grid-cols-[3.25rem_1rem_minmax(0,1fr)_auto] items-start gap-x-3 rounded-lg px-2 py-2 text-left text-xs outline-none transition-colors duration-150 hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring"
        onClick={() => setOpen((o) => !o)}
        type="button"
      >
        <Offset entry={entry} />
        <Icon aria-hidden className={cn("mt-px size-4", iconClass)} />
        <span className="min-w-0">{head}</span>
        <span className="flex items-center gap-3 pt-px">
          {aside}
          <ChevronDownIcon aria-hidden className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform duration-200", open && "rotate-180")} />
        </span>
      </button>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div animate={{ height: "auto", opacity: 1 }} className="overflow-hidden" exit={{ height: 0, opacity: 0 }} id={panelId} initial={{ height: 0, opacity: 0 }} transition={spring}>
            <div className="ms-[5.5rem] me-2 mb-2">{children}</div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

/** devl's arguments box, for a prompt or a PR body: written text, with its code spans and fences drawn as code. */
function Box({ label, children }: { label: string; children: string }) {
  return (
    <div className="grid gap-2 rounded-lg border bg-background p-3 text-xs dark:bg-input/24">
      <div className="text-muted-foreground">{label}</div>
      <div className="break-words whitespace-pre-wrap text-foreground">
        <AgentText text={children} />
      </div>
    </div>
  );
}

function Waterfall({ start, ms, total, tone, live: running }: { start: number; ms: number; total: number; tone: string; live: boolean }) {
  const reduce = useReducedMotion();
  const live = running && !reduce;
  return (
    <span aria-hidden className="relative block h-1.5 w-28 overflow-hidden rounded-full bg-muted">
      <motion.span
        animate={{ scaleX: 1, opacity: live ? [0.5, 1, 0.5] : 1 }}
        className={cn("absolute inset-y-0 block min-w-0.5 origin-left rounded-full", tone)}
        initial={{ scaleX: 0 }}
        style={{ left: `${Math.min(start / total, 1) * 100}%`, width: `${Math.max((ms / total) * 100, 2)}%` }}
        transition={live ? { scaleX: spring, opacity: { duration: 1.2, repeat: Infinity, ease: "easeInOut" } } : spring}
      />
    </span>
  );
}

/** The first line worth a glance: not blank and not a code fence. */
const firstLine = (text: string | null) => text?.split("\n").find((line) => line.trim() !== "" && !line.trim().startsWith("```"))?.trim() ?? null;

const TOOL_STATE: Record<Of<"tool">["status"], string> = { running: "running", completed: "completed", failed: "failed", interrupted: "interrupted" };

function Tool({ entry, item }: { entry: Entry; item: Of<"tool"> }) {
  const now = useNow();
  const meta = TOOL[item.toolKind] ?? OTHER_TOOL;
  const failed = item.status === "failed";
  const running = item.status === "running";
  const ms = entry.ms ?? (running && now !== null ? Math.max(now - Date.parse(item.at), 0) : 0);
  const args = firstLine(inputSummary(item.toolKind, item.input));
  const result = firstLine(item.output);
  const added = item.diffs.reduce((n, d) => n + d.added, 0);
  const removed = item.diffs.reduce((n, d) => n + d.removed, 0);
  const took = entry.ms === null || running ? "" : `, ${formatDuration(entry.ms)}`;
  return (
    <Expandable
      entry={entry}
      icon={meta.icon}
      iconClass={failed ? "text-destructive-foreground" : meta.text}
      label={`${item.title}, ${TOOL_STATE[item.status]}${took}. Details`}
      head={
        <>
          <span className="flex items-center gap-2">
            <span className={cn("truncate font-mono text-xs font-medium", failed && "text-destructive-foreground")}>{item.title}</span>
            {item.diffs.length > 0 ? (
              <span className="shrink-0 font-mono text-[11px] tabular-nums">
                <span className={added > 0 ? "text-success-foreground" : "text-muted-foreground"}>+{added}</span> <span className={removed > 0 ? "text-destructive-foreground" : "text-muted-foreground"}>−{removed}</span>
              </span>
            ) : null}
          </span>
          {args && args !== item.title ? <span className="mt-0.5 block truncate font-mono text-[11px] text-muted-foreground">{args}</span> : null}
          {result ? <span className={cn("mt-1 block truncate text-xs", failed ? "text-destructive-foreground" : "text-foreground")}>{result}</span> : null}
        </>
      }
      aside={
        <>
          <span className="hidden @md:block">
            <Waterfall live={running} ms={ms} start={entry.offset} tone={failed ? "bg-destructive" : item.status === "interrupted" ? "bg-muted-foreground/48" : meta.bar} total={entry.span} />
          </span>
          <span className="flex w-16 items-center justify-end gap-1 text-xs whitespace-nowrap text-muted-foreground tabular-nums">
            {running ? (
              <span className="flex items-center gap-1.5">
                <span className="size-1.5 animate-pulse rounded-full bg-info motion-reduce:animate-none" />
                running
              </span>
            ) : failed ? (
              <span className="flex items-center gap-1 text-destructive-foreground">
                <TriangleAlertIcon aria-hidden className="size-3" />
                failed
              </span>
            ) : item.status === "interrupted" ? (
              <span>interrupted</span>
            ) : (
              <span>{entry.ms === null ? "done" : formatDuration(entry.ms)}</span>
            )}
          </span>
        </>
      }
    >
      <ToolReceipt tool={item} />
    </Expandable>
  );
}

function TurnSpend({ metering }: { metering: Extract<TurnMark, { phase: "ended" }>["metering"] }) {
  const { text, title } = meteringText(metering);
  return (
    <span className="text-muted-foreground tabular-nums" title={title ?? undefined}>
      {` · ${text}`}
    </span>
  );
}

function Turn({ entry, item }: { entry: Entry; item: Of<"turn"> }) {
  const { mark } = item;
  switch (mark.phase) {
    case "requested":
      if (item.n === 1) {
        return (
          <Line entry={entry} icon={CircleDashedIcon}>
            <span className="text-muted-foreground">Turn {item.n} requested</span>
          </Line>
        );
      }
      return (
        <Expandable entry={entry} icon={CircleDashedIcon} iconClass="text-muted-foreground" head={<span className="block pt-px text-muted-foreground">Turn {item.n} requested</span>}>
          <Box label="Prompt">{mark.prompt}</Box>
        </Expandable>
      );
    case "started":
      return (
        <Line entry={entry} icon={PlayIcon}>
          <span className="text-muted-foreground">
            Turn {item.n} started in a sandbox <span className="font-mono text-[11px]">{mark.sandboxId}</span>
            {mark.credential ? <span data-credential={mark.credential}>, {CREDENTIAL_USE[mark.credential]}</span> : null}
          </span>
        </Line>
      );
    case "resumed":
      return (
        <Line entry={entry} icon={RotateCcwIcon} tone="warning">
          <span className="text-muted-foreground">
            Turn {item.n} resumed by run {mark.generation}
          </span>
        </Line>
      );
    case "ended": {
      const ok = mark.outcome === "done";
      const halted = mark.outcome === "cancelled" || mark.outcome === "interrupted";
      return (
        <Line entry={entry} icon={ok ? CheckIcon : halted ? SquareIcon : XIcon} tone={ok ? "success" : halted ? "muted" : "destructive"}>
          <span className={cn(!ok && !halted && "text-destructive-foreground")}>
            {turnEndLine(item.n, mark.text)}
            <TurnSpend metering={mark.metering} />
          </span>
        </Line>
      );
    }
  }
}

function Screenshots({ evidence, job }: { evidence: PrEvidence; job: string }) {
  const left = evidence.rejected.length;
  return (
    <div className="flex flex-col gap-3 pt-1">
      {evidence.shots.length > 0 ? (
        <ul aria-label="Screenshots" className="flex flex-wrap gap-3">
          {evidence.shots.map((shot) => {
            const src = `/api/jobs/${encodeURIComponent(job)}/screenshots/${shot.blob_sha}`;
            return (
              <li key={shot.blob_sha}>
                <Card render={<figure />} className="w-56 overflow-hidden rounded-xl before:rounded-[calc(var(--radius-xl)-1px)]">
                  <Tooltip>
                    <TooltipTrigger render={<a href={src} target="_blank" rel="noreferrer" />} className="block border-b bg-muted/40 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset">
                      <img src={src} width={shot.width} height={shot.height} loading="lazy" alt={shot.caption} className="aspect-[16/10] h-auto w-full object-cover object-top" />
                    </TooltipTrigger>
                    <TooltipPopup>
                      Open full size, <span className="tabular-nums">{shot.width} × {shot.height}</span>
                    </TooltipPopup>
                  </Tooltip>
                  <figcaption className="line-clamp-3 px-3 py-2 text-xs leading-snug text-muted-foreground">{shot.caption}</figcaption>
                </Card>
              </li>
            );
          })}
        </ul>
      ) : null}
      {left > 0 ? (
        <Alert variant="warning" role="note" className="max-w-xl py-2.5 text-xs">
          <TriangleAlertIcon aria-hidden />
          <AlertTitle>
            {left} {left === 1 ? "screenshot was" : "screenshots were"} not attached
          </AlertTitle>
          <AlertDescription>
            <ul aria-label="Screenshots not attached" className="flex flex-col gap-0.5">
              {evidence.rejected.map((r) => (
                <li key={r.file}>
                  <span className="font-medium text-foreground">{r.file}</span>: {SCREENSHOT_REJECTION_TEXT[r.reason]}.
                </li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      ) : null}
    </div>
  );
}

/** A failed PR's line, worded as its question words it, so the row and the question read the same. */
export const prFailureLine = (reason: Of<"pr_failed">["reason"], detail: string): string => (detail.trim() ? `${PR_FAILURE_TEXT[reason]} (${shortShas(detail.trim())}).` : `${PR_FAILURE_TEXT[reason]}.`);

const CONTROL_TEXT = { steer: "sent a message", interrupt: "interrupted the turn", stop: "stopped the job" } as const;

const PHASE_TEXT: Record<ControlPhase, string> = {
  recorded: "Recorded",
  delivered: "Delivered to the agent",
  applied: "Applied",
  no_turn: "No turn was running, so there was nothing to interrupt",
  superseded_by_stop: "Superseded by the stop",
  superseded_by_interrupt: "Superseded by the interrupt",
};

const SETTLED: ReadonlySet<ControlPhase> = new Set(["no_turn", "superseded_by_stop", "superseded_by_interrupt"]);

const phaseText = (control: Of<"control">["control"], phase: ControlPhase) => {
  if (phase === "no_turn" && control.kind === "steer") return "The job ended before your message reached the agent";
  if (phase === "applied") return control.appliedAs === "turn" ? "Applied as a new turn" : control.kind === "stop" ? "Stopped" : "Applied";
  return PHASE_TEXT[phase];
};

/** A control that stays recorded this long shows that the factory is behind, not that it lost the control. */
const SLOW_CONTROL_MS = 30_000;

function StillWaiting({ since }: { since: string }) {
  const now = useNow();
  if (now === null || now - Date.parse(since) <= SLOW_CONTROL_MS) return null;
  return <p className="text-muted-foreground">Still waiting for the factory; it retries every minute.</p>;
}

const THREAD: { readonly [S in ExternalSource]: string } = { github: "its GitHub issue", linear: "its Linear issue" };

function fromThread(job: string): string | null {
  const id = JobId.safeParse(job);
  const ref = id.success ? sourceRefOf(id.data) : null;
  return ref ? ` from ${THREAD[ref.source]}` : null;
}

function Control({ entry, item, job }: { entry: Entry; item: Of<"control">; job: string }) {
  const { control } = item;
  const phases: ControlPhase[] = SETTLED.has(control.phase) ? ["recorded", control.phase] : ["recorded", "delivered", "applied"];
  const reached = phases.indexOf(control.phase);
  const who =
    control.reason === "pr_closed" ? (
      "The PR was closed on GitHub, so the factory stopped the job"
    ) : control.reason === "recipe_landed" ? (
      "Main has a recipe now, so the factory stopped the onboarding job"
    ) : (
      <>
        <Who actor={control.by} className="text-muted-foreground" /> {CONTROL_TEXT[control.kind]}
        {control.reason === "source" ? fromThread(job) : null}
      </>
    );
  return (
    <Line entry={entry} icon={control.kind === "stop" ? SquareIcon : control.kind === "interrupt" ? CircleDotIcon : MessageSquareIcon} tone="muted">
      <span className="text-muted-foreground">{who}</span>
      {control.text ? (
        <div className="break-words whitespace-pre-wrap text-foreground">
          <AgentText text={control.text} />
        </div>
      ) : null}
      <ol className="flex flex-wrap items-center gap-x-1.5 gap-y-1" aria-label="Control state">
        {phases.map((phase, i) => (
          <li key={phase} className={cn("flex items-center gap-1.5", i <= reached ? "text-foreground" : "text-faint-foreground")} aria-current={i === reached ? "step" : undefined}>
            {i > 0 ? <ArrowRightIcon aria-hidden className="size-3 text-muted-foreground/60" /> : null}
            {phaseText(control, phase)}
          </li>
        ))}
      </ol>
      {control.phase === "recorded" ? <StillWaiting since={item.at} /> : null}
    </Line>
  );
}

function DriverChange({ entry, item }: { entry: Entry; item: Of<"driver"> }) {
  const who = <Who actor={item.by} className="text-muted-foreground" />;
  const text =
    item.driver !== null ? (
      item.previous && item.previous !== item.by ? (
        <>
          {who} took over from <Who actor={item.previous} className="text-muted-foreground" />. The factory starts nothing on its own.
        </>
      ) : (
        <>{who} took over. The factory starts nothing on its own.</>
      )
    ) : item.previous && item.previous !== item.by ? (
      <>
        {who} handed back <Who actor={item.previous} className="text-muted-foreground" />
        &rsquo;s hold. The factory picks the job up from here.
      </>
    ) : (
      <>{who} handed back. The factory picks the job up from here.</>
    );
  return (
    <Line entry={entry} icon={item.driver !== null ? HandIcon : UndoDotIcon}>
      <span className="text-muted-foreground">{text}</span>
      {item.note ? <blockquote className="border-l-2 border-foreground/20 pl-3 break-words whitespace-pre-wrap text-foreground">
          <AgentText text={item.note} />
        </blockquote> : null}
    </Line>
  );
}

/** How a turn's start names the model key it billed, in words, not as the header's short label. */
const CREDENTIAL_USE: Record<CredentialSource, string> = { subscription: "using a Claude subscription", api_key: "using your API key", proxy: "using the factory's model key" };

const CAUSE_TEXT: Readonly<Record<StoredCause, string>> = {
  report: "reported by the agent",
  resume: "to resume the session",
  conflict: "to resolve a merge conflict",
  merged: "the PR was merged",
  stop: FAILURE_TEXT.stop,
  closed: "the PR was closed on GitHub",
  pr_result: "after the PR step",
  changes: "changes were requested",
  ci_failed: "CI failed",
  turn_failed: "the turn failed",
  retry: "for the new attempt",
  watchdog: FAILURE_TEXT.watchdog,
  reclaim: FAILURE_TEXT.reclaim,
};

function AttemptDivider({ item }: { item: Of<"attempt"> }) {
  const ended = item.failure === "turn_failed" && item.outcome ? `${FAILURE_TEXT.turn_failed}: ${outcomeText(item.outcome, null)}` : FAILURE_TEXT[item.failure];
  return (
    <section aria-label={`Attempt ${item.n}`} className="flex flex-col gap-2 px-2 pt-2 pb-2">
      <h2 className="flex items-center gap-1.5 text-xs font-medium text-foreground">
        <RotateCcwIcon aria-hidden className="size-3.5 text-muted-foreground" />
        Attempt {item.n}
      </h2>
      <div className="flex flex-col gap-1.5 rounded-lg border bg-muted/40 px-3 py-2 text-xs leading-relaxed">
        <p className="text-pretty text-muted-foreground">
          <Who actor={item.by} /> retried the job after attempt {item.n - 1} ended: {ended.toLowerCase()}.
          {item.pr ? (
            <>
              {" "}
              <a href={item.pr.url} target="_blank" rel="noreferrer" className="font-medium text-foreground underline-offset-4 hover:underline">
                PR #{item.pr.number}
              </a>{" "}
              {item.pr.closedBy === "factory" ? "was closed as superseded." : "was closed on GitHub."}
            </>
          ) : null}{" "}
          The new attempt starts from the repo&apos;s default branch, on a fresh one.
        </p>
        {item.note ? <blockquote className="border-l-2 border-foreground/20 pl-3 break-words whitespace-pre-wrap text-foreground">
          <AgentText text={item.note} />
        </blockquote> : null}
      </div>
    </section>
  );
}

/** One timeline item as a row of devl's activity log. */
export function ActivityRow({ entry, job }: { entry: Entry; job: string }) {
  const { item } = entry;
  switch (item.kind) {
    case "attempt":
      return <AttemptDivider item={item} />;
    case "queued":
      return (
        <Line entry={entry} icon={CircleDotIcon}>
          <span className="text-muted-foreground">Claimed and queued</span>
        </Line>
      );
    case "stage":
      return (
        item.to === "failed" && item.cause === "stop" ? (
          // A person's stop is never an error: the row names the stop in the neutral tone, as the pill and the Plan do.
          <Line entry={entry} icon={SquareIcon}>
            <span className="flex flex-wrap items-center gap-2">
              <Badge variant="outline">
                <SquareIcon aria-hidden className="size-2.5 text-muted-foreground" fill="currentColor" strokeWidth={0} />
                {FAILURE_TEXT.stop}
              </Badge>
            </span>
          </Line>
        ) : (
          <Line entry={entry} icon={ArrowRightIcon} tone={item.to === "failed" ? "destructive" : "muted"}>
            <span className="flex flex-wrap items-center gap-2">
              <StageBadge stage={item.to} />
              <span className="text-muted-foreground">{CAUSE_TEXT[item.cause]}</span>
            </span>
          </Line>
        )
      );
    case "stage_refused":
      return (
        <Line entry={entry} icon={TriangleAlertIcon} tone="warning">
          <span className="text-muted-foreground">
            A move to {item.to} was refused: {item.reason}
          </span>
        </Line>
      );
    case "turn":
      return <Turn entry={entry} item={item} />;
    case "message":
      return (
        <Line entry={entry} icon={item.role === "thought" ? SparklesIcon : MessageSquareIcon}>
          <div className={cn("text-pretty break-words whitespace-pre-wrap", item.role === "thought" ? "text-muted-foreground italic" : "text-foreground")}>
            <AgentText text={item.text} />
          </div>
          {item.clipped ? <p className="text-muted-foreground">The rest of this message is not shown.</p> : null}
        </Line>
      );
    case "tool":
      return <Tool entry={entry} item={item} />;
    case "plan":
      return (
        <Line entry={entry} icon={ListChecksIcon}>
          <ul className="flex flex-col gap-1.5">
            {item.entries.map((step, i) => (
              <li key={i} className={cn("flex items-start gap-2", step.status === "completed" && "text-muted-foreground line-through")}>
                <PlanMark status={step.status} />
                {step.content}
              </li>
            ))}
          </ul>
        </Line>
      );
    case "report":
      return (
        <Line entry={entry} icon={FlagIcon} tone={item.report.stage === "waiting" ? "primary" : "muted"}>
          <span className="flex flex-wrap items-center gap-2">
            <StageBadge stage={item.report.stage} />
            <span className="text-muted-foreground">stage report</span>
          </span>
          {item.report.summary ? <p className="text-pretty text-muted-foreground italic">{item.report.summary}</p> : null}
          {item.report.stage === "waiting" ? (
            <div className="flex flex-col gap-1.5">
              <p className="font-medium text-foreground">{item.report.question.text}</p>
              <ul className="flex flex-wrap gap-1.5">
                {item.report.question.options.map((option) => (
                  <li key={option}>
                    <Badge variant="secondary">{option}</Badge>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </Line>
      );
    case "pr":
      return (
        <Expandable
          entry={entry}
          icon={GitPullRequestIcon}
          iconClass="text-muted-foreground"
          head={
            <span className="block pt-px">
              <span className="text-muted-foreground">PR requested: </span>
              {item.request?.title}
            </span>
          }
        >
          {item.request?.body ? <Box label="Body">{item.request.body}</Box> : <p className="text-xs text-muted-foreground">The request has no body.</p>}
        </Expandable>
      );
    case "pr_opened":
      return (
        <Line entry={entry} icon={GitPullRequestIcon} tone="success">
          <span>
            <span className="text-muted-foreground">PR opened: </span>
            <a href={item.url} target="_blank" rel="noreferrer" className="font-medium underline-offset-4 hover:underline">
              #{item.number}
            </a>
          </span>
          {item.evidence ? <Screenshots evidence={item.evidence} job={job} /> : null}
        </Line>
      );
    case "pr_failed":
      return (
        <Line entry={entry} icon={GitPullRequestIcon} tone="warning">
          <span className="[overflow-wrap:anywhere]">{prFailureLine(item.reason, item.detail)}</span>
          <span className="text-muted-foreground">{PR_FAILURE_HINTS[item.reason]}</span>
        </Line>
      );
    case "setup":
      return item.result.ok ? (
        <Line entry={entry} icon={WrenchIcon}>
          <span className="text-muted-foreground">Ran the repository&apos;s setup.</span>
        </Line>
      ) : (
        <Line entry={entry} icon={WrenchIcon} tone="destructive">
          <span className="text-destructive-foreground">
            Setup failed: {item.result.step}
            {item.result.exitCode === null ? "" : ` (exit ${item.result.exitCode})`}.
          </span>
          {item.result.excerpt ? (
            <pre aria-label="Setup log" className="max-h-64 overflow-auto rounded-lg border bg-background p-3 font-mono text-xs break-words whitespace-pre-wrap dark:bg-input/24">
              {item.result.excerpt}
            </pre>
          ) : null}
        </Line>
      );
    case "checks": {
      const failed = item.error !== null || item.checks.some((c) => !c.passed);
      return (
        <Line entry={entry} icon={ListChecksIcon} tone={item.error ? "warning" : failed ? "destructive" : "success"}>
          <span className={item.error ? "text-warning-foreground" : failed ? "text-destructive-foreground" : undefined}>{checksTitle(item)}.</span>
          {item.error ? <span className="text-muted-foreground">{item.error}</span> : <CheckList checks={item.checks} />}
        </Line>
      );
    }
    case "answer":
      return (
        <Line entry={entry} icon={MessageSquareIcon}>
          <span>
            <span className="text-muted-foreground">
              <Who actor={item.by} className="text-muted-foreground" /> answered:{" "}
            </span>
            <span className="whitespace-pre-wrap">
              <AgentText text={item.text} />
            </span>
          </span>
        </Line>
      );
    case "control":
      return <Control entry={entry} item={item} job={job} />;
    case "driver":
      return <DriverChange entry={entry} item={item} />;
    case "notice":
      return (
        <Line entry={entry} icon={item.level === "error" ? BanIcon : item.level === "warn" ? TriangleAlertIcon : InfoIcon} tone={item.level === "error" ? "destructive" : item.level === "warn" ? "warning" : "muted"}>
          <span title={item.detail} className={cn(item.level === "error" ? "text-destructive-foreground" : "text-muted-foreground")}>
            {item.actor ? (
              <>
                <Who actor={item.actor} className="text-muted-foreground" />{" "}
              </>
            ) : null}
            {item.text}
          </span>
        </Line>
      );
  }
}

/** working-out-loud's step mark, for the agent's own plan. */
function PlanMark({ status }: { status: string }) {
  return (
    <span aria-hidden className="relative mt-[3px] grid size-3.5 shrink-0 place-items-center">
      <span className={cn("absolute inset-0 rounded-full border-[1.5px]", status === "completed" ? "border-success bg-success" : status === "in_progress" ? "border-foreground/60" : "border-muted-foreground/35")} />
      {status === "completed" ? <CheckIcon className="relative size-2.5 text-white" strokeWidth={3.2} /> : status === "in_progress" ? <span className="size-1.5 rounded-full bg-foreground" /> : null}
    </span>
  );
}
