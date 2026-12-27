import {
  type Effect,
  effectBackoff,
  type EffectOf,
  type EffectOp,
  type EffectResult,
  type EffectResultOf,
  jobPath,
  type JobProgress,
  markOf,
  type JobStep,
  type PullHead,
  type SourceRef,
  sourceRefOf,
  MERGE_REVERT_FILE_PAGES,
  MERGE_REVERT_POLL,
  mergedByFactory,
  mergeGate,
  STOPPED_MERGE,
  type RunMemory,
  commentOf,
} from "@factory/core";
import { failEffect, finishEffect, recordGaveUp, startEffect } from "@factory/db";
import { clip } from "@factory/events";
import { GitHubError, GrantMissing, GraphQLRefused, jobCommentMarker, type PrReader, prTitle, revertMarker, supersededMarker } from "@factory/github";
import { LinearError, type SourceLink } from "@factory/sources/link";
import { linkOf } from "../sources/links";
import { isCrash } from "./crash";
import type { JobDeps } from "./deps";
import { readFailureOf } from "./read-failure";

export interface EffectContext {
  deps: JobDeps;
  p: JobProgress;
  reader: PrReader;
  gate: Extract<JobStep, { kind: "perform_effect" }>["gate"];
  observed: PullHead | null;
}

type Perform<Op extends EffectOp> = (ctx: EffectContext, effect: EffectOf<Op>) => Promise<EffectResultOf<Op>>;

const short = (sha: string) => sha.slice(0, 7);


async function mergePr(ctx: EffectContext, e: EffectOf<"merge_pr">): Promise<EffectResultOf<"merge_pr">> {
  const { reader, p, deps } = ctx;
  const repo = p.job.repo;
  if (!ctx.gate) throw new Error(`merge effect ${e.id} has no decision input`);
  // The run observed the PR moments ago, so a replay after a crash finds our own merge there and sends no second PUT.
  const pull = ctx.gate.observed;
  if (pull.state === "merged") return mergedByFactory(pull, e) ? { kind: "merged", mergeSha: pull.mergedSha ?? "", method: e.method } : { kind: "head_moved" };
  if (pull.state !== "open" || pull.headSha !== e.headSha) return { kind: "head_moved" };
  if (p.intents.stop) return { kind: "refused", reasons: [STOPPED_MERGE] };
  const gate = mergeGate(ctx.gate, e.via);
  if (gate.length > 0) return { kind: "refused", reasons: gate };
  const checks = ctx.gate.pr.checks.kind === "read" && ctx.gate.pr.checks.value.kind === "success" ? ctx.gate.pr.checks.value.names : [];
  const message =
    checks.length > 0
      ? `Merged by Marshal Factory after ${checks.join(", ")} passed at ${short(e.headSha)}.`
      : `Merged by Marshal Factory at ${short(e.headSha)} on the owner's approval; no CI ran on this repo.`;
  const mainBefore = e.method === "rebase" ? await reader.branchHead(repo, ctx.gate.pr.baseRef) : null;
  await deps.crash("before-github-merge");
  const answer = await reader.merge(repo, e.number, { sha: e.headSha, method: e.method, message });
  await deps.crash("after-github-merge");
  switch (answer.kind) {
    case "merged":
      return { kind: "merged", mergeSha: answer.sha, method: e.method, ...(mainBefore ? { mainBefore } : {}) };
    case "head_moved":
      return { kind: "head_moved" };
    case "refused": {
      const again = await reader.pull(repo, e.number);
      if (again.state === "merged" && mergedByFactory(again, e)) return { kind: "merged", mergeSha: again.mergedSha ?? "", method: e.method };
      return { kind: "blocked", message: answer.message };
    }
  }
}

async function revertPr(ctx: EffectContext, e: EffectOf<"revert_pr">): Promise<EffectResultOf<"revert_pr">> {
  const { reader, p, deps } = ctx;
  const repo = p.job.repo;
  const bot = p.pr?.observed?.author;
  if (!bot?.endsWith("[bot]")) return { kind: "refused", reasons: ["The factory has not observed its own PR's author, so it cannot tell its revert PR from another."] };
  const marker = revertMarker(e.mergeId, e.retry);
  const found = await reader.findRevert(repo, e.number, marker, { author: bot });
  if (found) {
    // A replay knows only the PR's current head, so it adopts it only while that head is still GitHub's own revert commit.
    const head = await reader.commit(repo, found.headSha);
    if (!head.byGitHub || head.author !== bot) return { kind: "refused", reasons: [`The revert PR #${found.number} has a commit the factory did not make, so it is not merged.`] };
    return { kind: "revert_opened", number: found.number, headSha: found.headSha, found: true };
  }
  const target = await reader.revertTarget(repo, e.number);
  if (!target.merged) return { kind: "refused", reasons: [`#${e.number} is not merged, so there is nothing to revert.`] };
  const body = [`${p.attempt.baseBranch} went red at ${short(e.redSha)} after #${e.number} merged: ${e.failed.join(", ")}.`, `Marshal Factory reverts it and merges this PR without waiting for its CI, to restore the code ${p.attempt.baseBranch} had before.`, "", marker].join("\n");
  const created = await reader.revert(repo, target, { title: prTitle(`Revert "${target.title}" (#${e.number})`), body });
  await deps.crash("after-revert-created");
  return { kind: "revert_opened", number: created.number, headSha: created.headSha, found: false };
}

const sleepTimeout = () => Object.assign(new Error("GitHub had not computed the revert PR's mergeability"), { name: "TimeoutError" });

async function mergeRevert(ctx: EffectContext, e: EffectOf<"merge_revert">): Promise<EffectResultOf<"merge_revert">> {
  const { reader, p, deps } = ctx;
  const repo = p.job.repo;
  let pull = await reader.pull(repo, e.revertNumber);
  if (pull.state === "merged" && pull.mergedSha) return { kind: "merged", mergeSha: pull.mergedSha, method: e.method };
  for (let read = 1; pull.state === "open" && pull.mergeable === "unknown" && read < MERGE_REVERT_POLL.reads; read++) {
    await deps.sleep(MERGE_REVERT_POLL.everyMs);
    pull = await reader.pull(repo, e.revertNumber);
  }
  if (pull.state !== "open") return { kind: "refused", reasons: [`The revert PR #${e.revertNumber} was closed.`] };
  if (pull.headSha !== e.revertHead) return { kind: "refused", reasons: [`The revert PR #${e.revertNumber}'s head moved from ${short(e.revertHead)}, so the factory does not merge it.`] };
  if (pull.mergeable === "unknown") throw sleepTimeout();
  if (pull.mergeable === "conflicting") return { kind: "refused", reasons: [`The revert PR #${e.revertNumber} conflicts with ${p.attempt.baseBranch}.`] };
  const [original, revert] = await Promise.all([reader.allFiles(repo, e.number, MERGE_REVERT_FILE_PAGES), reader.allFiles(repo, e.revertNumber, MERGE_REVERT_FILE_PAGES)]);
  if (!original.complete || !revert.complete) return { kind: "refused", reasons: [`#${e.number} or its revert #${e.revertNumber} changes more files than the factory can check in one run, so a human merges the revert.`] };
  const extra = revert.paths.filter((path) => !original.paths.includes(path));
  if (extra.length > 0) return { kind: "refused", reasons: [`The revert PR #${e.revertNumber} touches files #${e.number} did not: ${extra.slice(0, 5).join(", ")}${extra.length > 5 ? ` and ${extra.length - 5} more` : ""}.`] };
  const message = `Reverted by Marshal Factory: ${p.attempt.baseBranch} went red at ${short(e.redSha)} (${e.failed.join(", ")}).`;
  const answer = await reader.merge(repo, e.revertNumber, { sha: e.revertHead, method: e.method, message });
  switch (answer.kind) {
    case "merged":
      return { kind: "merged", mergeSha: answer.sha, method: e.method };
    case "head_moved":
      return { kind: "refused", reasons: [`The revert PR #${e.revertNumber}'s head moved before the merge.`] };
    case "refused": {
      const again = await reader.pull(repo, e.revertNumber);
      if (again.state === "merged" && again.mergedSha && again.mergedBy === again.author) return { kind: "merged", mergeSha: again.mergedSha, method: e.method };
      return { kind: "blocked", message: answer.message };
    }
  }
}

export function commentBody(p: JobProgress, e: EffectOf<"pr_comment">): string {
  const lines = [jobCommentMarker(p.job.id), "**Marshal Factory**", ""];
  const d = p.decision;
  const ended = p.merge?.ended.at(-1);
  if (e.event === "reverted" && ended) lines.push(ended.detail);
  else if (e.event === "revert_failed" && ended)
    lines.push(`${p.attempt.baseBranch} went red after this merge, and the revert failed: ${ended.detail}`, "", ended.retry ? `The owner's Retry revert failed too, so a human must restore ${p.attempt.baseBranch}.` : "The owner can press Retry revert on the job page.");
  else if (e.event === "merged") lines.push(`Merged at ${short(e.cause)}.`);
  else if (e.event === "stopped") lines.push("The job was stopped. The factory does not act on this pull request any more.");
  else if (d?.outcome === "would_merge") lines.push(`Would merge ${short(d.headSha)}: nothing blocks it, but autonomy is trial, so the owner presses Merge.`);
  else if (d) {
    lines.push(`Handed over to the owner at ${short(d.headSha)}.`);
    const list = (title: string, items: string[]) => (items.length > 0 ? [``, title, ...items.map((i) => `- ${i.startsWith("The agent isn't confident") ? "The agent isn't confident; its reason is on the job page." : i}`)] : []);
    lines.push(...list("What blocks any merge:", d.blockers), ...list("Why the factory does not merge on its own:", d.reasons));
  }
  return lines.join("\n");
}

async function prComment(ctx: EffectContext, e: EffectOf<"pr_comment">): Promise<EffectResultOf<"pr_comment">> {
  const { p, reader } = ctx;
  if (!p.pr || p.pr.number !== e.number) return { kind: "refused", reasons: [`#${e.number} is not this job's pull request${p.pr ? ` (#${p.pr.number})` : ""}.`] };
  const bot = p.pr.observed?.author;
  if (!bot?.endsWith("[bot]")) return { kind: "refused", reasons: ["The factory has not observed its own PR's author yet."] };
  const { commentId, action } = await reader.upsertComment(p.job.repo, e.number, jobCommentMarker(p.job.id), commentBody(p, e), bot);
  return { kind: "commented", commentId, action };
}

export function supersededBody(p: JobProgress, e: EffectOf<"close_pr">): string {
  return [
    supersededMarker(p.job.id),
    "**Marshal Factory**",
    "",
    `Superseded by attempt ${e.byAttempt}, which starts fresh from the repo's default branch on a new branch. The factory closes this pull request so nobody merges it by mistake. Its branch stays.`,
  ].join("\n");
}

async function closePr(ctx: EffectContext, e: EffectOf<"close_pr">): Promise<EffectResultOf<"close_pr">> {
  const { p, reader, deps, observed } = ctx;
  if (observed?.number !== e.number) throw new Error(`close effect ${e.id} has no read of #${e.number}`);
  const bot = observed.author;
  if (!bot.endsWith("[bot]")) return { kind: "refused", reasons: ["The factory has not observed its own PR's author yet."] };
  const answer = await reader.close(p.job.repo, { number: e.number, headSha: e.headSha }, observed, { marker: supersededMarker(p.job.id), body: supersededBody(p, e) }, bot, {
    afterComment: () => deps.crash("after-close-comment"),
  });
  switch (answer.kind) {
    case "closed":
      return { kind: "closed", commentId: answer.commentId };
    case "already_closed":
    case "already_merged":
      return { kind: answer.kind };
    case "head_moved":
      return { kind: "refused", reasons: [`#${e.number}'s head moved from ${short(e.headSha)} to ${short(answer.headSha)}, so the factory leaves it open.`] };
  }
}

/** A replay searches the thread from a minute before the effect first started, which no comment it wrote can predate. */
const NOTE_SEARCH_SLACK_MS = 60_000;

async function sourceNote(deps: JobDeps, p: JobProgress, e: EffectOf<"source_note">, ref: SourceRef, link: SourceLink): Promise<EffectResultOf<"source_note">> {
  const since = new Date((p.effects.get(e.id)?.startedAt ?? deps.clock()).getTime() - NOTE_SEARCH_SLACK_MS);
  const origin = await deps.publicUrl();
  const jobUrl = origin ? new URL(jobPath(p.job.id), origin).toString() : null;
  const comment = commentOf(e.note);
  const posted = comment ? await link.note(ref, e.id, comment, { jobUrl, since }) : null;
  if (posted) await deps.crash("after-source-note");
  const state = markOf(e.note);
  if (state) {
    await link.mark(ref, state);
    await deps.crash("after-source-mark");
  }
  return posted ? { kind: "commented", ...posted } : { kind: "marked" };
}

type GitHubEffectOp = Exclude<EffectOp, "source_note">;

export const EFFECTS: { readonly [Op in GitHubEffectOp]: Perform<Op> } = { merge_pr: mergePr, revert_pr: revertPr, merge_revert: mergeRevert, pr_comment: prComment, close_pr: closePr };

const perform = (ctx: EffectContext, effect: EffectOf<GitHubEffectOp>): Promise<EffectResult> => (EFFECTS[effect.op] as Perform<GitHubEffectOp>)(ctx, effect);

async function runnerOf(deps: JobDeps, p: JobProgress, step: Extract<JobStep, { kind: "perform_effect" }>, reads: RunMemory): Promise<{ run: () => Promise<EffectResult> } | { unavailable: string }> {
  const { effect } = step;
  if (effect.op === "source_note") {
    const ref = sourceRefOf(p.job.id);
    if (!ref) return { run: async () => ({ kind: "refused", reasons: [`${p.job.id} came from no source thread.`] }) };
    const link = await linkOf(deps.links, ref.source);
    return link ? { run: () => sourceNote(deps, p, effect, ref, link) } : { unavailable: `${ref.source} is not connected to the factory` };
  }
  const reader = await deps.prReader();
  if (!reader) return { unavailable: "no GitHub App is set up" };
  return { run: () => perform({ deps, p, reader, gate: step.gate, observed: reads.pr ?? reads.branchPr?.found ?? null }, effect) };
}

/** GitHub's text and the gate's reasons, cut to what effect.finished stores. */
function storable(result: EffectResult): EffectResult {
  if (result.kind === "blocked") return { ...result, message: clip(result.message, 1_000) };
  if (result.kind === "refused") return { ...result, reasons: result.reasons.slice(0, 40).map((r) => clip(r, 500)) };
  return result;
}

function refusalResult(effect: Effect, error: unknown): EffectResult | null {
  if (readFailureOf(error) !== "refused") return null;
  const message =
    error instanceof GitHubError
      ? (error.githubMessage ?? error.message)
      : error instanceof GrantMissing
        ? `The App lacks ${error.needs.join(", ")}: ${error.detail}`
        : error instanceof GraphQLRefused
          ? error.errors.map((e) => e.message).join(" ")
          : error instanceof LinearError
            ? error.message
          : String(error);
  return effect.op === "merge_pr" || effect.op === "merge_revert" ? { kind: "blocked", message } : { kind: "refused", reasons: [message] };
}

export async function performEffect(deps: JobDeps, p: JobProgress, step: Extract<JobStep, { kind: "perform_effect" }>, reads: RunMemory): Promise<RunMemory> {
  const { effect, attempt } = step;
  const log = (msg: string, fields: Record<string, unknown> = {}) => deps.log(msg, { job: p.job.id, effect: effect.id, op: effect.op, attempt, ...fields });
  if (step.fresh) {
    const started = await startEffect(deps.db, p, effect, attempt, deps.runId, deps.clock());
    log("reactor started an effect", { started });
    if (started !== "recorded") return reads;
  }
  const runner = await runnerOf(deps, p, step, reads);
  if ("unavailable" in runner) {
    await failEffect(deps.db, p, effect, attempt, runner.unavailable, effectBackoff(attempt, deps.clock()));
    return reads;
  }
  const started = deps.clock().getTime();
  const readsGitHub = effect.op !== "source_note" || sourceRefOf(p.job.id)?.source === "github";
  const githubGets = async () => (readsGitHub ? (await deps.prReader())?.reads().gets : undefined) ?? reads.githubGets;
  let result: EffectResult;
  try {
    result = await runner.run();
  } catch (error) {
    if (isCrash(error)) throw error;
    const refused = refusalResult(effect, error);
    if (!refused) {
      // An error no rule classifies (a bug, a database error) retries on the effect's own backoff like an outage, so it costs at most its attempts.
      const unclassified = readFailureOf(error) === null;
      const message = error instanceof Error ? (unclassified ? `${error.name}: ${error.message}` : error.message) : String(error);
      const nextAt = effectBackoff(attempt, deps.clock());
      const failed = await failEffect(deps.db, p, effect, attempt, message, nextAt);
      const surfaced = unclassified && nextAt === null ? await recordGaveUp(deps.db, p, { id: effect.id, step: effect.op }, attempt, message, deps.clock()) : null;
      const gets = await githubGets();
      log("reactor effect failed", { failed, nextAt, unclassified, surfaced, githubGets: gets });
      // The PUT may have landed: the read from before it no longer says whether the PR is open, so the next step reads again.
      return { ...reads, githubGets: gets, pr: effect.op === "merge_pr" ? null : reads.pr };
    }
    result = refused;
  }
  const finished = await finishEffect(deps.db, p, effect, attempt, storable(result));
  const gets = await githubGets();
  log("reactor finished an effect", { result, finished, ms: deps.clock().getTime() - started, githubGets: gets });
  const closed = effect.op === "close_pr";
  return { ...reads, githubGets: gets, pr: result.kind === "head_moved" || closed ? null : reads.pr, branchPr: closed ? null : reads.branchPr };
}
