import { type BranchPr, type CheckRunFact, clipText, type ReviewComment, type CommitStatuses, NAMES_MAX, PR_FILE_STATUSES, type RequiredChecks, type PrSnapshot, type Readable, type ReadGrant, type RepoFullName, SNAPSHOT_LIMITS } from "@factory/core";
import { z } from "zod";
import { type AppCredentials, type Grant, gitHubApp, GrantMissing } from "./app";
import { type CloseAnswer, type CloseHooks, closePull } from "./close";
import { upsertComment } from "./comments";
import { addLabels, createLabel, type FiledIssue, filedIssues, type IssueComment, issueCommentsSince, type IssueRead, type LabelSpec, type LabelTimeline, labelTimeline, type Paged, readIssue, removeLabel, type RepoRole, repoRole, setIssueState } from "./issues";
import { type Fetch, GITHUB_API, GitHubError, GitSha, gitHubCall, gitHubGraphQL, RATE_LIMIT_RETRY, type RetryPolicy, repoPath, UnexpectedBody } from "./http";
import { type GrantCall, type MergeAnswer, type MergePin, mergePull } from "./merge";
import { mayBeReplaced, withoutReplaced } from "./reruns";
import { type FindRevert, findRevert, type GraphQLCall, type RevertPull, type RevertTarget, revertPullRequest, revertTarget } from "./revert";

export type PullRead = Pick<PrSnapshot, "number" | "state" | "draft" | "headSha" | "baseRef" | "author" | "mergedSha" | "mergedBy" | "mergeable"> & { changedFiles: number | null; baseBranch: string; title: string };
export type Review = PrSnapshot["reviews"][number];
export interface Annotation {
  path: string;
  line: number;
  level: string;
  message: string;
}

export interface CheckRunDetail {
  id: number;
  name: string;
  conclusion: string | null;
  app: string | null;
  output: { title: string | null; summary: string | null; text: string | null; annotationsCount: number };
}

export interface PrReader {
  pull(repo: RepoFullName, number: number): Promise<PullRead>;
  /** The open PR whose head is `branch` in the repository itself, or null. */
  openPullOf(repo: RepoFullName, branch: string): Promise<BranchPr | null>;
  /** One page of each list, without the runs a newer run of the same workflow replaced; `runsTotal` and `statuses.totalCount` say whether there are more. */
  checks(repo: RepoFullName, sha: string): Promise<Readable<{ runs: CheckRunFact[]; runsTotal: number; statuses: CommitStatuses }>>;
  /** The branch's required checks from its rulesets and its classic protection; `partial` when GitHub refuses one read, `unreadable` when it refuses both. */
  requiredChecks(repo: RepoFullName, branch: string): Promise<RequiredChecks>;
  reviews(repo: RepoFullName, number: number): Promise<Review[]>;
  /** The first SNAPSHOT_LIMITS.files changed files; the pull's changedFiles says whether there are more. */
  files(repo: RepoFullName, number: number): Promise<PrSnapshot["files"]>;
  checkRunDetails(repo: RepoFullName, sha: string): Promise<Readable<CheckRunDetail[]>>;
  annotations(repo: RepoFullName, checkRunId: number): Promise<Readable<Annotation[]>>;
  reviewComments(repo: RepoFullName, number: number, review: number): Promise<ReviewComment[]>;
  jobLogTail(repo: RepoFullName, jobId: number, lines: number): Promise<Readable<string>>;
  merge(repo: RepoFullName, number: number, pin: MergePin): Promise<MergeAnswer>;
  upsertComment(repo: RepoFullName, number: number, marker: string, body: string, botLogin: string): Promise<{ commentId: number; action: "created" | "edited" }>;
  close(repo: RepoFullName, pr: { number: number; headSha: string }, read: { state: "open" | "closed" | "merged"; headSha: string }, comment: { marker: string; body: string }, botLogin: string, hooks?: CloseHooks): Promise<CloseAnswer>;
  /** Changed files' paths, page after page up to `maxPages`; `complete` says whether that read them all. */
  allFiles(repo: RepoFullName, number: number, maxPages?: number): Promise<{ paths: string[]; complete: boolean }>;
  commit(repo: RepoFullName, sha: string): Promise<CommitRead>;
  branchHead(repo: RepoFullName, branch: string): Promise<string>;
  /** The file's text at `ref`, or null when no file is at that path. */
  readFile(repo: RepoFullName, path: string, ref: string): Promise<string | null>;
  /** The blob's raw bytes, or null when the repo has no such blob. Throws for a blob larger than `maxBytes`. */
  blob(repo: RepoFullName, sha: string, maxBytes: number): Promise<Uint8Array | null>;
  /** Every file of the commit's tree with its blob sha, in one recursive read; `truncated` when GitHub cut the listing short. */
  treeFiles(repo: RepoFullName, sha: string): Promise<{ files: { path: string; sha: string }[]; truncated: boolean }>;
  revertTarget(repo: RepoFullName, number: number): Promise<RevertTarget>;
  revert(repo: RepoFullName, target: Pick<RevertTarget, "id">, text: { title: string; body: string }): Promise<RevertPull>;
  findRevert(repo: RepoFullName, number: number, marker: string, options?: FindRevert): Promise<(RevertPull & { author: string | null }) | null>;
  issue(repo: RepoFullName, number: number): Promise<IssueRead>;
  repoRole(repo: RepoFullName, login: string): Promise<RepoRole>;
  /** Comments as the App's bot on a plain issue, which the pull request `upsertComment` grant cannot reach. */
  upsertIssueComment(repo: RepoFullName, number: number, marker: string, body: string, since?: Date | null): Promise<{ commentId: number; action: "created" | "edited" }>;
  filedIssues(repo: RepoFullName, label: string): Promise<{ issues: FiledIssue[]; complete: boolean }>;
  labelTimeline(repo: RepoFullName, number: number, label: string, maxPages: number): Promise<LabelTimeline>;
  issueCommentsSince(repo: RepoFullName, number: number, since: Date, maxPages: number): Promise<Paged<IssueComment>>;
  addLabels(repo: RepoFullName, number: number, labels: string[]): Promise<void>;
  /** Removing a label the issue does not carry succeeds. */
  removeLabel(repo: RepoFullName, number: number, label: string): Promise<void>;
  /** Creating a label the repo already has succeeds and leaves it as it was. */
  createLabel(repo: RepoFullName, label: LabelSpec): Promise<void>;
  /** Closes as completed, or reopens. */
  setIssueState(repo: RepoFullName, number: number, state: "open" | "closed"): Promise<void>;
  reads(): { gets: number; posts: number; requests: number };
}

const Pull = z.object({
  number: z.number().int().positive(),
  state: z.enum(["open", "closed"]),
  draft: z.boolean().default(false),
  merged: z.boolean(),
  merge_commit_sha: z.string().nullish(),
  merged_by: z.object({ login: z.string() }).nullish(),
  mergeable: z.boolean().nullable(),
  user: z.object({ login: z.string() }),
  title: z.string(),
  head: z.object({ sha: z.string() }),
  base: z.object({ ref: z.string() }),
  changed_files: z.number().int().nonnegative().nullish(),
});
const Listed = z.array(z.object({ number: z.number().int().positive(), html_url: z.string(), head: z.object({ sha: z.string() }), user: z.object({ login: z.string() }) }));
const CheckRuns = z.object({ total_count: z.number(), check_runs: z.array(z.object({ id: z.number(), name: z.string(), status: z.string(), conclusion: z.string().nullable(), check_suite: z.object({ id: z.number() }).nullish() })) });
const WorkflowRuns = z.object({ workflow_runs: z.array(z.object({ check_suite_id: z.number().nullish().transform((id) => id ?? null), workflow_id: z.number(), event: z.string(), head_branch: z.string().nullable() })) });
const Statuses = z.object({ total_count: z.number(), statuses: z.array(z.object({ context: z.string(), state: z.string() })) });
/** GitHub shows classic protection's required checks to any reader of the branch; the protection endpoints need Administration read. */
const Branch = z.object({
  protected: z.boolean(),
  protection: z
    .object({ required_status_checks: z.object({ contexts: z.array(z.string()).default([]), checks: z.array(z.object({ context: z.string() })).default([]) }).nullish() })
    .nullish(),
});
const Rules = z.array(z.object({ type: z.string(), parameters: z.object({ required_status_checks: z.array(z.object({ context: z.string() })).optional() }).optional() }));
const Reviews = z.array(
  z.object({ id: z.number(), user: z.object({ login: z.string(), type: z.string() }).nullable(), state: z.string(), body: z.string().nullable(), submitted_at: z.string().nullish() }),
);
const Files = z.array(z.object({ filename: z.string(), status: z.enum(PR_FILE_STATUSES).catch("changed"), additions: z.number(), deletions: z.number() }));
const CheckRunDetails = z.object({
  check_runs: z.array(
    z.object({
      id: z.number(),
      name: z.string(),
      conclusion: z.string().nullable(),
      app: z.object({ slug: z.string() }).nullish(),
      output: z.object({ title: z.string().nullish(), summary: z.string().nullish(), text: z.string().nullish(), annotations_count: z.number().default(0) }).nullish(),
    }),
  ),
});
const Commit = z.object({
  parents: z.array(z.object({ sha: z.string() })),
  author: z.object({ name: z.string() }),
  committer: z.object({ email: z.string() }),
  verification: z.object({ verified: z.boolean() }).nullish(),
});
/** GitHub's own committer: a signature verifies against this address only when GitHub's key made it. */
const GITHUB_COMMITTER = "noreply@github.com";
export interface CommitRead {
  parents: string[];
  author: string;
  /** Committed and signed by GitHub itself, as revertPullRequest's commit is; an author name alone is free text. */
  byGitHub: boolean;
}
const Ref = z.object({ object: z.object({ sha: z.string() }) });
/** GitHub answers a directory with an array and a file over 1 MB with encoding "none"; neither is a file this reads. */
const FileContents = z.object({ type: z.literal("file"), encoding: z.literal("base64"), content: z.string() });
const Blob = z.object({ size: z.number().int().nonnegative(), encoding: z.literal("base64"), content: z.string() });
const Tree = z.object({ truncated: z.boolean(), tree: z.array(z.object({ path: z.string(), type: z.string(), sha: z.string() })) });
/** GitHub lists at most 3,000 files of a PR. */
const FILE_PAGES_MAX = 30;
const ReviewComments = z.array(z.object({ path: z.string(), line: z.number().nullish(), original_line: z.number().nullish(), body: z.string() }));
const Annotations = z.array(z.object({ path: z.string(), start_line: z.number(), annotation_level: z.string(), message: z.string() }));

/** GitHub's rules API answers this on a plan without rulesets (PROVEN on the demo repo), which means nothing can be required. */
const NO_RULES_PLAN = /Upgrade to GitHub Pro/i;
const REVIEW_STATES = { APPROVED: "approved", CHANGES_REQUESTED: "changes_requested", COMMENTED: "commented", DISMISSED: "dismissed" } as const;
const PAGE = 100;
const LOG_TIMEOUT_MS = 8_000;
/** A name the snapshot requires non-empty; one that was only NUL or lone surrogates reads as a placeholder. */
const label = (text: string) => clipText(text, SNAPSHOT_LIMITS.name) || "(unnamed)";

const refused = (error: unknown): error is Error => error instanceof GrantMissing || (error instanceof GitHubError && (error.status === 403 || error.status === 404) && !error.waitExceeded);

/** Builds its own App on a counting fetch, so `reads()` covers every call the reader causes. */
export function prReader(credentials: AppCredentials, fetchFn: Fetch = fetch, retry: RetryPolicy = RATE_LIMIT_RETRY): PrReader {
  const counts = { gets: 0, posts: 0, requests: 0 };
  const counted: Fetch = (url, init) => {
    counts.requests++;
    if ((init.method ?? "GET") === "GET") counts.gets++;
    else if (init.method === "POST") counts.posts++;
    return fetchFn(url, init);
  };
  const app = gitHubApp(credentials, { fetch: counted });
  const installations = new Map<string, Promise<number>>();
  const installationOf = (repo: RepoFullName) => {
    let id = installations.get(repo);
    if (!id) {
      id = app.installationId(repo);
      id.catch(() => installations.delete(repo));
      installations.set(repo, id);
    }
    return id;
  };
  const tokens = new Map<string, Promise<string>>();
  const token = (repo: RepoFullName, grant: Grant) => {
    const key = `${repo}#${grant}`;
    let minted = tokens.get(key);
    if (!minted) {
      // A refused grant stays refused for the reader's life; any other failure is minted again on the next read.
      minted = installationOf(repo)
        .then((id) => app.token(repo, grant, id))
        .then(
          (t) => t.token,
          (error: unknown) => {
            if (!(error instanceof GrantMissing)) tokens.delete(key);
            throw error;
          },
        );
      tokens.set(key, minted);
    }
    return minted;
  };
  const call: GrantCall = async (repo, grant, request, schema) => {
    const authorization = `token ${await token(repo, grant)}`;
    return gitHubCall(counted, { ...request, path: `${repoPath(repo)}${request.path}`, authorization }, schema, retry);
  };
  let bot: Promise<string> | undefined;
  const botLogin = () => {
    bot ??= app.botLogin();
    bot.catch(() => (bot = undefined));
    return bot;
  };
  const graphql: GraphQLCall = async (repo, grant, request, data) => gitHubGraphQL(counted, `token ${await token(repo, grant)}`, request, data, retry);
  const get = <S extends z.ZodType>(repo: RepoFullName, grant: ReadGrant, path: string, schema: S) => call(repo, grant, { method: "GET", path }, schema);
  const readable = async <T>(read: () => Promise<T>): Promise<Readable<T>> => {
    try {
      return { kind: "read", value: await read() };
    } catch (error) {
      if (!(error instanceof GrantMissing) || error.grant === "prRead") throw error;
      return { kind: "missing_permission", grant: error.grant as ReadGrant, needs: [...error.needs], detail: clipText(error.detail, 500) };
    }
  };

  /** None when GitHub refuses the list, so every reported run then counts. */
  const workflowRunsAt = async (repo: RepoFullName, sha: string) => {
    try {
      return (await get(repo, "logs", `/actions/runs?head_sha=${sha}&per_page=${PAGE}`, WorkflowRuns)).workflow_runs;
    } catch (error) {
      if (refused(error)) return [];
      throw error;
    }
  };

  return {
    async pull(repo, number) {
      const pull = await get(repo, "prRead", `/pulls/${number}`, Pull);
      return {
        number: pull.number,
        state: pull.merged ? "merged" : pull.state,
        draft: pull.draft,
        headSha: pull.head.sha,
        baseRef: label(pull.base.ref),
        author: label(pull.user.login),
        mergedSha: pull.merged ? (pull.merge_commit_sha ?? null) : null,
        mergedBy: pull.merged && pull.merged_by ? label(pull.merged_by.login) : null,
        mergeable: pull.mergeable === null ? "unknown" : pull.mergeable ? "mergeable" : "conflicting",
        changedFiles: pull.changed_files ?? null,
        baseBranch: pull.base.ref,
        title: pull.title,
      };
    },
    async openPullOf(repo, branch) {
      const query = new URLSearchParams({ head: `${repo.slice(0, repo.indexOf("/"))}:${branch}`, state: "open", per_page: "1" });
      const [pull] = await get(repo, "prRead", `/pulls?${query}`, Listed);
      return pull ? { number: pull.number, url: pull.html_url, state: "open", headSha: pull.head.sha, author: label(pull.user.login) } : null;
    },
    checks: (repo, sha) =>
      readable(async () => {
        const [runs, statuses] = await Promise.all([
          get(repo, "checksRead", `/commits/${sha}/check-runs?filter=latest&per_page=${PAGE}`, CheckRuns),
          get(repo, "checksRead", `/commits/${sha}/status?per_page=${PAGE}`, Statuses),
        ]);
        const listed = runs.check_runs.map(({ check_suite, ...r }) => ({ ...r, name: label(r.name), suite: check_suite?.id ?? null }));
        const counted = mayBeReplaced(listed) ? withoutReplaced(listed, await workflowRunsAt(repo, sha)) : listed;
        const checkRuns = counted.map(({ suite: _, ...r }) => r);
        return { runs: checkRuns, runsTotal: runs.total_count - (listed.length - counted.length), statuses: { totalCount: statuses.total_count, statuses: statuses.statuses.map((st) => ({ ...st, context: label(st.context) })) } };
      }),
    async requiredChecks(repo, branch) {
      const path = encodeURIComponent(branch);
      const rulesets = async () => {
        try {
          const rules = await get(repo, "prRead", `/rules/branches/${path}`, Rules);
          return rules.filter((r) => r.type === "required_status_checks").flatMap((r) => (r.parameters?.required_status_checks ?? []).map((c) => c.context));
        } catch (error) {
          if (error instanceof GitHubError && error.status === 403 && NO_RULES_PLAN.test(error.message)) return [];
          throw error;
        }
      };
      const classic = async () => {
        const { protected: isProtected, protection } = await get(repo, "prRead", `/branches/${path}`, Branch);
        const required = isProtected ? protection?.required_status_checks : null;
        return required ? [...required.contexts, ...required.checks.map((c) => c.context)] : [];
      };
      const reads = await Promise.allSettled([rulesets(), classic()]);
      // An outage on either read throws, so a refusal on the other never hides it and nothing unreadable is recorded for the head.
      for (const read of reads) if (read.status === "rejected" && !refused(read.reason)) throw read.reason;
      const read = reads.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
      const detail = clipText(reads.flatMap((r) => (r.status === "rejected" ? [(r.reason as Error).message] : [])).join("; "), 500);
      const names = [...new Set(read.flat().map(label))].slice(0, NAMES_MAX);
      if (read.length === 0) return { kind: "unreadable", detail };
      return read.length < reads.length ? { kind: "partial", names, detail } : { kind: "read", names };
    },
    async reviews(repo, number) {
      const reviews = await get(repo, "prRead", `/pulls/${number}/reviews?per_page=${PAGE}`, Reviews);
      return reviews.slice(-SNAPSHOT_LIMITS.reviews).flatMap((r) => {
        const state = REVIEW_STATES[r.state as keyof typeof REVIEW_STATES];
        if (!state || !r.submitted_at) return [];
        const by = label(r.user?.login ?? "ghost");
        return [{ id: r.id, by, human: r.user?.type === "User", state, at: new Date(r.submitted_at).toISOString(), body: clipText(r.body ?? "", SNAPSHOT_LIMITS.reviewBody) }];
      });
    },
    async files(repo, number) {
      const batch = await get(repo, "prRead", `/pulls/${number}/files?per_page=${SNAPSHOT_LIMITS.files}`, Files);
      return batch.flatMap((f) => {
        const path = clipText(f.filename, SNAPSHOT_LIMITS.path);
        return path ? [{ path, status: f.status, additions: f.additions, deletions: f.deletions }] : [];
      });
    },
    checkRunDetails: (repo, sha) =>
      readable(async () => {
        const { check_runs } = await get(repo, "checksRead", `/commits/${sha}/check-runs?filter=latest&per_page=${PAGE}`, CheckRunDetails);
        return check_runs.map((r) => ({
          id: r.id,
          name: r.name,
          conclusion: r.conclusion,
          app: r.app?.slug ?? null,
          output: { title: r.output?.title ?? null, summary: r.output?.summary ?? null, text: r.output?.text ?? null, annotationsCount: r.output?.annotations_count ?? 0 },
        }));
      }),
    async reviewComments(repo, number, review) {
      const comments = await get(repo, "prRead", `/pulls/${number}/reviews/${review}/comments?per_page=${PAGE}`, ReviewComments);
      return comments.map((c) => ({ path: c.path, line: c.line ?? c.original_line ?? null, body: c.body }));
    },
    annotations: (repo, checkRunId) =>
      readable(async () => {
        const annotations = await get(repo, "checksRead", `/check-runs/${checkRunId}/annotations?per_page=${PAGE}`, Annotations);
        return annotations.map((a) => ({ path: a.path, line: a.start_line, level: a.annotation_level, message: a.message }));
      }),
    jobLogTail: (repo, jobId, lines) =>
      readable(async () => {
        const authorization = `token ${await token(repo, "logs")}`;
        // The logs endpoint answers with a redirect to a plain-text download, not JSON.
        const path = `${repoPath(repo)}/actions/jobs/${jobId}/logs`;
        const response = await counted(`${GITHUB_API}${path}`, {
          method: "GET",
          headers: { accept: "application/vnd.github+json", authorization, "user-agent": "marshal-factory" },
          signal: AbortSignal.timeout(LOG_TIMEOUT_MS),
        });
        if (!response.ok) throw new GitHubError(response.status, "GET", path, "");
        return (await response.text()).split("\n").slice(-lines).join("\n");
      }),
    merge: (repo, number, pin) => mergePull(call, repo, number, pin),
    upsertComment: (repo, number, marker, body, botLogin) => upsertComment(call, repo, number, marker, body, botLogin),
    close: (repo, pr, read, comment, botLogin, hooks) => closePull(call, repo, pr, read, comment, botLogin, hooks),
    async allFiles(repo, number, maxPages = FILE_PAGES_MAX) {
      const paths: string[] = [];
      for (let page = 1; page <= Math.min(maxPages, FILE_PAGES_MAX); page++) {
        const batch = await get(repo, "prRead", `/pulls/${number}/files?per_page=${PAGE}&page=${page}`, Files);
        paths.push(...batch.map((f) => f.filename));
        if (batch.length < PAGE) return { paths, complete: true };
      }
      return { paths, complete: false };
    },
    async commit(repo, sha) {
      const commit = await get(repo, "prRead", `/git/commits/${sha}`, Commit);
      return { parents: commit.parents.map((p) => p.sha), author: commit.author.name, byGitHub: commit.committer.email === GITHUB_COMMITTER && (commit.verification?.verified ?? false) };
    },
    branchHead: async (repo, branch) => (await get(repo, "prRead", `/git/ref/heads/${encodeURIComponent(branch)}`, Ref)).object.sha,
    async readFile(repo, path, ref) {
      // Minted first, so a 404 for an App not installed on the repo does not read as a missing file.
      await token(repo, "prRead");
      const contents = `/contents/${path.split("/").map(encodeURIComponent).join("/")}?${new URLSearchParams({ ref })}`;
      try {
        return Buffer.from((await get(repo, "prRead", contents, FileContents)).content, "base64").toString("utf8");
      } catch (error) {
        if (error instanceof GitHubError && error.status === 404) return null;
        throw error;
      }
    },
    async blob(repo, sha, maxBytes) {
      GitSha.parse(sha);
      await token(repo, "prRead");
      let found: z.output<typeof Blob>;
      try {
        found = await get(repo, "prRead", `/git/blobs/${sha}`, Blob);
      } catch (error) {
        if (error instanceof GitHubError && error.status === 404) return null;
        throw error;
      }
      if (found.size > maxBytes) throw new Error(`blob ${sha} in ${repo} is ${found.size} bytes, over the ${maxBytes} allowed`);
      const bytes = Buffer.from(found.content, "base64");
      if (bytes.length !== found.size) throw new UnexpectedBody(`GitHub answered ${bytes.length} bytes for blob ${sha} of ${found.size}`);
      return new Uint8Array(bytes);
    },
    async treeFiles(repo, sha) {
      const listed = await get(repo, "prRead", `/git/trees/${encodeURIComponent(sha)}?recursive=1`, Tree);
      return { files: listed.tree.filter((entry) => entry.type === "blob").map(({ path, sha: blob }) => ({ path, sha: blob })), truncated: listed.truncated };
    },
    revertTarget: (repo, number) => revertTarget(graphql, repo, number),
    revert: (repo, target, text) => revertPullRequest(graphql, repo, target, text),
    findRevert: (repo, number, marker, options) => findRevert(call, repo, number, marker, options),
    issue: (repo, number) => readIssue(call, repo, number),
    repoRole: (repo, login) => repoRole(call, repo, login),
    upsertIssueComment: async (repo, number, marker, body, since) => upsertComment(call, repo, number, marker, body, await botLogin(), { grant: "issueWrite", since: since ?? null }),
    filedIssues: (repo, label) => filedIssues(call, repo, label),
    labelTimeline: (repo, number, label, maxPages) => labelTimeline(call, repo, number, label, maxPages),
    issueCommentsSince: (repo, number, since, maxPages) => issueCommentsSince(call, repo, number, since, maxPages),
    addLabels: (repo, number, labels) => addLabels(call, repo, number, labels),
    removeLabel: (repo, number, label) => removeLabel(call, repo, number, label),
    createLabel: (repo, label) => createLabel(call, repo, label),
    setIssueState: (repo, number, state) => setIssueState(call, repo, number, state),
    reads: () => ({ ...counts }),
  };
}
