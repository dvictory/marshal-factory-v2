import { signWebhook } from "@factory/testing";
import { describe, expect, test } from "bun:test";
import { parseDelivery, verifySignature } from "./webhook";

const SECRET = "webhook-secret";
const encode = (text: string) => new TextEncoder().encode(text);
const repository = { full_name: "acme/web", default_branch: "main" };
const head = "a".repeat(40);

function delivered(event: string, payload: unknown, { body = JSON.stringify(payload), signature }: { body?: string; signature?: string } = {}) {
  const headers = new Headers({ "x-github-event": event, "x-github-delivery": "d6b5a1e0-0000-4000-8000-000000000001", "x-hub-signature-256": signature ?? signWebhook(SECRET, body) });
  return parseDelivery(headers, encode(body), SECRET);
}

describe("verifySignature", () => {
  test("GitHub's documented test vector verifies", () => {
    const body = encode("Hello, World!");
    const header = "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17";
    expect(verifySignature("It's a Secret to Everybody", body, header)).toBe(true);
    expect(verifySignature("It's a Secret to Everybody", encode("Hello, World"), header)).toBe(false);
  });

  test.each([
    ["another secret's signature", signWebhook("other", "{}")],
    ["no prefix", signWebhook(SECRET, "{}").slice("sha256=".length)],
    ["sha1", `sha1=${"0".repeat(40)}`],
    ["upper-case hex", signWebhook(SECRET, "{}").toUpperCase()],
    ["a short digest", "sha256=abc"],
    ["no header", null],
  ])("refuses %s", (_name, header) => {
    expect(verifySignature(SECRET, encode("{}"), header)).toBe(false);
  });
});

describe("parseDelivery", () => {
  test("a bad signature is 401", () => {
    expect(delivered("push", { ref: "refs/heads/main", after: head, repository }, { signature: signWebhook("other", "{}") })).toEqual({ kind: "refused", status: 401 });
    expect(delivered("push", {}, { body: "not json", signature: signWebhook("other", "not json") }), "nothing in an unsigned body is read").toEqual({ kind: "refused", status: 401 });
  });

  test("a body with unusual whitespace and Unicode verifies over its raw bytes", () => {
    const body = `{\r\n\t"action" :"completed",  "check_run":{"head_sha":"${head}","name":"tést ☃ 🚀"},\n"repository":{"full_name":"acme/web","default_branch":"main"}   }\n\n`;
    const parsed = delivered("check_run", null, { body });
    expect(parsed).toMatchObject({ kind: "ok", delivery: { event: "check_run", name: "check_run.completed", repo: "acme/web", targets: { shas: [head] } } });
    const reserialized = JSON.stringify(JSON.parse(body));
    expect(delivered("check_run", null, { body: reserialized, signature: signWebhook(SECRET, body) }), "the signature covers the bytes, not the JSON value").toEqual({ kind: "refused", status: 401 });
  });

  test("a signed body that is not JSON, or lacks its delivery headers, is 400", () => {
    expect(delivered("push", null, { body: "not json" })).toEqual({ kind: "refused", status: 400 });
    expect(delivered("check_run", { action: "completed", check_run: { head_sha: "nope" }, repository })).toEqual({ kind: "refused", status: 400 });
    const headers = new Headers({ "x-hub-signature-256": signWebhook(SECRET, "{}") });
    expect(parseDelivery(headers, encode("{}"), SECRET)).toEqual({ kind: "refused", status: 400 });
  });

  test("a check that completed hints its head sha even when pull_requests is empty", () => {
    const parsed = delivered("check_run", { action: "completed", check_run: { head_sha: head, pull_requests: [] }, repository });
    expect(parsed).toMatchObject({ kind: "ok", delivery: { targets: { shas: [head], prNumbers: [], pushedBranch: null } } });
    const moved = delivered("check_suite", { action: "completed", check_suite: { head_sha: head, pull_requests: [{ number: 9 }] }, repository });
    expect(moved, "a listed PR is hinted by number, for a head pushed after the projection").toMatchObject({ delivery: { targets: { shas: [head], prNumbers: [9] } } });
    expect(delivered("check_run", { action: "created", check_run: { head_sha: head, pull_requests: [] }, repository }), "a started check changes nothing").toMatchObject({ delivery: { targets: null } });
  });

  test("a pull request names its number and head branch, only for the actions that change what the reactor reads", () => {
    const pull = (action: string) => delivered("pull_request", { action, number: 7, pull_request: { head: { ref: "factory/FAC-7" } }, repository });
    expect(pull("synchronize")).toMatchObject({ delivery: { name: "pull_request.synchronize", targets: { prNumbers: [7], branches: ["factory/FAC-7"] } } });
    expect(pull("labeled")).toMatchObject({ delivery: { targets: null } });
  });

  test("a review keeps its state as the webhook spells it, in either case", () => {
    for (const state of ["changes_requested", "CHANGES_REQUESTED"]) {
      const parsed = delivered("pull_request_review", { action: "submitted", pull_request: { number: 7, head: { sha: head } }, review: { state }, repository });
      expect(parsed).toMatchObject({ delivery: { reviewState: state, targets: { prNumbers: [7] } } });
    }
  });

  test("a push names the branch it landed on and the sha it moved it to, whatever its commits list", () => {
    const commits = [{ added: [], modified: ["README.md"], removed: [] }];
    expect(delivered("push", { ref: "refs/heads/main", after: head, repository, commits })).toMatchObject({ delivery: { push: { branch: "main", sha: head }, targets: { pushedBranch: "main" } } });
    expect(delivered("push", { ref: "refs/heads/release/2.x", after: head, repository, forced: true, commits: [] })).toMatchObject({ delivery: { push: { branch: "release/2.x", sha: head }, targets: { pushedBranch: "release/2.x" } } });
    expect(delivered("status", { sha: head, repository })).toMatchObject({ delivery: { push: null } });
  });

  test("a push that names no branch hints nothing: a tag, or a branch that was deleted", () => {
    expect(delivered("push", { ref: "refs/tags/v1", after: head, repository })).toMatchObject({ delivery: { push: null, targets: null } });
    expect(delivered("push", { ref: "refs/heads/main", after: "0".repeat(40), repository })).toMatchObject({ delivery: { push: null, targets: null } });
  });

  const issue = { number: 42, title: "Fix the login bug", body: "It 500s.", labels: [{ name: "factory" }] };
  const sender = { id: 101, login: "alice", type: "User" };

  test("a label added to or removed from an issue names the label, the issue's text and who changed it", () => {
    expect(delivered("issues", { action: "labeled", issue, label: { name: "factory" }, sender, repository })).toMatchObject({
      kind: "ok",
      delivery: {
        event: "issues",
        name: "issues.labeled",
        targets: null,
        issue: { kind: "label", added: true, label: "factory", repo: "acme/web", number: 42, title: "Fix the login bug", body: "It 500s.", isPr: false, sender: { id: 101, login: "alice", bot: false } },
      },
    });
    const removed = delivered("issues", { action: "unlabeled", issue: { ...issue, body: null }, label: { name: "factory" }, sender: { ...sender, type: "Bot" }, repository });
    expect(removed, "a missing body reads as empty, and a bot sender is marked").toMatchObject({ delivery: { issue: { kind: "label", added: false, body: "", sender: { bot: true } } } });
  });

  test("a closed issue keeps its labels, and a pull request's conversation is marked as one", () => {
    expect(delivered("issues", { action: "closed", issue: { ...issue, pull_request: { url: "x" } }, sender, repository })).toMatchObject({
      delivery: { issue: { kind: "closed", number: 42, labels: ["factory"], isPr: true, sender: { login: "alice" } } },
    });
  });

  test("a new comment carries its author's association; an edited comment or another issue action carries nothing", () => {
    const comment = { id: 9001, body: "1", created_at: "2026-12-01T10:00:00Z", author_association: "COLLABORATOR", user: sender };
    expect(delivered("issue_comment", { action: "created", issue, comment, sender, repository })).toMatchObject({
      delivery: { event: "issue_comment", issue: { kind: "comment", number: 42, isPr: false, commentId: 9001, body: "1", createdAt: "2026-12-01T10:00:00Z", author: { id: 101, login: "alice", bot: false, association: "COLLABORATOR" } } },
    });
    expect(delivered("issue_comment", { action: "edited", issue, comment, sender, repository })).toMatchObject({ delivery: { event: "issue_comment", issue: null } });
    expect(delivered("issues", { action: "opened", issue, sender, repository })).toMatchObject({ delivery: { event: "issues", issue: null } });
  });

  test("a comment by a deleted account is recorded with nothing to apply, not refused", () => {
    const ghost = { id: 9002, body: "1", created_at: "2026-12-01T10:00:00Z", author_association: "NONE", user: null };
    expect(delivered("issue_comment", { action: "created", issue, comment: ghost, sender, repository })).toMatchObject({ kind: "ok", delivery: { event: "issue_comment", issue: null } });
    expect(delivered("issue_comment", { action: "deleted", issue, comment: ghost, sender, repository })).toMatchObject({ kind: "ok", delivery: { event: "issue_comment", issue: null } });
  });

  test("an issue payload that does not parse is 400", () => {
    expect(delivered("issues", { action: "labeled", issue: { number: "42" }, sender, repository })).toEqual({ kind: "refused", status: 400 });
  });

  test("an event the factory does not read is recorded as other, with nothing to hint", () => {
    expect(delivered("discussion", { action: "created", repository })).toMatchObject({ kind: "ok", delivery: { event: "other", name: "discussion.created", repo: "acme/web", targets: null, issue: null } });
    expect(delivered("ping", { zen: "Keep it logically awesome.", hook_id: 1 })).toMatchObject({ kind: "ok", delivery: { event: "other", name: "ping", repo: null, targets: null, lostRepos: [] } });
  });

  const installation = { id: 77, account: { login: "acme" } };
  const refs = (...names: string[]) => names.map((full_name, i) => ({ id: i + 1, name: full_name.split("/")[1], full_name, private: false }));

  test("repos removed from the installation are lost; repos added are not", () => {
    const removed = delivered("installation_repositories", { action: "removed", installation, repository_selection: "selected", repositories_added: [], repositories_removed: refs("acme/web", "acme/api") });
    expect(removed).toMatchObject({ kind: "ok", delivery: { event: "installation_repositories", name: "installation_repositories.removed", repo: null, targets: null, lostRepos: ["acme/web", "acme/api"] } });
    const added = delivered("installation_repositories", { action: "added", installation, repository_selection: "selected", repositories_added: refs("acme/new"), repositories_removed: [] });
    expect(added).toMatchObject({ kind: "ok", delivery: { lostRepos: [] } });
  });

  test.each(["deleted", "suspend"])("an installation %s loses every repo it lists", (action) => {
    expect(delivered("installation", { action, installation, repositories: refs("acme/web") })).toMatchObject({ kind: "ok", delivery: { event: "installation", name: `installation.${action}`, lostRepos: ["acme/web"] } });
    expect(delivered("installation", { action, installation }), "GitHub may leave the list out").toMatchObject({ kind: "ok", delivery: { lostRepos: [] } });
  });

  test.each(["created", "unsuspend", "new_permissions_accepted"])("an installation %s loses nothing", (action) => {
    expect(delivered("installation", { action, installation, repositories: refs("acme/web") })).toMatchObject({ kind: "ok", delivery: { lostRepos: [] } });
  });

  test("a removal whose repo list is malformed is refused", () => {
    expect(delivered("installation_repositories", { action: "removed", installation, repositories_removed: [{ full_name: "not a repo" }] })).toEqual({ kind: "refused", status: 400 });
  });
});
