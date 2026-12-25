import { BaseMoved, GitHubError, GrantMissing, GraphQLRefused, UnexpectedBody } from "@factory/github";
import { expect, test } from "bun:test";
import { readFailureOf } from "./read-failure";

const coded = (code: string, Shape: ErrorConstructor = TypeError) => Object.assign(new Shape("fetch failed"), { code });
const named = (name: string) => Object.assign(new Error("gave up"), { name });

test.each([
  ["a grant the installation lacks", new GrantMissing("checksRead", ["statuses"], "422"), "refused"],
  ["a suspended installation", new GitHubError(403, "POST", "/app/installations/1/access_tokens", "This installation has been suspended"), "refused"],
  ["a renamed repo", new GitHubError(422, "POST", "/app/installations/1/access_tokens", "Validation Failed"), "refused"],
  ["a PR gone from GitHub", new GitHubError(404, "GET", "/repos/a/b/pulls/1", "Not Found"), "refused"],
  ["a GraphQL FORBIDDEN", new GraphQLRefused("RevertPull", [{ type: "FORBIDDEN", message: "Resource not accessible by integration" }]), "refused"],
  ["a GraphQL rate limit", new GraphQLRefused("RevertTarget", [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }]), "outage"],
  ["a 502", new GitHubError(502, "GET", "/repos/a/b/pulls/1", "Bad Gateway"), "outage"],
  ["a 429", new GitHubError(429, "GET", "/repos/a/b/pulls/1", ""), "outage"],
  ["a rate-limit 403", new GitHubError(403, "GET", "/repos/a/b/pulls/1", "API rate limit exceeded"), "outage"],
  ["an HTML page on a 200", new UnexpectedBody("GitHub GET /repos/a/b/pulls/1 returned an unexpected body"), "outage"],
  ["a merge that lost the race to another", new BaseMoved("Base branch was modified. Review and try the merge again."), "outage"],
  ["a refused connection", coded("ConnectionRefused"), "outage"],
  ["a malformed response", coded("Malformed_HTTP_Response"), "outage"],
  ["EPROTO", coded("EPROTO"), "outage"],
  ["a self-signed certificate", coded("DEPTH_ZERO_SELF_SIGNED_CERT"), "outage"],
  ["an expired certificate", coded("CERT_HAS_EXPIRED", Error), "outage"],
  ["a timeout", named("TimeoutError"), "outage"],
  ["an abort", named("AbortError"), "outage"],
  ["a code bug", new TypeError("undefined is not an object (evaluating 'pull.head.sha')"), null],
  ["a thrown string", "boom", null],
  ["a plain error", new Error("assertion failed"), null],
] as const)("readFailureOf: %s", (_case, error, expected) => {
  expect(readFailureOf(error)).toBe(expected);
});
