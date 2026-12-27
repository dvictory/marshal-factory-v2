import { RepoFullName, SNAPSHOT_LIMITS } from "@factory/core";
import { FakeGitHub, pngWithIdat, RULES_PLAN_MESSAGE } from "@factory/testing";
import { beforeEach, expect, test } from "bun:test";
import { gitHubApp } from "./app";
import { blobSha } from "./changes";
import { prReader } from "./reader";

const repo = RepoFullName.parse("ski043/marshal-factory-demo");
const INSTALLATION = 77;
let github: FakeGitHub;
let head: string;

beforeEach(async () => {
  github = new FakeGitHub();
  github.seedRepo(repo, { "README.md": "hello\n" }, INSTALLATION);
  head = github.pushAsHuman(repo, "factory/FAC-1", { "hello.txt": "hi\n" });
  const token = (await gitHubApp({ appId: github.appId, privateKey: github.privateKey }, { fetch: github.fetch }).token(repo, "pullRequests")).token;
  await github.fetch(`https://api.github.com/repos/${repo}/pulls`, {
    method: "POST",
    headers: { authorization: `token ${token}` },
    body: JSON.stringify({ title: "Say hello", body: "", head: "factory/FAC-1", base: "main" }),
  });
});

const reader = () => prReader({ appId: github.appId, privateKey: github.privateKey }, github.fetch);

test("a refused checksRead mint reads missing_permission while the PR still reads", async () => {
  github.installationPermissions.set(INSTALLATION, { contents: "write", pull_requests: "write", checks: "read", metadata: "read" });
  const read = reader();

  expect(await read.pull(repo, 1)).toMatchObject({ number: 1, state: "open", headSha: head, mergeable: "mergeable" });
  expect(await read.checks(repo, head)).toEqual({
    kind: "missing_permission",
    grant: "checksRead",
    needs: ["statuses"],
    detail: expect.stringContaining("not granted to this installation"),
  });
  expect(await read.checks(repo, head)).toMatchObject({ kind: "missing_permission" });
  expect(read.reads()).toMatchObject({ posts: 2 });
});

test("check runs and statuses read at the head with their own grant", async () => {
  github.checkRuns.set(head, [{ id: 5, name: "test", status: "completed", conclusion: "failure", app: "github-actions" }]);
  const checks = await reader().checks(repo, head);
  expect(checks).toEqual({ kind: "read", value: { runs: [{ id: 5, name: "test", status: "completed", conclusion: "failure" }], runsTotal: 1, statuses: { totalCount: 0, statuses: [] } } });
  expect(github.minted.at(-1)?.permissions).toEqual({ checks: "read", statuses: "read", metadata: "read" });
});

const claudeReview = (id: number, conclusion: string | null, suite: number) => ({ id, name: "claude-review", status: conclusion ? "completed" : "in_progress", conclusion, app: "github-actions", suite }) as const;
const reviewRun = (suite: number) => ({ suite, workflow: 9, event: "pull_request", branch: "factory/FAC-1" });
const idsAt = async (read = reader()) => {
  const checks = await read.checks(repo, head);
  return checks.kind === "read" ? { ids: checks.value.runs.map((r) => r.id), total: checks.value.runsTotal } : checks;
};

test("a workflow run again on the same commit counts by its newest result", async () => {
  github.checkRuns.set(head, [claudeReview(3, "success", 30), claudeReview(2, "failure", 20), claudeReview(1, "failure", 10)]);
  github.workflowRuns.set(head, [reviewRun(30), reviewRun(20), reviewRun(10)]);
  expect(await idsAt()).toEqual({ ids: [3], total: 1 });

  github.checkRuns.set(head, [claudeReview(3, null, 30), claudeReview(2, "failure", 20)]);
  expect(await idsAt(), "a run still going replaces the failure it retries").toEqual({ ids: [3], total: 1 });
});

test("without Actions read, an older failure still counts", async () => {
  github.checkRuns.set(head, [claudeReview(2, "success", 20), claudeReview(1, "failure", 10)]);
  github.workflowRuns.set(head, [reviewRun(20), reviewRun(10)]);
  github.installationPermissions.set(INSTALLATION, { contents: "write", pull_requests: "write", checks: "read", statuses: "read", metadata: "read" });
  expect(await idsAt()).toEqual({ ids: [2, 1], total: 2 });
});

test("the workflow runs are read only when a check that has not passed has a newer namesake", async () => {
  const listed = () => github.calls.filter((c) => c.path.includes("/actions/runs")).length;
  github.checkRuns.set(head, [claudeReview(2, "failure", 20), claudeReview(1, "success", 10)]);
  await idsAt();
  github.checkRuns.set(head, [claudeReview(2, "failure", 10), { ...claudeReview(1, "failure", 10), name: "test" }]);
  await idsAt();
  expect(listed()).toBe(0);
  github.checkRuns.set(head, [claudeReview(2, "success", 20), claudeReview(1, "failure", 10)]);
  await idsAt();
  expect(listed()).toBe(1);
});

test("the rules 403 'Upgrade to GitHub Pro' reads none required, and duplicates read once", async () => {
  github.rules = { refused: RULES_PLAN_MESSAGE };
  expect(await reader().requiredChecks(repo, "main")).toEqual({ kind: "read", names: [] });
  github.rules = { required: ["test", "test"] };
  expect(await reader().requiredChecks(repo, "main")).toEqual({ kind: "read", names: ["test"] });
});

test("required checks join the rulesets and classic branch protection, which the rules endpoint does not list", async () => {
  github.rules = { required: ["test"] };
  github.protection = { contexts: ["ci/buildkite"], checks: ["test", "e2e"] };
  expect(await reader().requiredChecks(repo, "main")).toEqual({ kind: "read", names: ["test", "ci/buildkite", "e2e"] });
  expect(github.calls.map((c) => c.path).filter((path) => /\/(rules\/)?branches\//.test(path))).toEqual([`/repos/${repo}/rules/branches/main`, `/repos/${repo}/branches/main`]);
  github.protection = null;
  expect(await reader().requiredChecks(repo, "main"), "an unprotected branch requires nothing").toEqual({ kind: "read", names: ["test"] });
});

test("a refusal on one read keeps what the other read as partial, and refusals on both read unreadable", async () => {
  github.rules = { refused: "Resource not accessible by integration" };
  github.protection = { contexts: ["ci/buildkite"], checks: [] };
  expect(await reader().requiredChecks(repo, "main"), "rulesets refused, classic read").toEqual({ kind: "partial", names: ["ci/buildkite"], detail: expect.stringContaining("rules/branches/main returned 403") });
  github.rules = { required: ["test"] };
  github.branchRefusal = { status: 403, message: "Resource not accessible by integration" };
  expect(await reader().requiredChecks(repo, "main"), "classic refused, rulesets read").toEqual({ kind: "partial", names: ["test"], detail: expect.stringContaining("/branches/main returned 403") });
  github.rules = { refused: "Resource not accessible by integration" };
  expect(await reader().requiredChecks(repo, "main")).toEqual({ kind: "unreadable", detail: expect.stringContaining("returned 403") });
  github.branchRefusal = null;
  github.rules = { required: [] };
  expect(await reader().requiredChecks(repo, "gone"), "a missing branch, with no ruleset").toEqual({ kind: "partial", names: [], detail: expect.stringContaining("returned 404") });
});

test("an outage on either read throws, even when the other is refused", async () => {
  github.branchRefusal = { status: 502, message: "Bad Gateway" };
  await expect(reader().requiredChecks(repo, "main")).rejects.toThrow("returned 502");
  github.rules = { refused: "Resource not accessible by integration" };
  await expect(reader().requiredChecks(repo, "main"), "a refused ruleset read never masks the branch read's 502").rejects.toThrow("returned 502");
});

test("a merged PR reads merged with its commit and who merged it, and a closed one closed", async () => {
  github.mergePull(1, "jan");
  expect(await reader().pull(repo, 1)).toMatchObject({ state: "merged", mergedBy: "jan", mergedSha: expect.stringMatching(/^[0-9a-f]{40}$/) });
  github.pull(1).merged = null;
  expect(await reader().pull(repo, 1)).toMatchObject({ state: "closed", mergedSha: null, mergedBy: null });
});

test("mergeability GitHub has not computed reads unknown", async () => {
  github.pull(1).mergeable = null;
  expect((await reader().pull(repo, 1)).mergeable).toBe("unknown");
  github.pull(1).mergeable = false;
  expect((await reader().pull(repo, 1)).mergeable).toBe("conflicting");
});

test("reviews keep humans apart from bots, and files read one page of 100 in one GET", async () => {
  github.reviews.set(1, [
    { id: 1, login: "jan", type: "User", state: "CHANGES_REQUESTED", body: "rename it", submittedAt: "2026-11-27T10:00:00Z" },
    { id: 2, login: "cursor[bot]", type: "Bot", state: "COMMENTED", body: "", submittedAt: "2026-11-27T10:01:00Z" },
  ]);
  github.files.set(1, Array.from({ length: 301 }, (_, i) => ({ filename: `f${i}.ts`, additions: 1, deletions: 0 })));
  const read = reader();
  expect(await read.reviews(repo, 1)).toEqual([
    { id: 1, by: "jan", human: true, state: "changes_requested", at: "2026-11-27T10:00:00.000Z", body: "rename it" },
    { id: 2, by: "cursor[bot]", human: false, state: "commented", at: "2026-11-27T10:01:00.000Z", body: "" },
  ]);
  const gets = read.reads().gets;
  const files = await read.files(repo, 1);
  expect([files.length, read.reads().gets - gets]).toEqual([SNAPSHOT_LIMITS.files, 1]);
  expect((await read.pull(repo, 1)).changedFiles, "the pull says how many there are").toBe(301);
});

test("a job log tail reads under the logs grant, and without Actions read says so", async () => {
  github.jobLogs.set(9, "one\ntwo\nthree");
  expect(await reader().jobLogTail(repo, 9, 2)).toEqual({ kind: "read", value: "two\nthree" });
  github.installationPermissions.set(INSTALLATION, { contents: "write", pull_requests: "write", checks: "read", statuses: "read", metadata: "read" });
  expect(await reader().jobLogTail(repo, 9, 2)).toMatchObject({ kind: "missing_permission", grant: "logs", needs: ["actions"] });
});

test("names and paths longer than a snapshot holds are clipped, so the observation still records", async () => {
  const long = "x".repeat(500);
  github.checkRuns.set(head, [{ id: 5, name: long, status: "completed", conclusion: "success", app: "github-actions" }]);
  github.files.set(1, [{ filename: `${long}/${long}.ts`, additions: 1, deletions: 0 }]);
  const read = reader();
  const checks = await read.checks(repo, head);
  expect(checks.kind === "read" && checks.value.runs[0]?.name.length).toBe(SNAPSHOT_LIMITS.name);
  expect((await read.files(repo, 1))[0]?.path.length).toBe(SNAPSHOT_LIMITS.path);
});

test("a name GitHub sends as only NUL or lone surrogates reads as a placeholder, and such a path is dropped", async () => {
  github.checkRuns.set(head, [{ id: 5, name: "\u0000", status: "completed", conclusion: "failure", app: "github-actions" }]);
  github.statuses.set(head, [{ context: "\ud800", state: "pending" }]);
  github.files.set(1, [{ filename: "\u0000", additions: 1, deletions: 0 }, { filename: "ok.ts", additions: 1, deletions: 0 }]);
  const read = reader();
  const checks = await read.checks(repo, head);
  expect(checks.kind === "read" && [checks.value.runs[0]?.name, checks.value.statuses.statuses[0]?.context]).toEqual(["(unnamed)", "(unnamed)"]);
  expect(await read.files(repo, 1)).toEqual([{ path: "ok.ts", status: "modified", additions: 1, deletions: 0 }]);
});

test("files carry GitHub's status, and a status the factory does not know reads as changed", async () => {
  github.files.set(1, [
    { filename: ".factory/setup.json", status: "added", additions: 4, deletions: 0 },
    { filename: "b.ts", status: "renamed", additions: 0, deletions: 0 },
    { filename: "c.ts", status: "rewritten", additions: 1, deletions: 1 },
  ]);
  expect((await reader().files(repo, 1)).map((f) => [f.path, f.status])).toEqual([
    [".factory/setup.json", "added"],
    ["b.ts", "renamed"],
    ["c.ts", "changed"],
  ]);
});

test("the rules are asked for the raw base branch, not the clipped label", async () => {
  const branch = `release/${"r".repeat(250)}`;
  github.pull(1).base = branch;
  const pull = await reader().pull(repo, 1);
  expect([pull.baseBranch, pull.baseRef.length]).toEqual([branch, SNAPSHOT_LIMITS.name]);
});

test("readFile reads a file's text at a ref, null where no file is, and never mistakes a missing install for a missing file", async () => {
  const before = github.refs.get(`${repo}#main`) ?? "";
  const after = github.pushAsHuman(repo, "main", { ".factory/setup.json": '{"setup":["bun install"],"checks":{}}\n', "docs/ü b.md": "é".repeat(80) });
  const read = reader();

  expect(await read.readFile(repo, ".factory/setup.json", after)).toBe('{"setup":["bun install"],"checks":{}}\n');
  expect(await read.readFile(repo, "docs/ü b.md", after), "a path is encoded, and base64 wrapped across lines decodes whole").toBe("é".repeat(80));
  expect(await read.readFile(repo, ".factory/setup.json", before), "the ref decides the version").toBeNull();
  expect(github.minted.at(-1)?.permissions).toEqual({ pull_requests: "read", contents: "read", metadata: "read" });

  github.installations.delete(repo);
  await expect(reader().readFile(repo, ".factory/setup.json", after)).rejects.toThrow("returned 404");
});

test("blob reads a blob's raw bytes, null for a blob the repo lacks, and refuses one over the size it is allowed", async () => {
  const image = pngWithIdat(Array.from({ length: 200 }, (_, i) => (i * 37) & 0xff));
  const sha = blobSha(image);
  github.blobs.set(sha, image);
  const read = reader();

  expect(Buffer.from((await read.blob(repo, sha, image.length)) ?? []).equals(image), "bytes that are not UTF-8 come back whole").toBe(true);
  expect(await read.blob(repo, "0".repeat(40), image.length)).toBeNull();
  await expect(read.blob(repo, sha, image.length - 1)).rejects.toThrow(`over the ${image.length - 1} allowed`);
  expect(github.minted.at(-1)?.permissions).toEqual({ pull_requests: "read", contents: "read", metadata: "read" });

  github.installations.delete(repo);
  await expect(reader().blob(repo, sha, image.length)).rejects.toThrow("returned 404");
});

test("treeFiles lists a commit's files with their blob shas in one read, and says when GitHub cut the listing short", async () => {
  const before = github.refs.get(`${repo}#main`) ?? "";
  const after = github.pushAsHuman(repo, "main", { "bun.lock": "lock 1\n", "apps/web/bun.lock": "lock 2\n" });
  const read = reader();
  const calls = github.calls.length;
  const listed = await read.treeFiles(repo, after);
  expect(github.calls.slice(calls).filter((c) => c.path.includes("/git/")).map((c) => `${c.method} ${c.path}`)).toEqual([`GET /repos/${repo}/git/trees/${after}?recursive=1`]);
  expect(listed.truncated).toBe(false);
  const lock = listed.files.find((f) => f.path === "apps/web/bun.lock");
  expect(lock?.sha).toBe(new Bun.CryptoHasher("sha1").update("blob 7\0lock 2\n").digest("hex"));
  expect((await read.treeFiles(repo, before)).files.some((f) => f.path === "bun.lock"), "the commit decides the files").toBe(false);

  github.treeListingLimit = 1;
  try {
    expect((await read.treeFiles(repo, after)).truncated).toBe(true);
  } finally {
    github.treeListingLimit = Number.POSITIVE_INFINITY;
  }
});

test("an issue comment written after `since` is found in one list call on a thread past one page; without `since` paging still finds it", async () => {
  github.seedIssue(repo, 40);
  const old = new Date(Date.now() - 3_600_000);
  for (let i = 0; i < 120; i++) github.comments.push({ id: 100 + i, number: 40, body: `chatter ${i}`, type: "User", updatedAt: old });
  const since = new Date(Date.now() - 60_000);
  const marker = "<!-- factory:note -->";
  const posted = await reader().upsertIssueComment(repo, 40, marker, `first\n\n${marker}`, since);
  expect(posted.action).toBe("created");
  expect(await reader().upsertIssueComment(repo, 40, marker, `again\n\n${marker}`, since)).toEqual({ commentId: posted.commentId, action: "edited" });
  const lists = github.calls.filter((c) => c.method === "GET" && c.path.includes("/issues/40/comments")).map((c) => c.path);
  expect(lists, "the list asks GitHub for comments since then").toEqual([expect.stringContaining(`since=${encodeURIComponent(since.toISOString())}`), expect.stringContaining("since=")]);
  expect(await reader().upsertIssueComment(repo, 40, marker, `paged\n\n${marker}`), "the comment sits past the first page of older chatter").toEqual({ commentId: posted.commentId, action: "edited" });
});

test("filed issues are the open ones carrying the label, pull requests marked; the timeline names the latest labeler", async () => {
  github.seedIssue(repo, 41, { body: null });
  github.seedIssue(repo, 42, { labels: ["bug"] });
  github.seedIssue(repo, 43, { state: "closed" });
  github.seedIssue(repo, 44, { pr: true });
  expect(await reader().filedIssues(repo, "factory")).toEqual({
    issues: [
      { number: 44, title: "Fix the login bug", body: "The login page answers 500.", isPr: true },
      { number: 41, title: "Fix the login bug", body: "", isPr: false },
    ],
    complete: true,
  });

  const at = Date.now();
  github.labelIssue(repo, 41, { id: 7, login: "first" }, new Date(at - 60_000));
  github.commentAs(41, { id: 8, login: "carol" }, "please", new Date(at - 30_000));
  github.labelIssue(repo, 41, { id: 9, login: "second" }, new Date(at));
  const timeline = await reader().labelTimeline(repo, 41, "factory", 5);
  expect(timeline.labeled).toEqual({ by: { id: 9, login: "second", bot: false }, at: new Date(at).toISOString() });
  expect(timeline.comments).toEqual([expect.objectContaining({ body: "please", author: { id: 8, login: "carol", bot: false, association: "COLLABORATOR" } })]);
  expect(await reader().issueCommentsSince(repo, 41, new Date(at - 10_000), 5), "since filters by update time").toEqual({ items: [], pages: 1, complete: true });
});

test("a timeline past its last read page names no labeler, since a later label may follow; replies page forward from the question", async () => {
  github.seedIssue(repo, 45);
  const at = Date.now() - 3_600_000;
  github.labelIssue(repo, 45, { id: 7, login: "writer" }, new Date(at));
  for (let i = 0; i < 150; i++) github.commentAs(45, { id: 8, login: "carol" }, `chatter ${i}`, new Date(at + 1_000 + i));
  github.labelIssue(repo, 45, { id: 9, login: "reader" }, new Date(at + 10_000));
  expect((await reader().labelTimeline(repo, 45, "factory", 1)).labeled, "one page holds only the earlier labeler").toBeNull();
  expect((await reader().labelTimeline(repo, 45, "factory", 2)).labeled).toMatchObject({ by: { login: "reader" } });
  const replies = await reader().issueCommentsSince(repo, 45, new Date(at), 2);
  expect(replies).toMatchObject({ pages: 2, complete: true });
  expect(replies.items).toHaveLength(150);
});

test("labels add, remove and create with issues write; a label already gone or already there is success, not an error", async () => {
  github.seedIssue(repo, 46, { labels: ["factory", "bug"] });
  const read = reader();
  await read.addLabels(repo, 46, ["factory-failed"]);
  const before = read.reads();
  await read.removeLabel(repo, 46, "factory");
  await read.removeLabel(repo, 46, "factory");
  const label = { name: "factory-blocked", color: "d73a4a", description: "first" };
  await read.createLabel(repo, label);
  await read.createLabel(repo, { ...label, description: "second" });
  await read.createLabel(repo, { name: "bug", color: "000000", description: "a label an issue carries exists" });
  expect(read.reads(), "a write is no read").toEqual({ gets: before.gets, posts: before.posts + 3, requests: before.requests + 5 });

  expect(await read.issue(repo, 46)).toMatchObject({ labels: ["bug", "factory-failed"] });
  expect(github.minted.map((t) => t.permissions)).toContainEqual({ issues: "write", metadata: "read" });
  expect(github.repoLabels.get(repo)?.find((l) => l.name === label.name), "the first create stands").toEqual(label);

  github.installationPermissions.set(INSTALLATION, { contents: "write", pull_requests: "write", issues: "read", metadata: "read" });
  await expect(reader().createLabel(repo, { ...label, name: "other" }), "a refused grant is still an error").rejects.toThrow("not granted");
});

test("an issue closes as completed and reopens", async () => {
  const issue = github.seedIssue(repo, 47);
  await reader().setIssueState(repo, 47, "closed");
  expect(issue).toMatchObject({ state: "closed", stateReason: "completed" });
  await reader().setIssueState(repo, 47, "open");
  expect(issue).toMatchObject({ state: "open", stateReason: "reopened" });
});
