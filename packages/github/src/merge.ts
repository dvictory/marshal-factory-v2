import type { MergeMethod, RepoFullName } from "@factory/core";
import { z } from "zod";
import type { Grant } from "./app";
import { GitHubError, type GitHubRequest } from "./http";

export type GrantCall = <S extends z.ZodType>(repo: RepoFullName, grant: Grant, request: Omit<GitHubRequest, "authorization">, schema: S) => Promise<z.output<S>>;

export interface MergePin {
  sha: string;
  method: MergeMethod;
  message: string;
}

/** `refused` carries GitHub's message verbatim: a 405 covers conflicts, failing required checks, missing approvals, a branch behind and a draft, and only the text tells them apart. */
export type MergeAnswer = { kind: "merged"; sha: string } | { kind: "head_moved" } | { kind: "refused"; status: number; message: string };

/** Another merge moved the base branch while GitHub made this one. Nothing is wrong with the pull request, so the same merge works a moment later. */
export class BaseMoved extends Error {
  override readonly name = "BaseMoved";
}
const BASE_MOVED = /base branch was modified/i;

const Merged = z.object({ sha: z.string().regex(/^[0-9a-f]{40}$/), merged: z.literal(true) });
const REFUSALS = new Set([403, 404, 405, 422]);

export async function mergePull(call: GrantCall, repo: RepoFullName, number: number, pin: MergePin): Promise<MergeAnswer> {
  // No commit_title: GitHub titles the commit "<PR title> (#n)", the title the factory opened the PR with.
  const body = { sha: pin.sha, merge_method: pin.method, commit_message: pin.message };
  try {
    const merged = await call(repo, "merge", { method: "PUT", path: `/pulls/${number}/merge`, body }, Merged);
    return { kind: "merged", sha: merged.sha };
  } catch (error) {
    if (!(error instanceof GitHubError)) throw error;
    if (error.status === 409) return { kind: "head_moved" };
    if (error.status === 405 && BASE_MOVED.test(error.message)) throw new BaseMoved(error.githubMessage ?? error.message);
    if (REFUSALS.has(error.status) && !/rate limit/i.test(error.message)) return { kind: "refused", status: error.status, message: error.githubMessage ?? error.message };
    throw error;
  }
}
