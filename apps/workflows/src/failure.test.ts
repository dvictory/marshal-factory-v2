import { ChangeSetRefused } from "@factory/driver/host";
import { GitHubError } from "@factory/github";
import { expect, test } from "bun:test";
import { classify, Refused } from "./failure";

const render = (statusCode: number) => Object.assign(new Error(`the sandbox host ${statusCode}`), { statusCode });
const ended = (sandboxStatus: string) => Object.assign(new Error("Failed to get connect token: sandbox sbx-1 was terminated"), { statusCode: 409, code: "sandbox_not_running", sandboxStatus });

test.each([
  [render(503), "transient"],
  [render(429), "transient"],
  [render(408), "transient"],
  [render(404), "gone"],
  [render(410), "gone"],
  [ended("terminated"), "gone"],
  [ended("errored"), "gone"],
  [render(409), "repeatable"],
  [render(400), "repeatable"],
  [render(402), "repeatable"],
  [new GitHubError(422, "POST", "/repos/a/b/pulls", ""), "transient"],
  [new GitHubError(403, "POST", "/repos/a/b/pulls", ""), "transient"],
  [new GitHubError(404, "GET", "/repos/a/b/installation", ""), "repeatable"],
  [new GitHubError(401, "GET", "/app", ""), "repeatable"],
  [new Refused("no main branch"), "repeatable"],
  [new ChangeSetRefused("the change set holds submodule entries"), "repeatable"],
  [Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }), "transient"],
  [new Error("exec timed out"), "transient"],
] as const)("%p is %s", (error, kind) => {
  expect(classify(error).kind).toBe(kind);
});
