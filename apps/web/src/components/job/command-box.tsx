"use client";

import { COMMAND_LIMITS, type JobActions, jobActions } from "@factory/core";
import { CornerDownLeftIcon, ShieldAlertIcon, TerminalIcon } from "lucide-react";
import { type FormEvent, type KeyboardEvent, useLayoutEffect, useRef, useState } from "react";
import { useActorName, Who } from "@/components/activity/actor-names";
import { kindError, useFormAction } from "@/components/kit/use-form-action";
import { LocalTime } from "@/components/local-time";
import { useMe } from "@/components/me";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { type CommandFormState, runCommand } from "../../jobs/actions";
import { commandNoText } from "../../jobs/refusals";
import { actsOf, type CommandPhase, type CommandRun, type JobView } from "../../live/timeline";

const KIB = 1_024;
const sizeText = (bytes: number) => (bytes < KIB ? `${bytes} B` : `${(bytes / KIB).toFixed(bytes < 10 * KIB ? 1 : 0)} KiB`);
const WALL_S = COMMAND_LIMITS.wallMs / 1_000;
const CAP_KIB = COMMAND_LIMITS.outputBytes / KIB;

function PhaseBadge({ phase }: { phase: CommandPhase }) {
  const pill = "inline-flex shrink-0 items-center gap-1.5 rounded-full px-2 py-0.5 text-xs font-medium tabular-nums";
  switch (phase.kind) {
    case "requested":
      return (
        <span className={cn(pill, "bg-muted text-muted-foreground")}>
          <Spinner className="size-3" />
          Starting
        </span>
      );
    case "running":
      return (
        <span className={cn(pill, "bg-foreground/10 text-foreground")}>
          <Spinner className="size-3" />
          Running
        </span>
      );
    case "ended":
      switch (phase.outcome) {
        case "ok":
          return <span className={cn(pill, "bg-success/15 text-success-foreground")}>Exit 0</span>;
        case "exit_nonzero":
          return <span className={cn(pill, "bg-destructive/10 text-destructive-foreground")}>Exit {phase.exitCode ?? "?"}</span>;
        case "timeout":
          return <span className={cn(pill, "bg-warning/15 text-warning-foreground")}>Timed out</span>;
        case "lost":
          return <span className={cn(pill, "bg-warning/15 text-warning-foreground")}>Lost</span>;
        case "refused":
          return <span className={cn(pill, "bg-muted text-muted-foreground")}>Refused</span>;
      }
  }
}

function endNotes(phase: CommandPhase): string[] {
  if (phase.kind !== "ended") return [];
  const notes: string[] = [];
  if (phase.outcome === "timeout") notes.push(`Killed at ${WALL_S} s. The output up to then is kept.`);
  if (phase.outcome === "lost") notes.push("The run was lost. Its output so far is kept. Run it again if you need to.");
  if (phase.outcome === "refused") notes.push("The factory did not run it, because the attempt had no attached sandbox.");
  if (phase.truncated) notes.push(`Output cut at ${CAP_KIB} KiB.`);
  return notes;
}

function useFollow(length: number, live: boolean) {
  const ref = useRef<HTMLPreElement>(null);
  const following = useRef(true);
  useLayoutEffect(() => {
    const pre = ref.current;
    if (pre && live && following.current) pre.scrollTop = pre.scrollHeight;
  }, [length, live]);
  const onScroll = () => {
    const pre = ref.current;
    if (pre) following.current = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 24;
  };
  return { ref, onScroll };
}

function Output({ run, newest }: { run: CommandRun; newest: boolean }) {
  const size = run.output.reduce((n, chunk) => n + chunk.text.length, 0);
  const live = run.phase.kind !== "ended";
  const follow = useFollow(size, live);
  if (run.output.length === 0 && !live) return null;
  return (
    <div className="flex flex-col gap-1.5">
      <p className="flex items-center gap-1.5 text-[11px] font-medium tracking-wide text-muted-foreground uppercase">
        <ShieldAlertIcon aria-hidden className="size-3" />
        Sandbox output, untrusted
      </p>
      <pre
        ref={follow.ref}
        onScroll={follow.onScroll}
        tabIndex={0}
        aria-label={`Output of ${run.text}`}
        className={cn("overflow-auto rounded-md bg-muted/70 px-3 py-2.5 font-mono text-xs leading-relaxed break-words whitespace-pre-wrap text-foreground/90", newest ? "max-h-80" : "max-h-40")}
      >
        {run.output.length === 0 ? (
          <span className="text-muted-foreground">{run.phase.kind === "requested" ? "Waiting for the sandbox." : "No output yet."}</span>
        ) : (
          run.output.map((chunk) => (
            <span key={chunk.seq} className={chunk.stream === "err" ? "text-destructive-foreground" : undefined}>
              {chunk.text}
            </span>
          ))
        )}
      </pre>
    </div>
  );
}

function RunCard({ run, newest }: { run: CommandRun; newest: boolean }) {
  const notes = endNotes(run.phase);
  const bytes = run.phase.kind === "ended" ? run.phase.bytes : null;
  return (
    <li data-command={run.id} data-phase={run.phase.kind === "ended" ? run.phase.outcome : run.phase.kind} className="flex flex-col gap-2.5 rounded-lg border px-3 py-2.5">
      <div className="flex items-start justify-between gap-3">
        <code className="min-w-0 font-mono text-sm break-words whitespace-pre-wrap">
          <span aria-hidden className="text-muted-foreground select-none">
            ${" "}
          </span>
          {run.text}
        </code>
        <PhaseBadge phase={run.phase} />
      </div>
      <p className="-mt-1 text-xs text-muted-foreground">
        <Who actor={run.by} className="" /> · <LocalTime iso={run.at} className="tabular-nums" />
        {bytes !== null && bytes > 0 ? <span className="tabular-nums"> · {sizeText(bytes)} of output</span> : null}
      </p>
      <Output run={run} newest={newest} />
      {notes.map((note) => (
        <p key={note} className="text-xs text-pretty text-muted-foreground">
          {note}
        </p>
      ))}
    </li>
  );
}

interface CommandBoxViewProps {
  job: string;
  view: JobView;
  offer: JobActions["runCommand"];
  state: CommandFormState;
  pending: boolean;
  action: (form: FormData) => void;
  onSubmit?: (event: FormEvent<HTMLFormElement>) => void;
  requestId: string;
  text: string;
  onText: (text: string) => void;
}

const submitOnEnter = (event: KeyboardEvent<HTMLTextAreaElement>) => {
  if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
  event.preventDefault();
  event.currentTarget.form?.requestSubmit();
};

export function CommandBoxView({ job, view, offer, state, pending, action, onSubmit, requestId, text, onText }: CommandBoxViewProps) {
  const waiting = pending || (state.kind === "recorded" && !view.commands.some((c) => c.requestId === state.requestId));
  const blocked = offer !== true || waiting;
  const driver = useActorName(offer !== true ? (offer.by ?? "") : "");
  const runs = view.commands.toReversed();
  return (
    <section aria-label="Command" className="flex flex-col gap-3 rounded-lg border px-3 py-3 text-sm">
      <form action={action} onSubmit={onSubmit} className="flex flex-col gap-2">
        <input type="hidden" name="job" value={job} />
        <input type="hidden" name="requestId" value={requestId} />
        <label htmlFor="command-text" className="flex flex-wrap items-baseline justify-between gap-x-2 font-medium">
          <span className="flex items-center gap-1.5">
            <TerminalIcon aria-hidden className="size-3.5" />
            Command
          </span>
          <span className="text-xs font-normal text-muted-foreground">Runs in the attempt&rsquo;s sandbox, in its checkout, not as root, for up to {WALL_S} s.</span>
        </label>
        <div className="flex items-end gap-2">
          <Textarea
            id="command-text"
            name="text"
            rows={1}
            value={text}
            onChange={(event) => onText(event.target.value)}
            onKeyDown={submitOnEnter}
            maxLength={COMMAND_LIMITS.textMax}
            disabled={blocked}
            spellCheck={false}
            autoComplete="off"
            placeholder={blocked ? "" : "Type a command, such as git status"}
            className="min-h-9 font-mono md:text-sm"
          />
          <Button type="submit" size="sm" disabled={blocked || text.trim() === ""} className="press h-9">
            {waiting ? <Spinner /> : <CornerDownLeftIcon />}
            Run
          </Button>
        </div>
        {offer !== true ? (
          // An open command shows as Running in the list below, and the Driver strip says what it blocks.
          offer.no === "command_open" ? null : <p className="text-xs text-pretty text-muted-foreground">{commandNoText(offer, offer.by ? driver : null)}</p>
        ) : state.kind === "error" ? (
          <p className="text-xs text-destructive-foreground" aria-live="polite">
            {state.message}
          </p>
        ) : (
          <p className="text-xs text-muted-foreground">Enter runs it. Shift and Enter adds a line.</p>
        )}
      </form>
      {runs.length > 0 ? (
        <ol aria-label="Commands of this attempt" aria-live="polite" className="flex flex-col gap-2">
          {runs.map((run, i) => (
            <RunCard key={run.id} run={run} newest={i === 0} />
          ))}
        </ol>
      ) : null}
    </section>
  );
}

/** The current attempt's commands, from the feed. A press shows as waiting until its command.requested arrives. */
export function CommandBox({ job, view }: { job: string; view: JobView }) {
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());
  const [text, setText] = useState("");
  const { state, pending, form } = useFormAction(
    async (previous: CommandFormState, data: FormData) => {
      const next = await runCommand(previous, data);
      if (next.kind === "recorded") {
        setRequestId(crypto.randomUUID());
        setText("");
      }
      return next;
    },
    { kind: "idle" },
    kindError,
  );
  const offer = jobActions(actsOf(view), useMe()).runCommand;
  return <CommandBoxView job={job} view={view} offer={offer} state={state} pending={pending} action={form.action} onSubmit={form.onSubmit} requestId={requestId} text={text} onText={setText} />;
}
