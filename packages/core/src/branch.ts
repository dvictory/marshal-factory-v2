import { z } from "zod";

/** The branch a repo's jobs work from until its owner sets another, and what a record from before that setting means. */
export const DEFAULT_BRANCH = "main";
export const BRANCH_NAME_MAX = 200;

const isGitBranch = (name: string) =>
  /^[\w.+#@=/-]+$/.test(name) && !/^-|\.\.|@\{|\.$|^HEAD$|^@$/.test(name) && name.split("/").every((part) => part !== "" && !part.startsWith(".") && !part.endsWith(".lock"));

/** Attempts push to `factory/…`, so a repo's jobs never work from a branch there. */
export const BranchName = z
  .string("Name a branch, such as main.")
  .min(1, "Name a branch, such as main.")
  .max(BRANCH_NAME_MAX, `A branch name is at most ${BRANCH_NAME_MAX} characters.`)
  .refine(isGitBranch, "That is not a branch name git accepts here.")
  .refine((name) => !name.startsWith("factory/"), "The factory pushes its own work to factory/ branches. Pick another branch.");

/** factory/FAC-5 is the first attempt at FAC-5; factory/FAC-5-a2 the second. */
export const attemptBranch = (key: string, attempt: number) => (attempt > 1 ? `factory/${key}-a${attempt}` : `factory/${key}`);

export const PR_TITLE_MAX = 256;
export const PR_BODY_MAX = 65_536;

export interface ChangeLimits {
  maxFiles: number;
  maxBytes: number;
  maxFileBytes: number;
}

export const CHANGE_LIMITS: ChangeLimits = { maxFiles: 2_000, maxBytes: 40 * 1024 * 1024, maxFileBytes: 20 * 1024 * 1024 };
