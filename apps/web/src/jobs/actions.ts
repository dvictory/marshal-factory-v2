"use server";

import { ActorId, ANSWER_TEXT_MAX, type Answer, AttemptNumber, COMMAND_LIMITS, ControlRequest, ItemKey, JobId, MESSAGE_TEXT_MAX, NOTE_MAX, QuestionId, type Stage, TurnId } from "@factory/core";
import { controlIntent, type IntentRefusal, loadSettings, resolveActors, submitIntent } from "@factory/db";
import { redirect } from "next/navigation";
import { z } from "zod";
import { jobPath } from "@factory/core";
import { commandMessage, dismissMessage, driverMessage, NO_TEXT, retryJobMessage } from "./refusals";
import { retryPr as retry } from "./retry-pr";
import { NewJobForm, notConnected, START_REFUSALS, startJob } from "./start-job";
import { requirePrincipal } from "../principal";
import { db, tasks } from "../services";

export type ActionState = { error: string | null };

const log = (msg: string, fields: Record<string, unknown>) => console.error(JSON.stringify({ level: "warn", component: "web", msg, ...fields }));

export async function createJob(_previous: ActionState, form: FormData): Promise<ActionState> {
  const me = await requirePrincipal();
  const draft = NewJobForm.safeParse({ submissionId: form.get("submissionId"), repo: form.get("repo") ?? undefined, task: form.get("task"), harness: form.get("harness") ?? undefined, model: form.get("model") });
  if (!draft.success) return { error: draft.error.issues[0]?.message ?? "The form is incomplete." };
  const refused = await notConnected(db().db, draft.data);
  if (refused) return { error: refused };
  const started = await startJob({ db: db().db, tasks, settings: await loadSettings(db().db), log }, me, draft.data);
  if (started.kind === "refused") return { error: START_REFUSALS[started.reason](draft.data) };
  redirect(jobPath(started.claimed.job));
}

export async function retryPr(_previous: ActionState, form: FormData): Promise<ActionState> {
  const me = await requirePrincipal();
  const turn = TurnId.safeParse(form.get("turn"));
  if (!turn.success) return { error: "No turn to retry." };
  try {
    const result = await retry({ db: db().db, tasks }, turn.data, me);
    return { error: result.kind === "refused" ? result.reason : null };
  } catch (error) {
    log("retryPr failed", { turn: turn.data, error: error instanceof Error ? error.message : String(error) });
    return { error: "Retry PR could not reach the database. Try again in a minute." };
  }
}

export type AnswerState =
  | { kind: "idle" }
  | { kind: "recorded" }
  | { kind: "already_answered"; answer: Omit<Answer, "questionId"> }
  | { kind: "closed" }
  | { kind: "error"; message: string };

const AnswerForm = z.strictObject({
  job: JobId,
  question: QuestionId,
  option: z.coerce.number().int().min(0).max(2).nullable(),
  text: z.string().max(ANSWER_TEXT_MAX, `Keep the answer under ${ANSWER_TEXT_MAX} characters.`),
  requestId: z.uuid(),
});

export async function answerQuestion(_previous: AnswerState, form: FormData): Promise<AnswerState> {
  const me = await requirePrincipal();
  const input = AnswerForm.safeParse({
    job: form.get("job"),
    question: form.get("question"),
    option: form.get("option") || null,
    text: String(form.get("text") ?? ""),
    requestId: form.get("requestId"),
  });
  if (!input.success) return { kind: "error", message: input.error.issues[0]?.message ?? "The answer is incomplete." };
  const { job, question, option, requestId } = input.data;
  const text = input.data.text.trim();
  if (option === null && !text) return { kind: "error", message: "Write an answer first." };
  try {
    const result = await submitIntent(db().db, tasks, me, job, { kind: "answer", questionId: question, option, text, requestId });
    if (result.ok) return { kind: "recorded" };
    switch (result.refusal) {
      case "already_answered": {
        const { questionId: _, ...answer } = result.answer;
        return { kind: "already_answered", answer };
      }
      case "question_closed":
        return { kind: "closed" };
      case "not_an_option":
        return { kind: "error", message: "The question did not offer that option." };
      case "role":
        return { kind: "error", message: NO_TEXT.role };
      case "job_unknown":
      case "not_allowed":
      case "no_control":
      case "not_failed":
      case "stale_attempt":
      case "too_many_attempts":
      case "retry_open":
      case "item_changed":
      case "not_driver":
      case "not_held":
      case "terminal":
      case "not_started":
      case "merging":
      case "command_open":
      case "turn_live":
      case "no_sandbox":
      case "secret_in_command":
        return { kind: "error", message: "This job has no open question." };
      case "held_by":
        return { kind: "error", message: driverMessage(result, await driverName(result)) };
      case "already_stopped":
        return { kind: "error", message: "This job is being stopped." };
    }
  } catch (error) {
    log("answerQuestion failed", { job, question, error: error instanceof Error ? error.message : String(error) });
    return { kind: "error", message: "The answer could not reach the database. Try again in a minute." };
  }
}

async function driverName(refusal: IntentRefusal): Promise<string | null> {
  if (refusal.refusal !== "held_by" || refusal.by === null) return null;
  const name = (await resolveActors(db().db, [refusal.by]))[refusal.by];
  return name && name !== refusal.by ? name : null;
}

export type DriverFormState = { kind: "idle" } | { kind: "recorded"; requestId: string } | { kind: "error"; message: string };

const TakeOverForm = z.strictObject({ job: JobId, displaces: z.union([z.literal("").transform(() => null), ActorId]), requestId: z.uuid() });

export async function takeOver(_previous: DriverFormState, form: FormData): Promise<DriverFormState> {
  const me = await requirePrincipal();
  const input = TakeOverForm.safeParse({ job: form.get("job"), displaces: form.get("displaces") ?? "", requestId: form.get("requestId") });
  if (!input.success) return { kind: "error", message: "The take over request is incomplete." };
  const { job, displaces, requestId } = input.data;
  try {
    const result = await submitIntent(db().db, tasks, me, job, { kind: "take_over", displaces, requestId });
    return result.ok ? { kind: "recorded", requestId } : { kind: "error", message: driverMessage(result, await driverName(result)) };
  } catch (error) {
    log("takeOver failed", { job, error: error instanceof Error ? error.message : String(error) });
    return { kind: "error", message: "The take over could not reach the database. Try again in a minute." };
  }
}

const HandBackForm = z.strictObject({ job: JobId, note: z.string().max(MESSAGE_TEXT_MAX, `Keep the note under ${MESSAGE_TEXT_MAX} characters.`), requestId: z.uuid() });

export async function handBack(_previous: DriverFormState, form: FormData): Promise<DriverFormState> {
  const me = await requirePrincipal();
  const input = HandBackForm.safeParse({ job: form.get("job"), note: String(form.get("note") ?? ""), requestId: form.get("requestId") });
  if (!input.success) return { kind: "error", message: input.error.issues[0]?.message ?? "The hand back request is incomplete." };
  const { job, note, requestId } = input.data;
  try {
    const result = await submitIntent(db().db, tasks, me, job, { kind: "hand_back", note: note.trim() || null, requestId });
    return result.ok ? { kind: "recorded", requestId } : { kind: "error", message: driverMessage(result, await driverName(result)) };
  } catch (error) {
    log("handBack failed", { job, error: error instanceof Error ? error.message : String(error) });
    return { kind: "error", message: "The hand back could not reach the database. Try again in a minute." };
  }
}

export type ControlFormState = { kind: "idle" } | { kind: "recorded"; requestId: string } | { kind: "error"; message: string };

const NO_CONTROL_TEXT: Partial<Record<Stage, string>> = {
  waiting: "The job is waiting on its question. Answer it instead.",
  merged: "The job is merged.",
  failed: "The job has failed.",
};

export async function controlJob(_previous: ControlFormState, form: FormData): Promise<ControlFormState> {
  const me = await requirePrincipal();
  const job = JobId.safeParse(form.get("job"));
  const request = ControlRequest.safeParse({ action: form.get("action"), requestId: form.get("requestId"), ...(form.get("action") === "message" ? { text: String(form.get("text") ?? "").replace(/\r\n?/g, "\n") } : {}) });
  if (!job.success || !request.success) return { kind: "error", message: request.error?.issues[0]?.message ?? "The control is incomplete." };
  try {
    const result = await submitIntent(db().db, tasks, me, job.data, controlIntent(request.data));
    if (result.ok) return { kind: "recorded", requestId: request.data.requestId };
    switch (result.refusal) {
      case "already_stopped":
        return { kind: "error", message: "The job is being stopped, so it takes no more messages." };
      case "no_control":
        return { kind: "error", message: NO_CONTROL_TEXT[result.stage] ?? "The job cannot take that now." };
      case "held_by":
      case "role":
        return { kind: "error", message: driverMessage(result, await driverName(result)) };
      default:
        return { kind: "error", message: "The job cannot take that now." };
    }
  } catch (error) {
    log("controlJob failed", { job: job.data, action: request.data.action, error: error instanceof Error ? error.message : String(error) });
    return { kind: "error", message: "The control could not reach the database. Try again in a minute." };
  }
}

export type MergeFormState = { kind: "idle" } | { kind: "recorded" } | { kind: "error"; message: string };

const MergeForm = z.strictObject({ job: JobId, headSha: z.string().regex(/^[0-9a-f]{40}$/), requestId: z.uuid() });

export async function approveMerge(_previous: MergeFormState, form: FormData): Promise<MergeFormState> {
  const me = await requirePrincipal();
  const input = MergeForm.safeParse({ job: form.get("job"), headSha: form.get("headSha"), requestId: form.get("requestId") });
  if (!input.success) return { kind: "error", message: "The merge request is incomplete." };
  const { job, headSha, requestId } = input.data;
  try {
    const result = await submitIntent(db().db, tasks, me, job, { kind: "approve_merge", headSha, requestId });
    if (result.ok) return { kind: "recorded" };
    if (result.refusal === "already_stopped") return { kind: "error", message: "The job is being stopped." };
    if (result.refusal === "held_by") return { kind: "error", message: driverMessage(result, await driverName(result)) };
    if (result.refusal === "not_allowed" && "merge" in result && result.merge === "head_moved") return { kind: "error", message: "The PR's head moved. Merge is offered again once the factory decides at the new head." };
    return { kind: "error", message: "Merge is not offered now: something blocks it, or a merge is already under way." };
  } catch (error) {
    log("approveMerge failed", { job, error: error instanceof Error ? error.message : String(error) });
    return { kind: "error", message: "The merge could not reach the database. Try again in a minute." };
  }
}

export type RevertFormState = { kind: "idle" } | { kind: "recorded" } | { kind: "error"; message: string };

const RevertForm = z.strictObject({ job: JobId, requestId: z.uuid() });

export async function retryRevert(_previous: RevertFormState, form: FormData): Promise<RevertFormState> {
  const me = await requirePrincipal();
  const input = RevertForm.safeParse({ job: form.get("job"), requestId: form.get("requestId") });
  if (!input.success) return { kind: "error", message: "The retry request is incomplete." };
  const { job, requestId } = input.data;
  try {
    const result = await submitIntent(db().db, tasks, me, job, { kind: "retry_revert", requestId });
    if (result.ok) return { kind: "recorded" };
    if (result.refusal === "not_allowed" && "revert" in result && result.revert === "already_retried") return { kind: "error", message: "The revert was already retried once." };
    return { kind: "error", message: "Retry revert is offered only after a revert failed." };
  } catch (error) {
    log("retryRevert failed", { job, error: error instanceof Error ? error.message : String(error) });
    return { kind: "error", message: "The retry could not reach the database. Try again in a minute." };
  }
}

export type RetryJobState = { kind: "idle" } | { kind: "recorded"; requestId: string } | { kind: "error"; message: string };

const RetryForm = z.strictObject({
  job: JobId,
  from: z.coerce.number().pipe(AttemptNumber),
  note: z.string().max(NOTE_MAX, `Keep the note under ${NOTE_MAX} characters.`),
  requestId: z.uuid(),
});

export type DismissState = { kind: "idle" } | { kind: "recorded" } | { kind: "error"; message: string };

const DismissForm = z.strictObject({ job: JobId, item: ItemKey, requestId: z.uuid() });

export async function dismissItem(_previous: DismissState, form: FormData): Promise<DismissState> {
  const me = await requirePrincipal();
  const input = DismissForm.safeParse({ job: form.get("job"), item: form.get("item"), requestId: form.get("requestId") });
  if (!input.success) return { kind: "error", message: "The dismiss request is incomplete." };
  const { job, item, requestId } = input.data;
  try {
    const result = await submitIntent(db().db, tasks, me, job, { kind: "dismiss", itemKey: item, requestId });
    return result.ok ? { kind: "recorded" } : { kind: "error", message: dismissMessage(result) };
  } catch (error) {
    log("dismissItem failed", { job, error: error instanceof Error ? error.message : String(error) });
    return { kind: "error", message: "The dismiss could not reach the database. Try again in a minute." };
  }
}

/** `from` is the failed attempt the person saw, so a stale tab gets stale_attempt instead of retrying a later attempt. */
export async function retryJob(_previous: RetryJobState, form: FormData): Promise<RetryJobState> {
  const me = await requirePrincipal();
  const input = RetryForm.safeParse({ job: form.get("job"), from: form.get("from"), note: String(form.get("note") ?? ""), requestId: form.get("requestId") });
  if (!input.success) return { kind: "error", message: input.error.issues[0]?.message ?? "The retry request is incomplete." };
  const { job, from, note, requestId } = input.data;
  try {
    const result = await submitIntent(db().db, tasks, me, job, { kind: "retry_job", from, note: note.trim() || null, requestId, reason: "owner" });
    return result.ok ? { kind: "recorded", requestId } : { kind: "error", message: retryJobMessage(result) };
  } catch (error) {
    log("retryJob failed", { job, error: error instanceof Error ? error.message : String(error) });
    return { kind: "error", message: "The retry could not reach the database. Try again in a minute." };
  }
}

export type CommandFormState = { kind: "idle" } | { kind: "recorded"; requestId: string } | { kind: "error"; message: string };

const CommandForm = z.strictObject({
  job: JobId,
  text: z.string().trim().min(1, "Write a command to run.").max(COMMAND_LIMITS.textMax, `Keep the command under ${COMMAND_LIMITS.textMax} characters.`),
  requestId: z.uuid(),
});

export async function runCommand(_previous: CommandFormState, form: FormData): Promise<CommandFormState> {
  const me = await requirePrincipal();
  const input = CommandForm.safeParse({ job: form.get("job"), text: String(form.get("text") ?? ""), requestId: form.get("requestId") });
  if (!input.success) return { kind: "error", message: input.error.issues[0]?.message ?? "The command is incomplete." };
  const { job, text, requestId } = input.data;
  try {
    const result = await submitIntent(db().db, tasks, me, job, { kind: "run_command", text, requestId });
    return result.ok ? { kind: "recorded", requestId } : { kind: "error", message: commandMessage(result, await driverName(result)) };
  } catch (error) {
    log("runCommand failed", { job, error: error instanceof Error ? error.message : String(error) });
    return { kind: "error", message: "The command could not reach the database. Try again in a minute." };
  }
}
