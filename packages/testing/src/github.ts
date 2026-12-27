import { createHash, createHmac, createVerify, generateKeyPairSync, type KeyObject, randomUUID } from "node:crypto";

type Level = "read" | "write";
type Permissions = Record<string, Level | "admin">;
type Entry = { mode: string; sha: string };
type Person = { name: string; email: string; date?: string };
/** "own-key": a pusher who signs with their own key, which GitHub verifies against their own committer address. */
type Signer = "web-flow" | "own-key" | null;
type Commit = { tree: string; parents: string[]; message: string; author: Person; committer: Person; signer: Signer };
export type FakePull = {
  repo: string;
  number: number;
  head: string;
  base: string;
  title: string;
  body: string;
  state: "open" | "closed";
  merged: { sha: string; by: string; method?: "merge" | "squash" | "rebase" } | null;
  draft: boolean;
  /** What GitHub's `mergeable` says: null while it computes. */
  mergeable: boolean | null;
  author: string;
};
type Pull = FakePull;
/** `pr`: a pull request, which GitHub lists among the issues. */
export type FakeIssue = { repo: string; number: number; title: string; body: string | null; state: "open" | "closed"; labels: string[]; pr?: boolean; stateReason?: string };
export type FakeUser = { id: number; login: string };
/** `author` absent: the App's bot for a Bot comment, `a-reviewer` otherwise. */
export type FakeComment = { id: number; number: number; body: string; type: "User" | "Bot"; updatedAt?: Date; createdAt?: Date; author?: FakeUser & { association: string } };
/** `bot`: the App added the label itself. */
export type FakeLabelEvent = { repo: string; number: number; label: string; actor: FakeUser; at: Date; bot?: boolean };
export type FakeLabel = { name: string; color: string; description: string };
export type FakeRepoRole = "admin" | "maintain" | "write" | "triage" | "read";
const BASE_PERMISSION: Readonly<Record<FakeRepoRole, string>> = { admin: "admin", maintain: "write", write: "write", triage: "read", read: "read" };
export type FakeCheckRun = {
  id: number;
  name: string;
  status: "queued" | "in_progress" | "completed";
  conclusion: string | null;
  app: string;
  /** Runs share one suite unless told otherwise; each workflow run has its own. */
  suite?: number;
  output?: { title: string | null; summary: string | null; text: string | null };
  annotations?: { path: string; line: number; message: string }[];
};
export type FakeWorkflowRun = { suite: number; workflow: number; event: string; branch: string | null };
export type FakeReviewComment = { path: string; line: number | null; body: string };
export type FakeReview = { id: number; login: string; type: "User" | "Bot"; state: "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED" | "DISMISSED"; body: string; submittedAt: string };
/** "all" like a token minted without a `repositories` list: it reaches every repo of its installation. */
type Token = { installation: number; repositories: string[] | "all"; permissions: Permissions };
export type Throttle = { status: 403 | 429; retryAfterSeconds?: number; resetAt?: number };
export type FakeFile = string | { mode: "100644" | "100755" | "120000"; content: string };
export const HUMAN: Person = { name: "A Reviewer", email: "1234+reviewer@users.noreply.github.com" };
export const WEB_FLOW: Person = { name: "GitHub", email: "noreply@github.com" };

const APP_PERMISSIONS: Permissions = { contents: "write", pull_requests: "write", checks: "read", statuses: "read", actions: "read", issues: "write", metadata: "read" };
/** GitHub's answer to the rules API on a private repo of a free plan. */
export const RULES_PLAN_MESSAGE = "Upgrade to GitHub Pro or make this repository public to enable this feature.";
const sha1 = (value: string | Buffer) => createHash("sha1").update(value).digest("hex");
const gitBlobSha = (content: Buffer) => createHash("sha1").update(`blob ${content.length}\0`).update(content).digest("hex");
export const signWebhook = (secret: string, body: string | Uint8Array) => `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;

export function webhookRequest(secret: string, event: string, body: string, { delivery = randomUUID(), url = "http://factory.test/api/github/webhook", signature }: { delivery?: string; url?: string; signature?: string } = {}): Request {
  return new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json", "x-github-event": event, "x-github-delivery": delivery, "x-hub-signature-256": signature ?? signWebhook(secret, body) },
    body,
  });
}

const allows = (granted: Level | "admin" | undefined, needed: Level | "admin") => granted === "write" || granted === needed;

const DEFAULT_ANNOTATIONS = [{ path: "src/app.test.ts", line: 3, message: "expected 1 to be 2" }];
const annotationsOf = (run: FakeCheckRun) => run.annotations ?? DEFAULT_ANNOTATIONS;

class RawText {
  constructor(readonly text: string) {}
}

class Refusal extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly errors?: unknown[],
  ) {
    super(message);
  }
}

/** GitHub's page window: `per_page` (at most 100, default 30) and a 1-based `page`. */
function pageOf(query: URLSearchParams): [number, number] {
  const perPage = Math.min(100, Number(query.get("per_page") ?? 30));
  const page = Number(query.get("page") ?? 1);
  return [(page - 1) * perPage, page * perPage];
}

const REVERTED_STATUS: Readonly<Record<string, string>> = { added: "removed", removed: "added" };

export class FakeGitHub {
  readonly appId = "424242";
  readonly slug = "marshal-factory-test";
  readonly bot: Person = { name: `${this.slug}[bot]`, email: `9000001+${this.slug}[bot]@users.noreply.github.com` };
  readonly privateKey: string;
  private readonly publicKey: KeyObject;
  readonly calls: { method: string; path: string }[] = [];
  readonly minted: Token[] = [];
  readonly installations = new Map<string, number>();
  /** Installations an owner suspended: GitHub still lists them, with `suspended_at`, and refuses to mint their tokens. */
  readonly suspended = new Set<number>();
  readonly privateRepos = new Set<string>();
  /** What GitHub calls each repo's default branch; one not named here has main. */
  readonly defaultBranches = new Map<string, string>();
  readonly blobs = new Map<string, Buffer>();
  readonly trees = new Map<string, Map<string, Entry>>();
  readonly commits = new Map<string, Commit>();
  readonly refs = new Map<string, string>();
  readonly pulls: Pull[] = [];
  readonly manifestCodes = new Map<string, Record<string, unknown>>();
  readonly tokenThrottles: Throttle[] = [];
  /** The App's own permissions (GET /app). An installation holds its own set once its owner approves a change. */
  appPermissions: Permissions = { ...APP_PERMISSIONS };
  /** The App's subscribed events. Only the App's settings page changes them; no API can. */
  appEvents: string[] = [];
  /** Null like an App whose settings hold no webhook URL: GitHub answers 404 on /app/hook/config then. */
  hookConfig: { url: string; content_type: string; secret: string | null; insecure_ssl: string } | null = null;
  /** Statuses the next calls to /app/hook/config answer instead of applying. */
  readonly hookFailures: number[] = [];
  readonly installationPermissions = new Map<number, Permissions>();
  readonly checkRuns = new Map<string, FakeCheckRun[]>();
  readonly workflowRuns = new Map<string, FakeWorkflowRun[]>();
  readonly statuses = new Map<string, { context: string; state: "error" | "failure" | "pending" | "success" }[]>();
  readonly reviews = new Map<number, FakeReview[]>();
  /** `status` defaults to modified, as GitHub always sends one. */
  readonly files = new Map<number, { filename: string; status?: string; additions: number; deletions: number }[]>();
  readonly jobLogs = new Map<number, string>();
  readonly reviewComments = new Map<number, FakeReviewComment[]>();
  rules: { required: string[] } | { refused: string } = { required: [] };
  /** Classic branch protection on every branch: `contexts` are required by name alone, `checks` by name and App. Null leaves branches unprotected. */
  protection: { contexts: string[]; checks: string[] } | null = null;
  /** What GET /branches/{branch} answers instead of the branch, such as a 403. */
  branchRefusal: { status: number; message: string } | null = null;
  readonly merges: { number: number; sha: string; method: string; title: string; message: string }[] = [];
  mergeRefusal: string | null = null;
  closeRefusal: { status: number; message: string } | null = null;
  /** GitHub's answer to a PATCH state on a merged PR is not observed: a 422, or a 200 that says merged. */
  mergedPatch: "refused" | "ignored" = "refused";
  readonly updates: { number: number; state: "open" | "closed" }[] = [];
  mergeMethods = { merge: true, squash: true, rebase: true };
  revertRefusal: { type: string; message: string } | null = null;
  squashKeepsHeadMessage = false;
  readonly graphqlOps: string[] = [];
  /** Statuses the next merge PUTs answer before GitHub merges, such as a 502. */
  readonly mergeFailures: number[] = [];
  /** Statuses the next merge PUTs answer after GitHub merged: the merge landed, the answer was lost. */
  readonly lostMergeAnswers: number[] = [];
  /** `updatedAt` absent: the comment matches every `since`. */
  readonly comments: FakeComment[] = [];
  /** The `labeled` events an issue's timeline shows. */
  readonly labelEvents: FakeLabelEvent[] = [];
  /** Shares its numbers with `pulls`, as GitHub does: seed an issue under a number no pull holds. */
  readonly issues: FakeIssue[] = [];
  /** Labels created through the API, by repo. A label some seeded issue carries exists too. */
  readonly repoLabels = new Map<string, FakeLabel[]>();
  /** `<repo>#<login>` to the repository role GitHub answers for that user. Anyone else reads as a non-collaborator. */
  readonly collaborators = new Map<string, FakeRepoRole>();
  readonly forbiddenRefPrefixes: string[] = [];
  readonly nonBranchRefWriteFailures: number[] = [];
  /** Like GitHub on a repo past 100,000 entries, a recursive tree listing stops after this many and says `truncated`. */
  treeListingLimit = Number.POSITIVE_INFINITY;
  private readonly tokens = new Map<string, Token>();
  private serial = 0;
  now = () => Date.now();

  constructor() {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    this.privateKey = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
    this.publicKey = publicKey;
  }

  readonly fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const method = init.method ?? "GET";
    const parsed = new URL(url);
    this.calls.push({ method, path: parsed.pathname + parsed.search });
    const body = typeof init.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    const authorization = new Headers(init.headers).get("authorization") ?? "";
    const throttle = authorization.startsWith("token ") ? this.tokenThrottles.shift() : undefined;
    if (throttle) {
      const headers: Record<string, string> = {};
      if (throttle.retryAfterSeconds !== undefined) headers["retry-after"] = String(throttle.retryAfterSeconds);
      if (throttle.resetAt !== undefined) Object.assign(headers, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(throttle.resetAt) });
      return Response.json({ message: "You have exceeded a secondary rate limit. Please wait a few minutes before you try again." }, { status: throttle.status, headers });
    }
    try {
      const [status, result] = this.route(method, parsed, body, authorization);
      if (result instanceof RawText) return new Response(result.text, { status, headers: { "content-type": "text/plain" } });
      return status === 204 ? new Response(null, { status }) : Response.json(result, { status });
    } catch (error) {
      if (error instanceof Refusal) return Response.json({ message: error.message, ...(error.errors ? { errors: error.errors } : {}) }, { status: error.status });
      throw error;
    }
  };

  writes() {
    return this.calls.filter((call) => call.method !== "GET" && !call.path.endsWith("/access_tokens"));
  }

  pull(number: number): Pull {
    const pull = this.pulls.find((p) => p.number === number);
    if (!pull) throw new Error(`no fake pull #${number}`);
    return pull;
  }

  closePull(number: number) {
    this.pull(number).state = "closed";
  }

  mergePull(number: number, by = "a-reviewer", method: "merge" | "squash" | "rebase" = "squash") {
    const pull = this.pull(number);
    pull.state = "closed";
    pull.merged = { sha: createHash("sha1").update(`merge ${number}`).digest("hex"), by, method };
  }

  headOf(number: number): string {
    const pull = this.pull(number);
    return this.refs.get(`${pull.repo}#${pull.head}`) ?? "";
  }

  seedIssue(repo: string, number: number, issue: Partial<Omit<FakeIssue, "repo" | "number">> = {}): FakeIssue {
    const seeded: FakeIssue = { repo, number, title: "Fix the login bug", body: "The login page answers 500.", state: "open", labels: ["factory"], ...issue };
    this.issues.push(seeded);
    return seeded;
  }

  /** A person adds `label` to a seeded issue, as GitHub records it on the timeline. */
  labelIssue(repo: string, number: number, actor: FakeUser, at = new Date(this.now()), label = "factory") {
    const issue = this.issues.find((i) => i.repo === repo && i.number === number);
    if (!issue) throw new Error(`no fake issue ${repo}#${number}`);
    if (!issue.labels.includes(label)) issue.labels.push(label);
    this.labelEvents.push({ repo, number, label, actor, at });
  }

  /** A person comments on a thread; returns the comment. */
  commentAs(number: number, author: FakeUser & { association?: string }, body: string, at = new Date(this.now())): FakeComment {
    const comment: FakeComment = { id: 8000 + this.comments.length, number, body, type: "User", createdAt: at, updatedAt: at, author: { association: "COLLABORATOR", ...author } };
    this.comments.push(comment);
    return comment;
  }

  setRole(repo: string, login: string, role: FakeRepoRole) {
    this.collaborators.set(`${repo}#${login}`, role);
  }

  granted(installation: number): Permissions {
    return this.installationPermissions.get(installation) ?? this.appPermissions;
  }

  seedRepo(repo: string, files: Record<string, FakeFile>, installation: number | null = 1, realLocalSha?: string): string {
    if (installation !== null) this.installations.set(repo, installation);
    const tree = this.storeTree(new Map(Object.entries(files).map(([path, file]) => [path, this.storeFile(file)])));
    const commit: Commit = { tree, parents: [], message: "initial", author: HUMAN, committer: HUMAN, signer: null };
    const sha = realLocalSha ?? this.storeCommit(commit);
    if (realLocalSha) this.commits.set(realLocalSha, commit);
    this.refs.set(`${repo}#main`, sha);
    return sha;
  }

  pushAsHuman(repo: string, branch: string, files: Record<string, FakeFile>, options: { message?: string; claimedAs?: Person; viaWebEditor?: boolean; signed?: boolean; realLocalSha?: string } = {}): string {
    const parent = this.refs.get(`${repo}#${branch}`) ?? this.refs.get(`${repo}#main`) ?? "";
    const tree = new Map(this.trees.get(this.commits.get(parent)?.tree ?? ""));
    for (const [path, file] of Object.entries(files)) tree.set(path, this.storeFile(file));
    const author = options.claimedAs ?? HUMAN;
    const commit: Commit = {
      tree: this.storeTree(tree),
      parents: [parent],
      message: options.message ?? "a human commit",
      author,
      committer: options.viaWebEditor ? WEB_FLOW : author,
      signer: options.viaWebEditor ? "web-flow" : options.signed ? "own-key" : null,
    };
    const sha = options.realLocalSha ?? this.storeCommit(commit);
    if (options.realLocalSha) this.commits.set(options.realLocalSha, commit);
    this.refs.set(`${repo}#${branch}`, sha);
    return sha;
  }

  filesAt(commitSha: string): Record<string, { mode: string; content: string }> {
    const tree = this.trees.get(this.commits.get(commitSha)?.tree ?? "") ?? new Map<string, Entry>();
    return Object.fromEntries([...tree].map(([path, entry]) => [path, { mode: entry.mode, content: this.blobs.get(entry.sha)?.toString() ?? "" }]));
  }

  private storeFile(file: FakeFile): Entry {
    const { mode, content } = typeof file === "string" ? { mode: "100644", content: file } : file;
    const bytes = Buffer.from(content);
    const sha = gitBlobSha(bytes);
    this.blobs.set(sha, bytes);
    return { mode, sha };
  }

  private storeTree(entries: Map<string, Entry>): string {
    const sorted = [...entries].sort(([a], [b]) => (a < b ? -1 : 1));
    const sha = sha1(JSON.stringify(sorted));
    this.trees.set(sha, new Map(sorted));
    return sha;
  }

  private hashInput(commit: Commit): object {
    const dated = commit.author.date !== undefined && commit.committer.date !== undefined;
    return dated ? commit : { ...commit, serial: this.serial++ };
  }

  private storeCommit(commit: Commit): string {
    const sha = sha1(JSON.stringify(this.hashInput(commit)));
    this.commits.set(sha, commit);
    return sha;
  }

  private route(method: string, url: URL, body: Record<string, unknown>, authorization: string): [number, unknown] {
    const path = url.pathname.split("/").map(decodeURIComponent);
    const at = (pattern: string) => {
      const parts = pattern.split("/");
      if (parts.at(-1) === "**" ? path.length < parts.length - 1 : parts.length !== path.length) return null;
      const captured: string[] = [];
      for (const [index, part] of parts.entries()) {
        if (part === "**") return [...captured, path.slice(index).join("/")];
        if (part === "*") captured.push(path[index] ?? "");
        else if (part !== path[index]) return null;
      }
      return captured;
    };

    let match: string[] | null;
    if (method === "POST" && (match = at("/app-manifests/*/conversions"))) return this.convert(match[0] ?? "");
    if (method === "GET" && at("/app/installations")) {
      this.verifyJwt(authorization);
      return [200, [...new Set(this.installations.values())].map((id) => ({ id, account: { login: "ski043" }, permissions: this.granted(id), events: [], suspended_at: this.suspended.has(id) ? new Date(this.now()).toISOString() : null }))];
    }
    if (method === "GET" && at("/app")) {
      this.verifyJwt(authorization);
      return [200, { id: Number(this.appId), slug: this.slug, name: "Marshal Factory (test)", permissions: this.appPermissions, events: this.appEvents }];
    }
    if (at("/app/hook/config") && (method === "PATCH" || method === "GET")) {
      this.verifyJwt(authorization);
      const failure = this.hookFailures.shift();
      if (failure) throw new Refusal(failure, "Server Error");
      if (!this.hookConfig) throw new Refusal(404, "Not Found");
      if (method === "PATCH") {
        const { url, content_type, secret, insecure_ssl } = body as Partial<NonNullable<FakeGitHub["hookConfig"]>>;
        this.hookConfig = { url: url ?? this.hookConfig.url, content_type: content_type ?? this.hookConfig.content_type, secret: secret ?? this.hookConfig.secret, insecure_ssl: insecure_ssl ?? this.hookConfig.insecure_ssl };
      }
      return [200, { ...this.hookConfig, secret: this.hookConfig.secret ? "********" : null }];
    }
    if (method === "POST" && (match = at("/app/installations/*/access_tokens"))) return this.mint(Number(match[0]), body, authorization);
    if (method === "DELETE" && at("/installation/token")) {
      if (!this.tokens.delete(authorization.replace(/^token /, ""))) throw new Refusal(401, "Bad credentials");
      return [204, undefined];
    }
    if (method === "GET" && at("/installation/repositories")) return this.installationRepositories(url.searchParams, authorization);
    if (method === "POST" && at("/graphql")) return this.graphql(body, authorization);
    if (method === "GET" && (match = at("/repos/*/*/installation"))) {
      this.verifyJwt(authorization);
      const id = this.installations.get(`${match[0]}/${match[1]}`);
      if (id === undefined) throw new Refusal(404, "Not Found");
      return [200, { id, permissions: this.granted(id) }];
    }

    const repoMatch = at("/repos/*/*/**");
    if (!repoMatch) throw new Refusal(404, `no route for ${method} ${url.pathname}`);
    const [owner = "", name = "", rest = ""] = repoMatch;
    const repo = `${owner}/${name}`;
    if (rest.startsWith("git/")) {
      const token = this.authorize(authorization, repo, "contents", method === "GET" ? "read" : "write");
      return this.git(method, repo, rest.slice(4), body, token);
    }
    if (rest === "pulls") {
      const token = this.authorize(authorization, repo, "pull_requests", method === "GET" ? "read" : "write");
      if (method === "POST" && !allows(token.permissions.contents, "read")) {
        throw new Refusal(422, "Validation Failed", [{ resource: "PullRequest", code: "custom", message: "not all refs are readable" }]);
      }
      return this.pullsRoute(method, repo, url.searchParams, body);
    }
    const merge = rest.match(/^pulls\/(\d+)\/merge$/);
    if (method === "PUT" && merge) {
      this.authorize(authorization, repo, "contents", "write");
      return this.mergeRoute(repo, Number(merge[1]), body);
    }
    const update = rest.match(/^pulls\/(\d+)$/);
    if (method === "PATCH" && update) {
      this.authorize(authorization, repo, "pull_requests", "write");
      return this.updatePull(repo, Number(update[1]), body);
    }
    const issue = rest.match(/^issues\/(\d+)$/);
    if (method === "GET" && issue) {
      this.authorize(authorization, repo, "issues", "read");
      return [200, this.issueView(repo, Number(issue[1]))];
    }
    if (method === "GET" && rest === "issues") {
      this.authorize(authorization, repo, "issues", "read");
      return [200, this.listIssues(repo, url.searchParams)];
    }
    const timeline = rest.match(/^issues\/(\d+)\/timeline$/);
    if (method === "GET" && timeline) {
      this.authorize(authorization, repo, "issues", "read");
      return [200, this.timeline(repo, Number(timeline[1]), url.searchParams)];
    }
    if (method !== "GET" && (issue || rest === "labels" || /^issues\/\d+\/labels/.test(rest))) {
      this.authorize(authorization, repo, "issues", "write");
      return this.issueWrite(method, repo, rest, body);
    }
    if (rest.startsWith("issues/")) return this.commentsRoute(method, repo, rest, url.searchParams, body, authorization);
    if (method === "GET") return this.reads(repo, rest, url.searchParams, authorization);
    throw new Refusal(404, `no route for ${method} ${url.pathname}`);
  }

  private updatePull(repo: string, number: number, body: Record<string, unknown>): [number, unknown] {
    const pull = this.pulls.find((p) => p.repo === repo && p.number === number);
    if (!pull) throw new Refusal(404, "Not Found");
    if (this.closeRefusal) throw new Refusal(this.closeRefusal.status, this.closeRefusal.message);
    if (body.state === "closed" || body.state === "open") {
      if (pull.merged && this.mergedPatch === "refused") throw new Refusal(422, "Validation Failed", [{ resource: "PullRequest", code: "custom", message: "state cannot be changed. The pull request has been merged." }]);
      if (pull.merged) return [200, { number, state: pull.state, merged: true }];
      pull.state = body.state;
      this.updates.push({ number, state: body.state });
    }
    return [200, { number, state: pull.state, merged: pull.merged !== null }];
  }

  private mergeRoute(repo: string, number: number, body: Record<string, unknown>): [number, unknown] {
    const pull = this.pulls.find((p) => p.repo === repo && p.number === number);
    if (!pull) throw new Refusal(404, "Not Found");
    if (pull.state !== "open") throw new Refusal(405, "Pull Request is not mergeable");
    if (body.sha !== undefined && body.sha !== this.refs.get(`${repo}#${pull.head}`)) throw new Refusal(409, "Head branch was modified. Review and try the merge again.");
    if (this.mergeRefusal) throw new Refusal(405, this.mergeRefusal);
    const failure = this.mergeFailures.shift();
    if (failure) throw new Refusal(failure, "Server Error");
    const base = this.refs.get(`${repo}#${pull.base}`) ?? "";
    const head = this.commits.get(this.refs.get(`${repo}#${pull.head}`) ?? "");
    const tree = head?.tree ?? this.commits.get(base)?.tree ?? this.storeTree(new Map());
    const method = String(body.merge_method ?? "merge") as "merge" | "squash" | "rebase";
    const parents = method === "merge" ? [base, this.refs.get(`${repo}#${pull.head}`) ?? ""] : [base];
    const sha = this.storeCommit({ tree, parents, message: String(body.commit_message ?? ""), author: this.bot, committer: WEB_FLOW, signer: "web-flow" });
    this.refs.set(`${repo}#${pull.base}`, sha);
    pull.state = "closed";
    pull.merged = { sha, by: this.bot.name, method };
    this.merges.push({ number, sha, method: String(body.merge_method), title: body.commit_title === undefined ? `${pull.title} (#${number})` : String(body.commit_title), message: String(body.commit_message) });
    const lost = this.lostMergeAnswers.shift();
    if (lost) throw new Refusal(lost, "Server Error");
    return [200, { sha, merged: true, message: "Pull Request successfully merged" }];
  }

  private issueView(repo: string, number: number) {
    const issue = this.issues.find((i) => i.repo === repo && i.number === number);
    const pull = this.pulls.find((p) => p.repo === repo && p.number === number);
    if (issue) return this.issueJson(issue);
    if (pull) return { number, title: pull.title, body: pull.body, state: pull.state, labels: [], pull_request: { url: `https://api.github.com/repos/${repo}/pulls/${number}` } };
    throw new Refusal(404, "Not Found");
  }

  private issueJson(issue: FakeIssue) {
    const pr = issue.pr ? { pull_request: { url: `https://api.github.com/repos/${issue.repo}/pulls/${issue.number}` } } : {};
    return { number: issue.number, title: issue.title, body: issue.body, state: issue.state, labels: issue.labels.map((name) => ({ name })), ...pr };
  }

  /** Newest first, as GitHub sorts by default; `labels` lists labels an issue must all carry. */
  private listIssues(repo: string, query: URLSearchParams) {
    const labels = query.get("labels")?.split(",") ?? [];
    const state = query.get("state") ?? "open";
    return this.issues
      .filter((i) => i.repo === repo && (state === "all" || i.state === state) && labels.every((l) => i.labels.includes(l)))
      .sort((a, b) => b.number - a.number)
      .slice(0, Number(query.get("per_page") ?? 30))
      .map((i) => this.issueJson(i));
  }

  private commentJson(c: FakeComment) {
    const author = c.author ?? (c.type === "Bot" ? { id: 9000001, login: this.bot.name, association: "NONE" } : { id: 1234, login: "a-reviewer", association: "COLLABORATOR" });
    const created = (c.createdAt ?? c.updatedAt ?? new Date(0)).toISOString();
    return { id: c.id, body: c.body, user: { id: author.id, login: author.login, type: c.type }, author_association: author.association, created_at: created, updated_at: (c.updatedAt ?? c.createdAt ?? new Date(0)).toISOString() };
  }

  /** Label events and comments, oldest first. */
  private timeline(repo: string, number: number, query: URLSearchParams) {
    const labeled = this.labelEvents
      .filter((e) => e.repo === repo && e.number === number)
      .map((e) => ({ at: e.at.getTime(), item: { event: "labeled", created_at: e.at.toISOString(), actor: { ...e.actor, type: e.bot ? "Bot" : "User" }, label: { name: e.label } } }));
    const commented = this.comments.filter((c) => c.number === number).map((c) => ({ at: (c.createdAt ?? c.updatedAt ?? new Date(0)).getTime(), item: { event: "commented", ...this.commentJson(c) } }));
    return [...labeled, ...commented]
      .sort((a, b) => a.at - b.at)
      .slice(...pageOf(query))
      .map((e) => e.item);
  }

  private labelExists(repo: string, name: string) {
    return (this.repoLabels.get(repo) ?? []).some((l) => l.name === name) || this.issues.some((i) => i.repo === repo && i.labels.includes(name));
  }

  /** GitHub creates a label it does not know when one is added to an issue. The App's own adds show on the timeline as its bot. */
  private issueWrite(method: string, repo: string, rest: string, body: Record<string, unknown>): [number, unknown] {
    const created = (label: FakeLabel) => this.repoLabels.set(repo, [...(this.repoLabels.get(repo) ?? []), label]);
    if (method === "POST" && rest === "labels") {
      const label: FakeLabel = { name: String(body.name), color: String(body.color), description: String(body.description ?? "") };
      if (this.labelExists(repo, label.name)) throw new Refusal(422, "Validation Failed", [{ resource: "Label", code: "already_exists", field: "name" }]);
      created(label);
      return [201, label];
    }
    const [, number = "", name] = rest.match(/^issues\/(\d+)(?:\/labels(?:\/(.+))?)?$/) ?? [];
    const issue = this.issues.find((i) => i.repo === repo && i.number === Number(number));
    if (!issue) throw new Refusal(404, "Not Found");
    const labels = (): [number, unknown] => [200, issue.labels.map((l) => ({ name: l }))];
    if (method === "POST" && rest.endsWith("/labels")) {
      for (const label of (body.labels ?? []) as string[]) {
        if (issue.labels.includes(label)) continue;
        if (!this.labelExists(repo, label)) created({ name: label, color: "ededed", description: "" });
        issue.labels.push(label);
        this.labelEvents.push({ repo, number: issue.number, label, actor: { id: 9000001, login: this.bot.name }, at: new Date(this.now()), bot: true });
      }
      return labels();
    }
    if (method === "DELETE" && name !== undefined) {
      if (!issue.labels.includes(name)) throw new Refusal(404, "Label does not exist");
      issue.labels = issue.labels.filter((l) => l !== name);
      return labels();
    }
    if (method === "PATCH" && rest === `issues/${number}`) {
      if (body.state === "open" || body.state === "closed") {
        issue.state = body.state;
        issue.stateReason = body.state === "closed" ? String(body.state_reason ?? "completed") : "reopened";
      }
      return [200, this.issueJson(issue)];
    }
    throw new Refusal(404, `no route for ${method} ${rest}`);
  }

  /** GitHub takes issues permission on an issue's conversation and pull_requests on a pull request's. */
  private commentsRoute(method: string, repo: string, rest: string, query: URLSearchParams, body: Record<string, unknown>, authorization: string): [number, unknown] {
    const listed = rest.match(/^issues\/(\d+)\/comments$/);
    const edited = rest.match(/^issues\/comments\/(\d+)$/);
    const target = edited ? this.comments.find((c) => c.id === Number(edited[1])) : undefined;
    const thread = listed ? Number(listed[1]) : target?.number;
    const onIssue = this.issues.some((i) => i.repo === repo && i.number === thread);
    this.authorize(authorization, repo, onIssue ? "issues" : "pull_requests", method === "GET" ? "read" : "write");
    const view = (c: FakeComment) => this.commentJson(c);
    if (listed && method === "GET") {
      const since = query.has("since") ? new Date(query.get("since") ?? "") : null;
      const updated = (c: FakeComment) => !since || !c.updatedAt || c.updatedAt >= since;
      return [200, this.comments.filter((c) => c.number === thread && updated(c)).slice(...pageOf(query)).map(view)];
    }
    if (listed && method === "POST") {
      const at = new Date(this.now());
      const comment: FakeComment = { id: 7000 + this.comments.length, number: Number(listed[1]), body: String(body.body), type: "Bot", createdAt: at, updatedAt: at };
      this.comments.push(comment);
      return [201, view(comment)];
    }
    if (!target || method !== "PATCH") throw new Refusal(404, "Not Found");
    if (target.type !== "Bot") throw new Refusal(403, "Resource not accessible by integration");
    target.body = String(body.body);
    target.updatedAt = new Date();
    return [200, view(target)];
  }

  private graphql(body: Record<string, unknown>, authorization: string): [number, unknown] {
    const operation = String(body.operationName);
    const variables = (body.variables ?? {}) as Record<string, unknown>;
    this.graphqlOps.push(operation);
    const refused = (type: string, message: string): [number, unknown] => [200, { data: null, errors: [{ type, message }] }];
    const granted = (repo: string, needs: [string, Level][]) => {
      for (const [permission, level] of needs) {
        try {
          this.authorize(authorization, repo, permission, level);
        } catch (error) {
          if (error instanceof Refusal && error.status === 401) throw error;
          return false;
        }
      }
      return true;
    };
    if (operation === "RevertTarget") {
      const repo = `${String(variables.owner)}/${String(variables.name)}`;
      if (!granted(repo, [["pull_requests", "read"]])) return refused("FORBIDDEN", "Resource not accessible by integration");
      const pull = this.pulls.find((p) => p.repo === repo && p.number === Number(variables.number));
      if (!pull) return refused("NOT_FOUND", `Could not resolve to a PullRequest with the number of ${String(variables.number)}.`);
      const headMessage = this.commits.get(this.headOf(pull.number))?.message ?? "a commit";
      const headDate = "2026-11-24T00:00:00Z";
      const merged = pull.merged;
      const keepsMessage = merged?.method === "rebase" || (merged?.method === "squash" && this.squashKeepsHeadMessage);
      const message = merged?.method === "merge" ? `Merge pull request #${pull.number}` : keepsMessage ? headMessage : `${pull.title} (#${pull.number})`;
      const authoredDate = merged?.method === "rebase" ? headDate : "2026-11-25T00:00:00Z";
      return [
        200,
        {
          data: {
            repository: {
              mergeCommitAllowed: this.mergeMethods.merge,
              squashMergeAllowed: this.mergeMethods.squash,
              rebaseMergeAllowed: this.mergeMethods.rebase,
              pullRequest: {
                id: `PR_${Buffer.from(`${repo}#${pull.number}`).toString("base64url")}`,
                number: pull.number,
                title: pull.title,
                merged: merged !== null,
                mergeCommit: merged ? { oid: merged.sha, message, authoredDate, parents: { totalCount: merged.method === "merge" ? 2 : 1 } } : null,
                commits: { nodes: [{ commit: { message: headMessage, authoredDate: headDate } }] },
              },
            },
          },
        },
      ];
    }
    if (operation === "RevertPull") {
      const input = variables.input as { pullRequestId: string; title?: string; body?: string };
      const [repo = "", number = ""] = Buffer.from(input.pullRequestId.replace(/^PR_/, ""), "base64url").toString().split("#");
      const original = this.pulls.find((p) => p.repo === repo && p.number === Number(number));
      if (!original) return refused("NOT_FOUND", `Could not resolve to a node with the global id of '${input.pullRequestId}'`);
      if (!granted(repo, [["contents", "write"], ["pull_requests", "write"]])) return refused("FORBIDDEN", "Resource not accessible by integration");
      if (this.revertRefusal) return refused(this.revertRefusal.type, this.revertRefusal.message);
      if (!original.merged) return refused("UNPROCESSABLE", "Pull request must be merged to be reverted");
      const head = `revert-${original.number}-${original.head}`;
      const merge = this.commits.get(original.merged.sha);
      const main = this.refs.get(`${repo}#${original.base}`) ?? "";
      const restored = this.commits.get(merge?.parents[0] ?? "")?.tree ?? this.commits.get(main)?.tree ?? this.storeTree(new Map());
      this.refs.set(`${repo}#${head}`, this.storeCommit({ tree: restored, parents: [main], message: `Revert "${original.title}"`, author: this.bot, committer: WEB_FLOW, signer: "web-flow" }));
      const pull: Pull = { repo, number: this.pulls.length + 1, head, base: original.base, title: input.title ?? `Revert "${original.title}"`, body: input.body ?? "", state: "open", merged: null, draft: false, mergeable: true, author: this.bot.name };
      this.pulls.push(pull);
      this.files.set(pull.number, (this.files.get(original.number) ?? []).map((f) => ({ filename: f.filename, status: REVERTED_STATUS[f.status ?? "modified"] ?? "modified", additions: f.deletions, deletions: f.additions })));
      return [200, { data: { revertPullRequest: { revertPullRequest: { number: pull.number, url: `https://github.com/${repo}/pull/${pull.number}`, headRefName: head, headRefOid: this.refs.get(`${repo}#${head}`) ?? "" } } } }];
    }
    return refused("UNKNOWN", `the fake has no GraphQL operation ${operation}`);
  }

  private convert(code: string): [number, unknown] {
    const registration = this.manifestCodes.get(code);
    if (!registration) throw new Refusal(404, "Not Found");
    this.manifestCodes.delete(code);
    return [201, registration];
  }

  private verifyJwt(authorization: string) {
    const [header, payload, signature] = authorization.replace(/^Bearer /, "").split(".");
    if (!header || !payload || !signature) throw new Refusal(401, "A JSON web token could not be decoded");
    const valid = createVerify("RSA-SHA256").update(`${header}.${payload}`).verify(this.publicKey, signature, "base64url");
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString()) as { iss?: string; exp?: number; iat?: number };
    const now = this.now() / 1000;
    if (!valid || claims.iss !== this.appId || (claims.exp ?? 0) < now || (claims.exp ?? 0) - (claims.iat ?? 0) > 600) {
      throw new Refusal(401, "'Expiration time' claim ('exp') is invalid or the signature does not match");
    }
  }

  private mint(installation: number, body: Record<string, unknown>, authorization: string): [number, unknown] {
    this.verifyJwt(authorization);
    if (this.suspended.has(installation)) throw new Refusal(403, "This installation has been suspended");
    const held = this.granted(installation);
    const permissions = (body.permissions ?? held) as Permissions;
    for (const [name, level] of Object.entries(permissions)) {
      if (!allows(held[name], level)) throw new Refusal(422, "The permissions requested are not granted to this installation.");
    }
    const repositories = (body.repositories ?? "all") as string[] | "all";
    const token: Token = { installation, repositories, permissions: { ...permissions, metadata: "read" } };
    const value = `ghs_fake${this.tokens.size}`;
    this.tokens.set(value, token);
    this.minted.push(token);
    return [201, { token: value, expires_at: new Date(this.now() + 3_600_000).toISOString(), permissions: token.permissions }];
  }

  private reaches(token: Token, repo: string) {
    const name = repo.slice(repo.indexOf("/") + 1);
    return this.installations.get(repo) === token.installation && (token.repositories === "all" || token.repositories.includes(name));
  }

  private installationRepositories(params: URLSearchParams, authorization: string): [number, unknown] {
    const token = this.tokens.get(authorization.replace(/^token /, ""));
    if (!token) throw new Refusal(401, "Bad credentials");
    const reached = [...this.installations.keys()].filter((repo) => this.reaches(token, repo)).sort();
    const perPage = Number(params.get("per_page") ?? 30);
    const page = Number(params.get("page") ?? 1);
    const repositories = reached.slice((page - 1) * perPage, page * perPage).map((full_name) => ({ full_name, name: full_name.split("/")[1], private: this.privateRepos.has(full_name), default_branch: this.defaultBranches.get(full_name) ?? "main" }));
    return [200, { total_count: reached.length, repository_selection: token.repositories === "all" ? "all" : "selected", repositories }];
  }

  private authorize(authorization: string, repo: string, permission: string, level: Level) {
    const token = this.tokens.get(authorization.replace(/^token /, ""));
    if (!token) throw new Refusal(401, "Bad credentials");
    if (!this.reaches(token, repo)) throw new Refusal(404, "Not Found");
    if (!allows(token.permissions[permission], level)) throw new Refusal(403, "Resource not accessible by integration");
    return token;
  }

  private guardWorkflows(token: Token, sha: string) {
    if (allows(token.permissions.workflows, "write")) return;
    const commit = this.commits.get(sha);
    const after = this.trees.get(commit?.tree ?? "") ?? new Map<string, Entry>();
    const before = this.trees.get(this.commits.get(commit?.parents[0] ?? "")?.tree ?? "") ?? new Map<string, Entry>();
    const changed = [...new Set([...after.keys(), ...before.keys()])].filter((path) => after.get(path)?.sha !== before.get(path)?.sha || after.get(path)?.mode !== before.get(path)?.mode);
    const workflow = changed.find((path) => path.startsWith(".github/workflows/"));
    if (workflow) throw new Refusal(422, `refusing to allow a GitHub App to create or update workflow \`${workflow}\` without \`workflows\` permission`);
  }

  private git(method: string, repo: string, rest: string, body: Record<string, unknown>, token: Token): [number, unknown] {
    if (method === "POST" && rest === "blobs") {
      const bytes = Buffer.from(String(body.content), body.encoding === "base64" ? "base64" : "utf8");
      const sha = gitBlobSha(bytes);
      this.blobs.set(sha, bytes);
      return [201, { sha }];
    }
    if (method === "POST" && rest === "trees") {
      const base = body.base_tree === undefined ? new Map<string, Entry>() : this.trees.get(String(body.base_tree));
      if (!base) throw new Refusal(422, "base_tree is not a tree");
      const tree = new Map(base);
      for (const entry of body.tree as ({ path: string; mode: string } & ({ sha: string | null } | { content: string }))[]) {
        if ("content" in entry) tree.set(entry.path, this.storeFile({ mode: entry.mode as "100644", content: entry.content }));
        else if (entry.sha === null) tree.delete(entry.path);
        else if (!this.blobs.has(entry.sha)) throw new Refusal(422, `blob ${entry.sha} does not exist`);
        else tree.set(entry.path, { mode: entry.mode, sha: entry.sha });
      }
      return [201, { sha: this.storeTree(tree) }];
    }
    if (method === "POST" && rest === "commits") {
      const custom = body.author !== undefined || body.committer !== undefined || body.signature !== undefined;
      const author = (body.author as Person | undefined) ?? this.bot;
      const commit: Commit = {
        tree: String(body.tree),
        parents: body.parents as string[],
        message: String(body.message),
        author,
        committer: (body.committer as Person | undefined) ?? (custom ? author : WEB_FLOW),
        signer: custom ? null : "web-flow",
      };
      if (!this.trees.has(commit.tree) || commit.parents.some((parent) => !this.commits.has(parent))) throw new Refusal(422, "tree or parent missing");
      return [201, { sha: this.storeCommit(commit) }];
    }
    if (method === "GET" && rest.startsWith("trees/")) {
      const sha = rest.slice("trees/".length);
      // GitHub takes a commit sha for the tree too.
      const tree = this.trees.get(sha) ?? this.trees.get(this.commits.get(sha)?.tree ?? "");
      if (!tree) throw new Refusal(404, "Not Found");
      const entries = [...tree].map(([path, entry]) => ({ path, mode: entry.mode, type: "blob", sha: entry.sha }));
      return [200, { sha, tree: entries.slice(0, this.treeListingLimit), truncated: entries.length > this.treeListingLimit }];
    }
    if (method === "GET" && rest.startsWith("blobs/")) {
      const sha = rest.slice("blobs/".length);
      const bytes = this.blobs.get(sha);
      if (!bytes) throw new Refusal(404, "Not Found");
      // GitHub wraps the base64 at 60 characters.
      return [200, { sha, size: bytes.length, content: (bytes.toString("base64").match(/.{1,60}/g) ?? []).join("\n"), encoding: "base64" }];
    }
    if (method === "GET" && rest.startsWith("commits/")) {
      const sha = rest.slice("commits/".length);
      const commit = this.commits.get(sha);
      if (!commit) throw new Refusal(404, "Not Found");
      return [
        200,
        {
          sha,
          tree: { sha: commit.tree },
          message: commit.message,
          author: { date: "2026-11-24T00:00:00Z", ...commit.author },
          committer: { date: "2026-11-24T00:00:00Z", ...commit.committer },
          parents: commit.parents.map((parent) => ({ sha: parent })),
          verification: commit.signer
            ? { verified: true, reason: "valid", signature: "-----BEGIN PGP SIGNATURE-----\n…\n-----END PGP SIGNATURE-----", payload: commit.message, verified_at: "2026-11-24T00:00:00Z" }
            : { verified: false, reason: "unsigned", signature: null, payload: null, verified_at: null },
        },
      ];
    }
    if (method === "GET" && rest.startsWith("ref/heads/")) {
      const branch = rest.slice("ref/heads/".length);
      const sha = this.refs.get(`${repo}#${branch}`);
      if (!sha) throw new Refusal(404, "Not Found");
      return [200, { ref: `refs/heads/${branch}`, object: { sha, type: "commit" } }];
    }
    const other = rest.match(/^refs?\/((?!heads\/).+)$/);
    if (other) return this.nonBranchRef(method, repo, `refs/${other[1]}`, body);
    if (method === "POST" && rest === "refs" && !String(body.ref).startsWith("refs/heads/")) return this.nonBranchRef(method, repo, String(body.ref), body);
    if (method === "POST" && rest === "refs") {
      const branch = String(body.ref).replace(/^refs\/heads\//, "");
      if (this.refs.has(`${repo}#${branch}`)) throw new Refusal(422, "Reference already exists");
      this.guardWorkflows(token, String(body.sha));
      this.refs.set(`${repo}#${branch}`, String(body.sha));
      return [201, { ref: body.ref, object: { sha: body.sha, type: "commit" } }];
    }
    if (method === "PATCH" && rest.startsWith("refs/heads/")) {
      const branch = rest.slice("refs/heads/".length);
      const key = `${repo}#${branch}`;
      const current = this.refs.get(key);
      if (!current) throw new Refusal(422, "Reference does not exist");
      if (body.force !== true && !this.descends(String(body.sha), current)) throw new Refusal(422, "Update is not a fast forward");
      this.guardWorkflows(token, String(body.sha));
      this.refs.set(key, String(body.sha));
      return [200, { ref: `refs/heads/${branch}`, object: { sha: body.sha, type: "commit" } }];
    }
    throw new Refusal(404, `no git route for ${method} ${rest}`);
  }

  private nonBranchRef(method: string, repo: string, ref: string, body: Record<string, unknown>): [number, unknown] {
    const key = `${repo}#${ref}`;
    const current = this.refs.get(key);
    const answer = (sha: string) => ({ ref, object: { sha, type: "commit" } });
    if (method === "GET") {
      if (!current) throw new Refusal(404, "Not Found");
      return [200, answer(current)];
    }
    const failure = this.nonBranchRefWriteFailures.shift();
    if (failure) throw new Refusal(failure, "Server Error");
    const sha = String(body.sha);
    if (this.forbiddenRefPrefixes.some((prefix) => ref.startsWith(prefix))) throw new Refusal(422, "Repository rule violations found");
    if (!this.commits.has(sha)) throw new Refusal(422, "Object does not exist");
    if (method === "POST") {
      if (current) throw new Refusal(422, "Reference already exists");
      this.refs.set(key, sha);
      return [201, answer(sha)];
    }
    throw new Refusal(404, `no git route for ${method} ${ref}`);
  }

  private descends(sha: string, ancestor: string): boolean {
    if (sha === ancestor) return true;
    return (this.commits.get(sha)?.parents ?? []).some((parent) => this.descends(parent, ancestor));
  }

  /** GET /repos/{repo}/contents/{path}: `ref` is a branch or a commit sha, and main when absent. */
  private contents(repo: string, path: string, ref: string | null): [number, unknown] {
    const commit = this.refs.get(`${repo}#${ref ?? "main"}`) ?? (ref && this.commits.has(ref) ? ref : null);
    if (!commit) throw new Refusal(404, `No commit found for the ref ${ref}`);
    const entry = this.trees.get(this.commits.get(commit)?.tree ?? "")?.get(path);
    if (!entry) throw new Refusal(404, "Not Found");
    const bytes = this.blobs.get(entry.sha) ?? Buffer.alloc(0);
    // GitHub wraps the base64 at 60 characters.
    const content = (bytes.toString("base64").match(/.{1,60}/g) ?? []).join("\n");
    return [200, { type: "file", encoding: "base64", path, name: path.slice(path.lastIndexOf("/") + 1), sha: entry.sha, size: bytes.length, content }];
  }

  private reads(repo: string, rest: string, query: URLSearchParams, authorization: string): [number, unknown] {
    const parts = rest.split("/");
    const pullOf = (n: string) => {
      const pull = this.pulls.find((p) => p.repo === repo && p.number === Number(n));
      if (!pull) throw new Refusal(404, "Not Found");
      return pull;
    };
    if (parts[0] === "contents") {
      this.authorize(authorization, repo, "contents", "read");
      return this.contents(repo, parts.slice(1).join("/"), query.get("ref"));
    }
    if (parts[0] === "pulls" && parts.length === 2) {
      this.authorize(authorization, repo, "pull_requests", "read");
      return [200, this.pullView(pullOf(parts[1] ?? ""))];
    }
    if (parts[0] === "pulls" && parts[2] === "reviews" && parts[4] === "comments") {
      this.authorize(authorization, repo, "pull_requests", "read");
      pullOf(parts[1] ?? "");
      return [200, (this.reviewComments.get(Number(parts[3])) ?? []).map((c) => ({ path: c.path, line: c.line, original_line: c.line, body: c.body }))];
    }
    if (parts[0] === "pulls" && parts[2] === "reviews") {
      this.authorize(authorization, repo, "pull_requests", "read");
      const reviews = this.reviews.get(pullOf(parts[1] ?? "").number) ?? [];
      return [200, reviews.map((r) => ({ id: r.id, user: { login: r.login, type: r.type }, state: r.state, body: r.body, submitted_at: r.submittedAt }))];
    }
    if (parts[0] === "pulls" && parts[2] === "files") {
      this.authorize(authorization, repo, "pull_requests", "read");
      const perPage = Number(query.get("per_page") ?? 30);
      const page = Number(query.get("page") ?? 1);
      return [200, (this.files.get(pullOf(parts[1] ?? "").number) ?? []).slice((page - 1) * perPage, page * perPage).map((f) => ({ status: "modified", ...f }))];
    }
    if (parts[0] === "commits" && parts[2] === "check-runs") {
      this.authorize(authorization, repo, "checks", "read");
      const runs = this.checkRuns.get(parts[1] ?? "") ?? [];
      const output = (r: FakeCheckRun) => ({ title: r.output?.title ?? null, summary: r.output?.summary ?? null, text: r.output?.text ?? null, annotations_count: annotationsOf(r).length });
      return [
        200,
        { total_count: runs.length, check_runs: runs.map((r) => ({ id: r.id, name: r.name, status: r.status, conclusion: r.conclusion, app: { slug: r.app }, check_suite: { id: r.suite ?? 1 }, details_url: `https://ci.example/${r.id}`, output: output(r) })) },
      ];
    }
    if (parts[0] === "commits" && parts[2] === "status") {
      this.authorize(authorization, repo, "statuses", "read");
      const statuses = this.statuses.get(parts[1] ?? "") ?? [];
      const state = statuses.some((s) => s.state === "failure" || s.state === "error") ? "failure" : statuses.every((s) => s.state === "success") && statuses.length > 0 ? "success" : "pending";
      return [200, { state, total_count: statuses.length, statuses }];
    }
    if (parts[0] === "check-runs" && parts[2] === "annotations") {
      this.authorize(authorization, repo, "checks", "read");
      const run = [...this.checkRuns.values()].flat().find((r) => r.id === Number(parts[1]));
      if (!run) throw new Refusal(404, "Not Found");
      return [200, annotationsOf(run).map((a) => ({ path: a.path, start_line: a.line, end_line: a.line, annotation_level: "failure", message: a.message, title: null }))];
    }
    if (parts[0] === "actions" && parts[1] === "runs" && parts.length === 2) {
      this.authorize(authorization, repo, "actions", "read");
      const runs = this.workflowRuns.get(query.get("head_sha") ?? "") ?? [];
      return [200, { total_count: runs.length, workflow_runs: runs.map((r) => ({ check_suite_id: r.suite, workflow_id: r.workflow, event: r.event, head_branch: r.branch })) }];
    }
    if (parts[0] === "actions" && parts[1] === "jobs" && parts[3] === "logs") {
      this.authorize(authorization, repo, "actions", "read");
      const log = this.jobLogs.get(Number(parts[2]));
      if (log === undefined) throw new Refusal(404, "Not Found");
      return [200, new RawText(log)];
    }
    if (parts[0] === "collaborators" && parts[2] === "permission" && parts.length === 3) {
      this.authorize(authorization, repo, "metadata", "read");
      const login = parts[1] ?? "";
      const role = this.collaborators.get(`${repo}#${login}`);
      return [200, { permission: role ? BASE_PERMISSION[role] : "read", role_name: role ?? "read", user: { login } }];
    }
    if (parts[0] === "branches" && parts.length >= 2) {
      this.authorize(authorization, repo, "contents", "read");
      if (this.branchRefusal) throw new Refusal(this.branchRefusal.status, this.branchRefusal.message);
      const branch = decodeURIComponent(parts.slice(1).join("/"));
      const sha = this.refs.get(`${repo}#${branch}`);
      if (!sha) throw new Refusal(404, "Branch not found");
      const required = this.protection
        ? { enforcement_level: "everyone", contexts: [...this.protection.contexts, ...this.protection.checks], checks: [...this.protection.contexts.map((context) => ({ context, app_id: null })), ...this.protection.checks.map((context) => ({ context, app_id: 15368 }))] }
        : { enforcement_level: "off", contexts: [], checks: [] };
      return [200, { name: branch, commit: { sha }, protected: this.protection !== null, protection: { enabled: this.protection !== null, required_status_checks: required } }];
    }
    if (parts[0] === "rules" && parts[1] === "branches") {
      this.authorize(authorization, repo, "metadata", "read");
      if ("refused" in this.rules) throw new Refusal(403, this.rules.refused);
      return [200, this.rules.required.map((context) => ({ type: "required_status_checks", parameters: { required_status_checks: [{ context }] } }))];
    }
    throw new Refusal(404, `no route for GET ${rest}`);
  }

  private pullView(pull: Pull) {
    return {
      number: pull.number,
      html_url: `https://github.com/${pull.repo}/pull/${pull.number}`,
      title: pull.title,
      state: pull.state,
      draft: pull.draft,
      merged: pull.merged !== null,
      merge_commit_sha: pull.merged?.sha ?? null,
      merged_by: pull.merged ? { login: pull.merged.by, type: "User" } : null,
      mergeable: pull.state === "open" ? pull.mergeable : null,
      user: { login: pull.author, type: "Bot" },
      changed_files: this.files.get(pull.number)?.length ?? 0,
      head: { sha: this.refs.get(`${pull.repo}#${pull.head}`) ?? "", ref: pull.head },
      base: { ref: pull.base },
    };
  }

  private pullsRoute(method: string, repo: string, query: URLSearchParams, body: Record<string, unknown>): [number, unknown] {
    const view = (pull: Pull) => ({ number: pull.number, html_url: `https://github.com/${repo}/pull/${pull.number}`, title: pull.title, body: pull.body, state: pull.state, head: { ref: pull.head, sha: this.refs.get(`${repo}#${pull.head}`) ?? "" }, user: { login: pull.author } });
    if (method === "GET") {
      const head = query.get("head")?.split(":")[1];
      const base = query.get("base");
      const state = query.get("state") ?? "open";
      const listed = this.pulls.filter((p) => p.repo === repo && (!head || p.head === head) && (!base || p.base === base) && (state === "all" || p.state === state));
      if (query.get("direction") === "desc") listed.reverse();
      return [200, listed.slice(0, Number(query.get("per_page") ?? 30)).map(view)];
    }
    const head = String(body.head);
    if (String(body.title).trim() === "") throw new Refusal(422, "title can't be blank");
    if (String(body.title).length > 256) throw new Refusal(422, "title is too long (maximum is 256 characters)");
    if (String(body.body).length > 65_536) throw new Refusal(422, "body is too long (maximum is 65536 characters)");
    if (!this.refs.has(`${repo}#${head}`)) throw new Refusal(422, "head does not exist");
    if (this.pulls.some((p) => p.repo === repo && p.head === head && p.state === "open")) throw new Refusal(422, "A pull request already exists");
    const pull: Pull = {
      repo,
      number: this.pulls.length + 1,
      head,
      base: String(body.base),
      title: String(body.title),
      body: String(body.body),
      state: "open",
      merged: null,
      draft: false,
      mergeable: true,
      author: this.bot.name,
    };
    this.pulls.push(pull);
    return [201, view(pull)];
  }
}
