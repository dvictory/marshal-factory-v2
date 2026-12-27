"use client";

import { type JobActions, jobActions, NOTE_MAX } from "@factory/core";
import { CircleXIcon, RotateCcwIcon, SquareIcon, TriangleAlertIcon } from "lucide-react";
import { type FormEvent, useState } from "react";
import { Who } from "@/components/activity/actor-names";
import { kindError, useFormAction } from "@/components/kit/use-form-action";
import { useMe } from "@/components/me";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { type RetryJobState, retryJob } from "../../jobs/actions";
import { NO_TEXT, retryRefusedText } from "../../jobs/refusals";
import { FAILURE_TEXT, outcomeText, retryWaitOf } from "../../live/format";
import { actsOf, type JobView, latestTurn, retryAnswered, retryFactsOf } from "../../live/timeline";
import { AgentText } from "./replay/agent-text";

function failureLine(view: JobView): string {
  if (!view.failedBy) return "The job failed";
  const outcome = latestTurn(view)?.outcome;
  return view.failedBy === "turn_failed" && outcome ? `${FAILURE_TEXT.turn_failed}: ${outcomeText(outcome, view.repo)}` : FAILURE_TEXT[view.failedBy];
}

function retryPlan(view: JobView, next: number): string {
  const start = `starts attempt ${next} from the repo's default branch, on a fresh one.`;
  if (view.pr) return `The factory closes PR #${view.pr.number} on GitHub as superseded, then ${start}`;
  if (retryFactsOf(view).prDispatched) return `The attempt asked for a PR, so the factory first reads the branch's PR on GitHub and closes an open one as superseded. Then it ${start}`;
  return `The factory ${start}`;
}

function RetryUnderWay({ view, retry }: { view: JobView; retry: NonNullable<JobView["retry"]> }) {
  return (
    <section aria-label="Retry job" aria-live="polite" className="flex flex-col gap-2 rounded-xl border px-3.5 py-2.5 text-[13px]">
      <p className="flex items-center gap-2 font-medium">
        <Spinner className="size-3.5" />
        {retryWaitOf(retryFactsOf(view))}
      </p>
      <p className="text-pretty text-muted-foreground">
        <Who actor={retry.by} /> pressed Retry job. {retryPlan(view, retry.from + 1)}
      </p>
      {retry.note ? <blockquote className="border-l-2 border-foreground/20 pl-3 whitespace-pre-wrap break-words">
          <AgentText text={retry.note} />
        </blockquote> : null}
    </section>
  );
}

function RetryForm({ job, view }: { job: string; view: JobView }) {
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());
  const { state, pending, form } = useFormAction(
    async (previous: RetryJobState, data: FormData) => {
      const next = await retryJob(previous, data);
      if (next.kind === "recorded") setRequestId(crypto.randomUUID());
      return next;
    },
    { kind: "idle" },
    kindError,
  );
  const offer = jobActions(actsOf(view), useMe()).retryJob;
  return <RetryFormView job={job} view={view} state={state} pending={pending} offer={offer} action={form.action} onSubmit={form.onSubmit} requestId={requestId} />;
}

interface RetryFormViewProps {
  job: string;
  view: JobView;
  state: RetryJobState;
  pending: boolean;
  offer: JobActions["retryJob"];
  action: (form: FormData) => void;
  onSubmit?: (event: FormEvent<HTMLFormElement>) => void;
  requestId: string;
}

export function RetryFormView({ job, view, state, pending, offer, action, onSubmit, requestId }: RetryFormViewProps) {
  const waiting = pending || (state.kind === "recorded" && !retryAnswered(view, state.requestId));
  const next = view.attempt + 1;
  const stopped = view.failedBy === "stop";
  return (
    <section aria-label="Retry job" className={cn("flex flex-col gap-3 rounded-xl border px-3.5 py-3 text-[13px]", stopped ? "bg-muted/40" : "border-destructive/24 bg-destructive/6")}>
      <p className={cn("flex items-center gap-2 font-medium", !stopped && "text-destructive-foreground")}>
        {stopped ? <SquareIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" /> : <CircleXIcon aria-hidden className="size-4 shrink-0" />}
        <span className="min-w-0 break-words">{failureLine(view)}</span>
      </p>
      {view.retryRefused ? (
        <p role="alert" className="flex gap-2 rounded-lg border border-warning/32 bg-warning/6 px-2.5 py-2 text-pretty">
          <TriangleAlertIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-warning-foreground" />
          <span className="min-w-0 break-words">
            <span className="font-medium">The last retry was refused.</span> {retryRefusedText(view.retryRefused)}
          </span>
        </p>
      ) : null}
      <form action={action} onSubmit={onSubmit} className="flex flex-col gap-2">
        <input type="hidden" name="job" value={job} />
        <input type="hidden" name="from" value={view.attempt} />
        <input type="hidden" name="requestId" value={requestId} />
        <label htmlFor="retry-note" className="flex flex-wrap items-baseline justify-between gap-x-2 font-medium">
          Retry job
          <span className="text-xs font-normal text-muted-foreground">
            Attempt {next} starts from the repo&apos;s default branch, on a fresh one{view.pr ? `, and PR #${view.pr.number} is closed as superseded` : ""}.
          </span>
        </label>
        <Textarea
          id="retry-note"
          name="note"
          rows={2}
          maxLength={NOTE_MAX}
          disabled={offer !== true || waiting}
          className="bg-background"
          placeholder={`What should attempt ${next} do differently? (optional)`}
        />
        <div className="flex flex-wrap items-center justify-between gap-2">
          {offer !== true ? (
            <p className="text-xs text-muted-foreground">{NO_TEXT[offer.no]}</p>
          ) : state.kind === "error" ? (
            <p className="text-xs text-destructive-foreground" aria-live="polite">
              {state.message}
            </p>
          ) : null}
          <Button type="submit" disabled={offer !== true || waiting} className="press ms-auto">
            {waiting ? <Spinner /> : <RotateCcwIcon />}
            Retry job
          </Button>
        </div>
      </form>
    </section>
  );
}

/** Retry on a failed job. Its states come from the feed: an open request shows until attempt n + 1 starts or the reactor refuses it. */
export function RetryPanel({ job, view }: { job: string; view: JobView }) {
  if (view.stage !== "failed") return null;
  return view.retry ? <RetryUnderWay view={view} retry={view.retry} /> : <RetryForm key={view.attempt} job={job} view={view} />;
}
