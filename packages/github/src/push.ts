// Adapted from render-examples/software-factory (MIT, © 2026 Render Services, Inc.), app/github/git-data.ts and app/changeset/index.ts@21ce196
import type { RepoFullName } from "@factory/core";
import { createHash } from "node:crypto";
import { z } from "zod";
import { blobSha, type ChangedFile, type ChangeSet, changeSetDigest, gitHubPaths } from "./changes";
import { type Fetch, GitHubError, GitSha, gitHubCall, type RetryPolicy, repoPath } from "./http";

export const FactoryBranch = z
  .string()
  .regex(/^factory\/[A-Za-z0-9][A-Za-z0-9._-]{0,180}$/, "expected factory/<key>")
  .refine((branch) => !branch.includes("..") && !branch.endsWith(".") && !branch.endsWith(".lock"), "not a valid branch name");

export const DIGEST_TRAILER = "Factory-Changes";
const trailerOf = (message: string) => new RegExp(`\n\n${DIGEST_TRAILER}: ([0-9a-f]{64})\n?$`).exec(message)?.[1];

const Person = z.object({ name: z.string(), email: z.string() });
type Person = z.infer<typeof Person>;
const Commit = z.object({
  sha: GitSha,
  tree: z.object({ sha: GitSha }),
  parents: z.array(z.object({ sha: GitSha })),
  message: z.string(),
  author: Person,
  committer: Person,
  verification: z.object({ verified: z.boolean(), reason: z.string() }),
});
type Commit = z.infer<typeof Commit>;

const Ref = z.object({ ref: z.string(), object: z.object({ sha: GitSha, type: z.string() }) });
const Created = z.object({ sha: GitSha });
const Tree = z.object({ tree: z.array(z.object({ path: z.string(), mode: z.string(), type: z.string(), sha: GitSha })), truncated: z.boolean() });

const BLOB_UPLOADS = 8;
const INLINE_MAX_BYTES = 128 * 1024;
const TREE_BATCH_BYTES = 4 * 1024 * 1024;
/** GitHub allows about 500 content-creating requests an hour; a push keeps well under it, retries included. */
export const MAX_BLOB_UPLOADS = 200;

/**
 * GitHub signs a commit an App makes through the API with no custom author, committer or signature,
 * with the App's bot as author and GitHub (`web-flow`) as committer. Nobody else can get a valid
 * signature for the bot's noreply address, so a verified commit by that address was made by this App.
 */
function madeByApp(commit: Commit, botLogin: string): boolean {
  const isBot = ({ name, email }: Person) => name === botLogin && /^\d+\+/.test(email) && email.slice(email.indexOf("+") + 1) === `${botLogin}@users.noreply.github.com`;
  const isGitHub = ({ name, email }: Person) => name === "GitHub" && email === "noreply@github.com";
  return commit.verification.verified && commit.verification.reason === "valid" && isBot(commit.author) && (isGitHub(commit.committer) || isBot(commit.committer));
}

export interface BranchHeads {
  baseOfOwned: ReadonlyMap<string, string>;
  bases: readonly string[];
  /** Records a new commit as the attempt's own before the branch moves to it. */
  record: (sha: string) => Promise<void>;
}

/** A value known only by its hash: `prefix` finds candidates, and a candidate of `bytes` UTF-8 bytes whose sha256 is `sha256` is the value. */
export type SecretFingerprint = { prefix: string; bytes: number; sha256: string };

/** A value the factory holds, the shape of a family of them, such as every turn's model token, or a value it no longer holds. */
export type Secret = { name: string; value: string } | { name: string; pattern: RegExp } | { name: string; fingerprint: SecretFingerprint };

export interface PushInput {
  repo: RepoFullName;
  baseSha: string;
  branch: string;
  title: string;
  changes: ChangeSet;
  heads: BranchHeads;
  botLogin: () => Promise<string>;
  retry?: RetryPolicy;
}

export type PushRefusal = "empty" | "truncated" | "github_files" | "unresolved_markers" | "secret_in_changes" | "head_unknown" | "base_changes_workflows";
export type Refused = { kind: "refused"; reason: PushRefusal; detail: string };
export type PushResult = { kind: "pushed"; headSha: string; commit: "created" | "unchanged" } | Refused;

const SECRET_MIN = 8;

export function refusalOf(changes: ChangeSet, text: readonly string[], secrets: readonly Secret[]): Refused | null {
  if (changes.truncated) return { kind: "refused", reason: "truncated", detail: "the change set passed its limits, so pushing it would drop files" };
  if (changes.files.length === 0) return { kind: "refused", reason: "empty", detail: `nothing differs from ${changes.baseSha}` };
  const leaks = secretsIn(changes, text, secrets);
  if (leaks.length > 0) return { kind: "refused", reason: "secret_in_changes", detail: leaks.join("; ") };
  const github = gitHubPaths(changes);
  if (github.length > 0) return { kind: "refused", reason: "github_files", detail: `Files under .github: ${github.join(", ")}` };
  const marked = changes.markers;
  if (marked.length > 0) return { kind: "refused", reason: "unresolved_markers", detail: `Conflict markers in ${marked.slice(0, 20).join(", ")}` };
  return null;
}


function secretsIn(changes: ChangeSet, text: readonly string[], secrets: readonly Secret[]): string[] {
  const leaks: string[] = [];
  for (const secret of secrets) {
    const find = secretFinder(secret);
    const tag = `<${secret.name}>`;
    const where = [
      ...(text.some(find.inText) ? ["the PR title or body"] : []),
      ...changes.files.filter((file) => find.inText(file.path) || (!("deleted" in file) && find.inBytes(Buffer.from(file.contentBase64, "base64")))).map((file) => find.redact(file.path, tag)),
    ];
    if (where.length > 0) leaks.push(`${secret.name} appears in ${where.join(", ")}`);
  }
  return leaks;
}

export function secretFinder(secret: Secret) {
  if ("pattern" in secret) {
    const one = new RegExp(secret.pattern.source, secret.pattern.flags.replace("g", ""));
    const every = new RegExp(secret.pattern.source, `${one.flags}g`);
    return { inText: (t: string) => one.test(t), inBytes: (b: Buffer) => one.test(b.toString("latin1")), redact: (t: string, tag: string) => t.replace(every, tag) };
  }
  if ("fingerprint" in secret) return fingerprintFinder(secret.name, secret.fingerprint);
  const { name, value } = secret;
  if (value.length < SECRET_MIN) throw new Error(`secret ${name} is shorter than ${SECRET_MIN} characters, too short to scan for`);
  const bytes = Buffer.from(value);
  return { inText: (t: string) => t.includes(value), inBytes: (b: Buffer) => b.includes(bytes), redact: (t: string, tag: string) => t.replaceAll(value, tag) };
}

function fingerprintFinder(name: string, { prefix, bytes, sha256 }: SecretFingerprint) {
  const head = Buffer.from(prefix);
  if (bytes < SECRET_MIN || head.length === 0 || head.length > bytes) throw new Error(`secret ${name} has a fingerprint too short to scan for`);
  const spans = (b: Buffer) => {
    const found: [number, number][] = [];
    for (let at = b.indexOf(head); at !== -1 && at + bytes <= b.length; at = b.indexOf(head, at + 1)) {
      if (createHash("sha256").update(b.subarray(at, at + bytes)).digest("hex") !== sha256) continue;
      found.push([at, at + bytes]);
      at += bytes - 1;
    }
    return found;
  };
  const redact = (t: string, tag: string) => {
    const b = Buffer.from(t);
    let out = "";
    let from = 0;
    for (const [start, end] of spans(b)) {
      out += b.subarray(from, start).toString() + tag;
      from = end;
    }
    return out + b.subarray(from).toString();
  };
  return { inText: (t: string) => spans(Buffer.from(t)).length > 0, inBytes: (b: Buffer) => spans(b).length > 0, redact };
}

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function inlineText(file: Extract<ChangedFile, { contentBase64: string }>): string | null {
  if (file.mode === "120000") return null;
  const bytes = Buffer.from(file.contentBase64, "base64");
  if (bytes.length > INLINE_MAX_BYTES || bytes.includes(0)) return null;
  try {
    const text = utf8.decode(bytes);
    return Buffer.from(text).equals(bytes) ? text : null;
  } catch {
    return null;
  }
}

type Call = <S extends z.ZodType>(method: "GET" | "POST" | "PATCH", path: string, schema: S, body?: unknown) => Promise<z.output<S>>;

export async function pushChanges(fetchFn: Fetch, token: string, input: PushInput): Promise<PushResult> {
  const { repo, branch, changes, heads } = input;

  const call: Call = (method, path, schema, body) =>
    gitHubCall(fetchFn, { method, path: `${repoPath(repo)}/git${path}`, authorization: `token ${token}`, body }, schema, input.retry);
  const ref = `heads/${branch.split("/").map(encodeURIComponent).join("/")}`;

  const bases = new Set([input.baseSha, ...heads.bases]);
  const known = new Set([...bases, ...heads.baseOfOwned.keys()]);
  const current = await readRef(call, ref, branch);
  const head = current ? await call("GET", `/commits/${current}`, Commit) : null;
  const ours = current === null || known.has(current);
  const unknown = { kind: "refused", reason: "head_unknown", detail: `refs/heads/${branch} points at ${current}, which this factory did not record` } as const;
  if (head && !ours && !(await appMadeForThisSet(head, changes, { known, baseOfOwned: heads.baseOfOwned, bases }, input.botLogin))) return unknown;
  // A head built on an older base gets a merge commit: a resolved tree on one parent would conflict again on GitHub.
  const builtOn = current === null ? undefined : heads.baseOfOwned.get(current);
  const mergesNewBase = builtOn !== undefined && builtOn !== input.baseSha;
  const parents = current === null ? [input.baseSha] : mergesNewBase ? [current, input.baseSha] : [current];

  const base = await call("GET", `/commits/${input.baseSha}`, Commit);
  if (head && mergesNewBase) {
    const workflows = await workflowsChanged(call, head.tree.sha, base.tree.sha);
    if (workflows.length > 0) return workflowsRefusal(workflows.join(", "));
  }
  const tree = await buildTree(call, changes, base.tree.sha, head?.tree.sha ?? base.tree.sha);
  if (typeof tree !== "string") return tree;
  if (head && head.tree.sha === tree && parents.length === 1) return { kind: "pushed", headSha: head.sha, commit: "unchanged" };
  if (!ours) return unknown;

  const commit = await call("POST", "/commits", Created, {
    message: `${input.title}\n\n${DIGEST_TRAILER}: ${changeSetDigest(changes)}`,
    tree,
    parents,
  });
  await heads.record(commit.sha);
  if (current) {
    try {
      await call("PATCH", `/refs/${ref}`, Ref, { sha: commit.sha, force: false });
    } catch (error) {
      // A tree listing GitHub cut short hides the change from the check above; its refusal says the same.
      if (error instanceof GitHubError && error.status === 422 && /workflow/i.test(error.message)) return workflowsRefusal(".github/workflows");
      throw error;
    }
  }
  else await call("POST", "/refs", Ref, { ref: `refs/heads/${branch}`, sha: commit.sha });
  return { kind: "pushed", headSha: commit.sha, commit: "created" };
}

async function appMadeForThisSet(
  head: Commit,
  changes: ChangeSet,
  recorded: { known: ReadonlySet<string>; baseOfOwned: ReadonlyMap<string, string>; bases: ReadonlySet<string> },
  botLogin: () => Promise<string>,
): Promise<boolean> {
  const [first, second, ...more] = head.parents.map((p) => p.sha);
  if (first === undefined || more.length > 0) return false;
  const onKnownParent = second === undefined && recorded.known.has(first);
  const mergeOfRecordedBase = second !== undefined && recorded.baseOfOwned.has(first) && recorded.bases.has(second);
  return (onKnownParent || mergeOfRecordedBase) && trailerOf(head.message) === changeSetDigest(changes) && madeByApp(head, await botLogin());
}

/**
 * The App holds no Workflows permission, so GitHub refuses a ref move whose commit changes .github/workflows against its
 * first parent, which a merge of a base branch that changed them does. Empty when a listing was cut short.
 */
async function workflowsChanged(call: Call, from: string, to: string): Promise<string[]> {
  const [before, after] = await Promise.all([from, to].map((tree) => call("GET", `/trees/${tree}?recursive=1`, Tree)));
  if (!before || !after || before.truncated || after.truncated) return [];
  const workflows = (listing: z.output<typeof Tree>) =>
    new Map(listing.tree.filter((e) => e.type === "blob" && e.path.startsWith(".github/workflows/")).map((e) => [e.path, `${e.mode} ${e.sha}`]));
  const [a, b] = [workflows(before), workflows(after)];
  return [...new Set([...a.keys(), ...b.keys()])].filter((path) => a.get(path) !== b.get(path)).sort();
}

const workflowsRefusal = (paths: string): Refused => ({
  kind: "refused",
  reason: "base_changes_workflows",
  detail: `the base branch changed ${paths} since this PR's base, and the App may not push a merge of it`,
});

async function readRef(call: Call, ref: string, branch: string) {
  try {
    const found = await call("GET", `/ref/${ref}`, Ref);
    if (found.ref !== `refs/heads/${branch}` || found.object.type !== "commit") throw new Error(`GitHub returned ${found.ref} (${found.object.type}) for refs/heads/${branch}`);
    return found.object.sha;
  } catch (error) {
    if (error instanceof GitHubError && error.status === 404) return null;
    throw error;
  }
}

type TreeEntry = { path: string; mode: string; type: "blob" } & ({ sha: string | null } | { content: string });

async function buildTree(call: Call, changes: ChangeSet, baseTree: string, knownTree: string): Promise<string | Refused> {
  const fixed: TreeEntry[] = [];
  const inline: (TreeEntry & { content: string })[] = [];
  const blobs = new Map<string, Buffer>();
  for (const file of changes.files) {
    if ("deleted" in file) fixed.push({ path: file.path, mode: "100644", type: "blob", sha: null });
    else {
      const content = inlineText(file);
      if (content !== null) inline.push({ path: file.path, mode: file.mode, type: "blob", content });
      else {
        const bytes = Buffer.from(file.contentBase64, "base64");
        const sha = blobSha(bytes);
        blobs.set(sha, bytes);
        fixed.push({ path: file.path, mode: file.mode, type: "blob", sha });
      }
    }
  }

  const pending = blobs.size === 0 ? [] : await missingBlobs(call, knownTree, [...blobs]);
  if (pending.length > MAX_BLOB_UPLOADS) {
    return {
      kind: "refused",
      reason: "truncated",
      detail: `at least ${pending.length} new blobs (binary files, symlinks or text over ${INLINE_MAX_BYTES / 1024} KiB) need uploading, and one push uploads at most ${MAX_BLOB_UPLOADS}`,
    };
  }
  const worker = async () => {
    for (let next = pending.shift(); next; next = pending.shift()) {
      const [expected, bytes] = next;
      const { sha } = await call("POST", "/blobs", Created, { content: bytes.toString("base64"), encoding: "base64" });
      if (sha !== expected) throw new Error(`GitHub stored blob ${sha}, expected ${expected}`);
    }
  };
  await Promise.all(Array.from({ length: BLOB_UPLOADS }, worker));

  const batches: TreeEntry[][] = [byPath(fixed)];
  let size = 0;
  for (const entry of byPath(inline)) {
    if (size + entry.content.length > TREE_BATCH_BYTES) {
      batches.push([]);
      size = 0;
    }
    batches.at(-1)?.push(entry);
    size += entry.content.length;
  }
  let tree = baseTree;
  for (const batch of batches.filter((b) => b.length > 0)) tree = (await call("POST", "/trees", Created, { base_tree: tree, tree: batch })).sha;
  return tree;
}

/**
 * The blobs to upload: those `tree` lacks. GitHub cuts a recursive listing short on a large repo, so then
 * each blob the listing misses is looked up by sha, stopping once more are missing than one push uploads.
 */
async function missingBlobs(call: Call, tree: string, blobs: [string, Buffer][]): Promise<[string, Buffer][]> {
  const listing = await call("GET", `/trees/${tree}?recursive=1`, Tree);
  const listed = new Set(listing.tree.filter((e) => e.type === "blob").map((e) => e.sha));
  const unlisted = blobs.filter(([sha]) => !listed.has(sha));
  if (!listing.truncated) return unlisted;
  const missing: [string, Buffer][] = [];
  const worker = async () => {
    for (let next = unlisted.shift(); next && missing.length <= MAX_BLOB_UPLOADS; next = unlisted.shift()) {
      if (!(await blobExists(call, next[0]))) missing.push(next);
    }
  };
  await Promise.all(Array.from({ length: BLOB_UPLOADS }, worker));
  return missing;
}

async function blobExists(call: Call, sha: string): Promise<boolean> {
  try {
    await call("GET", `/blobs/${sha}`, Created);
    return true;
  } catch (error) {
    if (error instanceof GitHubError && error.status === 404) return false;
    throw error;
  }
}

const byPath = <T extends { path: string }>(entries: T[]) => entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
