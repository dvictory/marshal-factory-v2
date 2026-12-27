"use client";

import { ANSWER_TEXT_MAX, type BoardCard, type CardQuestion, dismissibleItemOf, FAILURE_CAUSES, type FailureCause, type InboxItem, type JobActions, jobActions, jobPath, MESSAGE_TEXT_MAX, NOTE_MAX } from "@factory/core";
import { PR_FAILURE_HINTS, StoredPrFailure } from "@factory/events";
import { ChevronRightIcon, GitMergeIcon, GitPullRequestIcon, RotateCcwIcon, SendIcon, Undo2Icon } from "lucide-react";
import { motion, useIsPresent } from "motion/react";
import Link from "next/link";
import { type ReactNode, type Ref, useId, useState } from "react";
import { AnswerStatus, StopButton } from "@/app/(dashboard)/jobs/[id]/controls";
import { Who } from "@/components/activity/actor-names";
import { HandBackButton } from "@/components/job/driver-bar";
import { kindError, useFormAction } from "@/components/kit/use-form-action";
import { LocalTime } from "@/components/local-time";
import { useMe } from "@/components/me";
import { Button } from "@/components/ui/button";
import { Kbd } from "@/components/ui/kbd";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { type AnswerState, answerQuestion, type ControlFormState, controlJob, type DismissState, dismissItem, type MergeFormState, approveMerge, type RetryJobState, type RevertFormState, retryJob, retryRevert } from "../../jobs/actions";
import { NO_TEXT } from "../../jobs/refusals";
import { FAILURE_TEXT, formatAge, outcomeText, retryWaitOf } from "../../live/format";
import { keyLabel, KEYS } from "../palette/shortcuts";
import { KIND, reasonOf, shortcutsOf, TONE_TINT, toneOf } from "./inbox-meta";

const press = "transition-[scale,box-shadow,background-color] duration-150 ease-out active:scale-[0.97]";
const easeOut = [0.23, 1, 0.32, 1] as const;
/** devl's edit textarea. */
const field = "block min-h-16 w-full resize-none rounded-lg border border-input bg-card p-2.5 text-sm leading-relaxed outline-none ring-ring/24 placeholder:text-muted-foreground/72 focus-visible:border-ring focus-visible:ring-[3px] disabled:opacity-64";

/** Half-written text, kept per item and field while the person moves through the queue. */
export interface Drafts {
  get: (key: string) => string | undefined;
  set: (key: string, text: string) => void;
}

const isFailureCause = (cause: string | null): cause is FailureCause => (FAILURE_CAUSES as readonly string[]).includes(cause ?? "");

/** Says what the chip says: a stopped job reads "Stopped" even though stopping interrupted or cancelled its turn. */
function failedDetail(card: BoardCard): string {
  if (card.stageCause === "stop") return `${FAILURE_TEXT.stop}.`;
  if (card.attention?.kind === "failed") {
    const { setup } = card.attention;
    if (setup) return `The repository's setup failed: ${setup.step}${setup.exitCode === null ? "" : ` (exit ${setup.exitCode})`}. The job page has the details.`;
    const text = outcomeText(card.attention.outcome, card.repo);
    return `${text.charAt(0).toUpperCase()}${text.slice(1)}.`;
  }
  if (card.attention?.kind === "closed") return "The PR was closed on GitHub.";
  return isFailureCause(card.stageCause) ? `${FAILURE_TEXT[card.stageCause]}.` : "The job failed.";
}

/** The full sentence on why the item waits, for go-no-go's preview block. A question's own text takes the block instead. */
function Explanation({ item }: { item: InboxItem }) {
  const me = useMe();
  const { card } = item;
  const attention = card.attention;
  let text: ReactNode = null;
  if (item.kind === "held_idle" && attention?.kind === "taken_over") {
    text = (
      <>
        Taken over by {attention.by === me.actor ? "you" : <Who actor={attention.by} />}, idle since <LocalTime iso={attention.activeAt.toISOString()} className="tabular-nums" />. The factory starts nothing on its own until the job is handed back.
      </>
    );
  } else if (attention?.kind === "stuck") text = attention.text;
  else if (item.kind === "failed") text = failedDetail(card);
  else if (attention?.kind === "pr_failed") {
    const reason = StoredPrFailure.safeParse(attention.reason);
    text = reason.success ? PR_FAILURE_HINTS[reason.data] : "The PR could not be opened.";
  } else if (attention?.kind === "handover") text = attention.reason;
  else if (attention?.kind === "would_merge") text = "Nothing blocks this merge. Autonomy is trial, so the factory waits for you.";
  else if (attention?.kind === "revert_failed") text = `Main is red, and the revert failed: ${attention.reason}`;
  else if (attention?.kind === "interrupted") text = "The turn was interrupted and nobody moved the job on. Send a message to continue.";
  if (text === null) return null;
  return <p className="rounded-md bg-muted px-3 py-2.5 text-pretty break-words text-xs leading-relaxed">{text}</p>;
}

function ActionButton({ label, k, icon, variant = "outline", pending = false, disabled = false, form, type = "submit", onClick, className }: { label: string; k?: string; icon?: ReactNode; variant?: "default" | "outline" | "destructive" | "destructive-outline" | "ghost"; pending?: boolean; disabled?: boolean; form?: string; type?: "submit" | "button"; onClick?: () => void; className?: string }) {
  return (
    <Button aria-keyshortcuts={k} className={cn(press, "max-sm:flex-1", className)} disabled={disabled || pending} form={form} onClick={onClick} type={type} variant={variant}>
      {pending ? <Spinner /> : icon}
      {label}
      {k ? <Kbd aria-hidden className={cn("max-sm:hidden", (variant === "default" || variant === "destructive") && "bg-current/20 text-current")}>{k}</Kbd> : null}
    </Button>
  );
}

function FormError({ state }: { state: { kind: string; message?: string } }) {
  if (state.kind !== "error") return null;
  return (
    <p className="mt-2 text-xs text-destructive-foreground" aria-live="polite">
      {state.message}
    </p>
  );
}

interface Parts {
  body: ReactNode;
  actions: ReactNode;
}

function useDismiss(item: InboxItem, offer: JobActions["dismiss"], k?: string): Parts {
  const id = useId();
  const [requestId] = useState(() => crypto.randomUUID());
  const { state, pending, ready, form } = useFormAction<DismissState>(dismissItem, { kind: "idle" }, kindError);
  if (typeof offer !== "string") return { body: null, actions: null };
  return {
    body: (
      <form id={id} {...form} hidden={state.kind !== "error"}>
        <input type="hidden" name="job" value={item.card.id} />
        <input type="hidden" name="item" value={offer} />
        <input type="hidden" name="requestId" value={requestId} />
        <FormError state={state} />
      </form>
    ),
    actions: <ActionButton form={id} k={k} label="Dismiss" pending={pending || state.kind === "recorded"} disabled={!ready} variant={k ? "outline" : "ghost"} />,
  };
}

function useAnswer(card: BoardCard, question: CardQuestion, drafts: Drafts): Parts {
  const id = useId();
  const draftKey = `${question.id}:answer`;
  const [requestId] = useState(() => crypto.randomUUID());
  const { state, pending, ready, form: answerForm } = useFormAction<AnswerState>(answerQuestion, { kind: "idle" }, kindError);
  const locked = pending || state.kind === "recorded" || state.kind === "already_answered" || state.kind === "closed";
  const withOptions = question.options.length > 0;
  // Send answer submits the text alone; an option submits through its own button, so an empty box has nothing to send.
  const [text, setText] = useState(() => drafts.get(draftKey) ?? "");
  return {
    body: (
      <section aria-label="Question" className="flex flex-col gap-2.5">
        <p className="rounded-md bg-muted px-3 py-2.5 text-pretty break-words whitespace-pre-wrap text-[13px] leading-relaxed">{question.text}</p>
        <form id={id} {...answerForm} className="flex flex-col gap-2">
          <input type="hidden" name="job" value={card.id} />
          <input type="hidden" name="question" value={question.id} />
          <input type="hidden" name="requestId" value={requestId} />
          {withOptions ? (
            <div className="flex flex-col gap-1.5">
              {question.options.map((option, i) => (
                <Button key={i} type="submit" name="option" value={i} variant="outline" disabled={locked} className={cn(press, "h-auto min-h-8 justify-start py-1.5 text-left whitespace-normal")}>
                  {option}
                </Button>
              ))}
            </div>
          ) : null}
          <textarea
            name="text"
            rows={2}
            className={field}
            maxLength={ANSWER_TEXT_MAX}
            disabled={locked}
            value={text}
            onChange={(e) => {
              setText(e.target.value);
              drafts.set(draftKey, e.target.value);
            }}
            aria-label={withOptions ? "A note with the option, or an answer of your own" : "Your answer"}
            placeholder={withOptions ? "Add a note, or answer in your own words" : "Tell the agent how to proceed"}
          />
          <div className="text-xs empty:hidden">
            <AnswerStatus question={question} state={state} recorded={undefined} />
          </div>
        </form>
      </section>
    ),
    actions: <ActionButton form={id} icon={<SendIcon />} label="Send answer" pending={pending || state.kind === "recorded"} disabled={locked || !ready || text.trim() === ""} variant="default" />,
  };
}

function useMessage(card: BoardCard, offer: JobActions["steer"], drafts: Drafts, draftKey: string, copy: { label: string; placeholder: string; button: string; primary: boolean }): Parts {
  const id = useId();
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());
  const [text, setText] = useState(() => drafts.get(draftKey) ?? "");
  const { state, pending, ready, form: messageForm } = useFormAction(
    async (previous: ControlFormState, form: FormData) => {
      const next = await controlJob(previous, form);
      if (next.kind === "recorded") {
        setText("");
        drafts.set(draftKey, "");
        setRequestId(crypto.randomUUID());
      }
      return next;
    },
    { kind: "idle" },
    kindError,
  );
  const allowed = offer === true;
  return {
    body: (
      <form id={id} {...messageForm} aria-label={copy.label} className="flex flex-col gap-1.5">
        <input type="hidden" name="job" value={card.id} />
        <input type="hidden" name="action" value="message" />
        <input type="hidden" name="requestId" value={requestId} />
        <textarea
          name="text"
          rows={2}
          aria-label={copy.label}
          className={field}
          maxLength={MESSAGE_TEXT_MAX}
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            drafts.set(draftKey, e.target.value);
          }}
          disabled={!allowed || pending}
          placeholder={copy.placeholder}
        />
        {offer !== true ? (
          <p className="text-xs text-muted-foreground">{NO_TEXT[offer.no]}</p>
        ) : state.kind === "recorded" ? (
          <p className="text-xs text-muted-foreground" aria-live="polite">
            Sent. The agent picks it up in its next turn.
          </p>
        ) : (
          <FormError state={state} />
        )}
      </form>
    ),
    actions: <ActionButton form={id} icon={<SendIcon />} label={copy.button} pending={pending} disabled={!allowed || text.trim() === "" || !ready} variant={copy.primary ? "default" : "outline"} />,
  };
}

function useRetry(card: BoardCard, offer: JobActions["retryJob"], drafts: Drafts, draftKey: string, k?: string): Parts {
  const id = useId();
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());
  const { state, pending, ready, form: retryForm } = useFormAction(
    async (previous: RetryJobState, form: FormData) => {
      const next = await retryJob(previous, form);
      if (next.kind === "recorded") setRequestId(crypto.randomUUID());
      return next;
    },
    { kind: "idle" },
    kindError,
  );
  if (card.acts.retryOpen) {
    return {
      body: (
        <p className="flex items-center gap-2 text-muted-foreground text-xs" aria-live="polite">
          <Spinner className="size-3.5" />
          {retryWaitOf({ stage: card.stage, attempt: card.attempt, retrying: card.acts.retryOpen, prDispatched: card.prDispatched || card.pr !== null })}
        </p>
      ),
      actions: null,
    };
  }
  const waiting = pending || state.kind === "recorded";
  const next = card.attempt + 1;
  return {
    body: (
      <form id={id} {...retryForm} aria-label="Retry job" className="flex flex-col gap-1.5">
        <input type="hidden" name="job" value={card.id} />
        <input type="hidden" name="from" value={card.attempt} />
        <input type="hidden" name="requestId" value={requestId} />
        <textarea
          name="note"
          rows={2}
          aria-label={`Note for attempt ${next}`}
          className={field}
          maxLength={NOTE_MAX}
          disabled={offer !== true || waiting}
          defaultValue={drafts.get(draftKey)}
          onChange={(e) => drafts.set(draftKey, e.target.value)}
          placeholder={`What should attempt ${next} do differently? (optional)`}
        />
        <p className="text-xs text-muted-foreground">
          {offer !== true ? NO_TEXT[offer.no] : `Attempt ${next} starts from the repo's default branch, on a fresh one${card.pr ? `, and PR #${card.pr.number} is closed as superseded` : ""}.`}
        </p>
        <FormError state={state} />
      </form>
    ),
    actions: <ActionButton form={id} icon={<RotateCcwIcon />} k={k} label="Retry job" pending={waiting} disabled={offer !== true || !ready} variant="default" />,
  };
}

function useMerge(card: BoardCard, offer: JobActions["merge"], k?: string): Parts {
  const id = useId();
  const [requestId] = useState(() => crypto.randomUUID());
  const { state, pending, ready, form } = useFormAction<MergeFormState>(approveMerge, { kind: "idle" }, kindError);
  if ("no" in offer) return { body: offer.no === "not_offered" ? null : <p className="text-xs text-muted-foreground">Merge: {NO_TEXT[offer.no]}</p>, actions: null };
  return {
    body: (
      <form id={id} {...form} key={offer.headSha}>
        <input type="hidden" name="job" value={card.id} />
        <input type="hidden" name="headSha" value={offer.headSha} />
        <input type="hidden" name="requestId" value={requestId} />
        <FormError state={state} />
      </form>
    ),
    actions: <ActionButton form={id} icon={<GitMergeIcon />} k={k} label="Merge" pending={pending || state.kind === "recorded"} disabled={!ready} variant="default" />,
  };
}

function useRetryRevert(card: BoardCard, offer: JobActions["retryRevert"], k?: string): Parts {
  const id = useId();
  const [requestId] = useState(() => crypto.randomUUID());
  const { state, pending, ready, form } = useFormAction<RevertFormState>(retryRevert, { kind: "idle" }, kindError);
  if (offer !== true) return { body: null, actions: null };
  return {
    body: (
      <form id={id} {...form}>
        <input type="hidden" name="job" value={card.id} />
        <input type="hidden" name="requestId" value={requestId} />
        <FormError state={state} />
      </form>
    ),
    actions: <ActionButton form={id} icon={<Undo2Icon />} k={k} label="Retry revert" pending={pending || state.kind === "recorded"} disabled={!ready} variant="destructive" />,
  };
}

export function useCan(item: InboxItem, at: Date) {
  return jobActions({ ...item.card.acts, dismissible: dismissibleItemOf(item.card, at) }, useMe());
}

const keyOf = (label: string | undefined, key: "Y" | "N") => (label ? key : undefined);

interface KindProps {
  item: InboxItem;
  now: number | null;
  at: Date;
  drafts: Drafts;
  onLater?: () => void;
  reduce?: boolean;
  dir?: 1 | -1;
}

function QuestionRequest(props: KindProps & { question: CardQuestion }) {
  const answer = useAnswer(props.item.card, props.question, props.drafts);
  return <Frame {...props} body={answer.body} actions={answer.actions} />;
}

function NoPrRequest(props: KindProps) {
  const { card } = props.item;
  return (
    <Frame
      {...props}
      actions={
        <Button className={cn(press, "max-sm:flex-1")} render={<Link href={jobPath(card.id)} />}>
          Retry the PR on the job page
          <ChevronRightIcon />
        </Button>
      }
    />
  );
}

function ReviewRequest(props: KindProps) {
  const { item, drafts } = props;
  const can = useCan(item, props.at);
  const keys = shortcutsOf(item, can);
  const dismiss = useDismiss(item, can.dismiss, keyOf(keys.N, "N"));
  const changes = useMessage(item.card, can.steer, drafts, `${item.key}:changes`, { label: "Request changes", placeholder: "Tell the agent what to change in the PR", button: "Request changes", primary: false });
  const merge = useMerge(item.card, can.merge, keyOf(keys.Y, "Y"));
  return (
    <Frame
      {...props}
      body={
        <>
          {changes.body}
          {merge.body}
          {dismiss.body}
        </>
      }
      actions={
        <>
          {dismiss.actions}
          {changes.actions}
          {merge.actions}
        </>
      }
    />
  );
}

function FailedRequest(props: KindProps) {
  const { item, drafts } = props;
  const can = useCan(item, props.at);
  const keys = shortcutsOf(item, can);
  const dismiss = useDismiss(item, can.dismiss, keyOf(keys.N, "N"));
  const retry = useRetry(item.card, can.retryJob, drafts, `${item.key}:note`, keyOf(keys.Y, "Y"));
  return (
    <Frame
      {...props}
      body={
        <>
          {retry.body}
          {dismiss.body}
        </>
      }
      actions={
        <>
          {dismiss.actions}
          {retry.actions}
        </>
      }
    />
  );
}

function RevertRequest(props: KindProps) {
  const { item } = props;
  const can = useCan(item, props.at);
  const keys = shortcutsOf(item, can);
  const dismiss = useDismiss(item, can.dismiss, keyOf(keys.N, "N"));
  const revert = useRetryRevert(item.card, can.retryRevert, keyOf(keys.Y, "Y"));
  return (
    <Frame
      {...props}
      body={
        <>
          {revert.body}
          {dismiss.body}
        </>
      }
      actions={
        <>
          {dismiss.actions}
          {revert.actions}
        </>
      }
    />
  );
}

function IdleRequest(props: KindProps) {
  const { item, drafts } = props;
  const can = useCan(item, props.at);
  const dismiss = useDismiss(item, can.dismiss, keyOf(shortcutsOf(item, can).N, "N"));
  const message = useMessage(item.card, can.steer, drafts, `${item.key}:message`, { label: "Send a message", placeholder: "Tell the agent how to continue", button: "Send", primary: true });
  return (
    <Frame
      {...props}
      body={
        <>
          {message.body}
          {dismiss.body}
        </>
      }
      actions={
        <>
          {dismiss.actions}
          {can.stop === true ? <StopButton job={item.card.id} pr={item.card.pr !== null} size="default" /> : null}
          {message.actions}
        </>
      }
    />
  );
}

function HeldRequest(props: KindProps) {
  const { item } = props;
  const { card } = item;
  const can = useCan(item, props.at);
  const dismiss = useDismiss(item, can.dismiss, keyOf(shortcutsOf(item, can).N, "N"));
  const handBack = card.driver && (can.handBack === true || can.handBack === "force");
  return (
    <Frame
      {...props}
      body={dismiss.body}
      actions={
        <>
          {dismiss.actions}
          {handBack && card.driver ? <HandBackButton job={card.id} acts={card.acts} holder={card.driver.by} forced={can.handBack === "force"} /> : null}
        </>
      }
    />
  );
}

function StuckRequest(props: KindProps) {
  const { item } = props;
  const can = useCan(item, props.at);
  const dismiss = useDismiss(item, can.dismiss, keyOf(shortcutsOf(item, can).N, "N"));
  return <Frame {...props} body={dismiss.body} actions={dismiss.actions} />;
}

const cardMotion = {
  enter: (dir: number) => ({ opacity: 0, y: 12 * dir, scale: 0.98 }),
  center: { opacity: 1, y: 0, scale: 1, transition: { duration: 0.28, ease: easeOut } },
  exit: (dir: number) => ({ opacity: 0, y: -16 * dir, transition: { duration: 0.2, ease: easeOut, opacity: { duration: 0.12, ease: "easeOut" } } }),
};
const calmMotion = {
  enter: { opacity: 0 },
  center: { opacity: 1, transition: { duration: 0.12 } },
  exit: { opacity: 0, transition: { duration: 0.12 } },
};
/** The footer swaps in place: the leaving card's buttons go at once, so they never sit over the next card's. */
const footerMotion = {
  enter: { opacity: 0 },
  center: { opacity: 1, transition: { duration: 0.12 } },
  exit: { opacity: 0, transition: { duration: 0 } },
};

/**
 * devl's go-no-go inside the triage desk's card: an avatar, the title with a reason badge, the age where the countdown sat,
 * the preview block, a meta line, then the decision. The desk's footer carries Later and the item's buttons.
 */
function Frame({ item, now, at, onLater, body, actions, reduce, dir = 1 }: KindProps & { body?: ReactNode; actions: ReactNode }) {
  const { card } = item;
  const { icon: Icon } = KIND[item.kind];
  const tone = toneOf(item);
  const age = formatAge((now ?? at.getTime()) - item.since.getTime());
  const question = card.attention?.kind === "question";
  return (
    <>
      <div className="p-2 pt-3">
        <motion.article aria-label={card.title} custom={dir} variants={reduce ? calmMotion : cardMotion} className="relative overflow-hidden rounded-lg border bg-background p-4">
          <div className="flex items-start gap-3">
            <span aria-hidden className={cn("flex size-8 shrink-0 items-center justify-center rounded-full", TONE_TINT[tone])}>
              <Icon className="size-4" />
            </span>
            <div className="min-w-0 flex-1">
              <p className="truncate text-muted-foreground text-xs">
                <span className="text-foreground">{reasonOf(item)}</span> · <span className="font-mono">{card.repo}</span>
              </p>
              <h3 className="mt-0.5 font-medium text-sm text-pretty break-words">
                <Link href={jobPath(card.id)} className="underline-offset-4 hover:underline">
                  {card.title}
                </Link>
              </h3>
            </div>
            <span className="shrink-0 font-mono text-muted-foreground text-xs tabular-nums" title={`Needs you for ${age}`}>
              {age}
            </span>
          </div>
          <div className="mt-3 flex flex-col gap-2.5">
            {question ? null : <Explanation item={item} />}
            {body}
          </div>
          <p className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-dashed pt-2.5 text-muted-foreground text-xs">
            <span className="font-mono">{card.key}</span>
            {card.attempt > 1 ? <span className="tabular-nums">Attempt {card.attempt}</span> : null}
            {card.pr ? (
              <a href={card.pr.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-0.5 underline-offset-2 hover:text-foreground hover:underline">
                <GitPullRequestIcon className="size-3" aria-hidden />#{card.pr.number}
              </a>
            ) : null}
            <Link href={jobPath(card.id)} className="ms-auto -my-1 inline-flex min-h-6 items-center gap-0.5 font-medium text-foreground underline-offset-2 hover:underline">
              Open job
              <ChevronRightIcon aria-hidden className="size-3" />
            </Link>
          </p>
        </motion.article>
      </div>
      <motion.div variants={footerMotion} className="flex flex-wrap group-inert/request:invisible items-start justify-end gap-1.5 border-t px-3 py-2.5">
        {onLater ? <ActionButton className="mr-auto max-sm:flex-none" k={keyLabel(KEYS.inbox.move.keys[0] ?? "j", "other")} label="Later" onClick={onLater} type="button" variant="ghost" /> : null}
        {actions}
      </motion.div>
    </>
  );
}

export interface InboxRequestProps {
  item: InboxItem;
  now: number | null;
  at: Date;
  drafts?: Drafts;
  onLater?: () => void;
  reduce?: boolean;
  /** Which way the person moved: the card enters from that side. */
  dir?: 1 | -1;
  ref?: Ref<HTMLDivElement>;
}

const noDrafts: Drafts = { get: () => undefined, set: () => {} };

/** The queue's current item. Its root is the AnimatePresence child, so the card can leave while the next one enters. */
export function InboxRequest({ ref, reduce = false, drafts = noDrafts, ...rest }: InboxRequestProps) {
  const props = { ...rest, drafts, reduce };
  const { item } = rest;
  const attention = item.card.attention;
  // A leaving card is only a picture: it takes no clicks and names nothing, so the next card's controls are the only ones.
  const present = useIsPresent();
  return (
    <motion.div ref={ref} initial="enter" animate="center" exit="exit" aria-hidden={present ? undefined : true} inert={!present} className="group/request" data-request={item.key}>
      {item.kind === "question" ? (
        attention?.kind === "question" ? (
          <QuestionRequest {...props} question={attention} />
        ) : (
          <NoPrRequest {...props} />
        )
      ) : item.kind === "review" ? (
        <ReviewRequest {...props} />
      ) : item.kind === "failed" ? (
        <FailedRequest {...props} />
      ) : item.kind === "revert_failed" ? (
        <RevertRequest {...props} />
      ) : item.kind === "idle" ? (
        <IdleRequest {...props} />
      ) : item.kind === "stuck" ? (
        <StuckRequest {...props} />
      ) : (
        <HeldRequest {...props} />
      )}
    </motion.div>
  );
}
