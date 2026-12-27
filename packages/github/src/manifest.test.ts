import { expect, test } from "bun:test";
import { missingPermissions, REQUIRED_APP_CONFIG } from "./config";
import { appManifest, installUrl } from "./manifest";

test("the manifest asks for exactly the permissions the factory uses and subscribes its webhook to the eight events", () => {
  const manifest = appManifest("https://factory.example/some/path", "a1b2c3", { webhookOrigin: "https://hooks.example" });

  expect(manifest).toEqual({
    name: "Marshal Factory a1b2c3",
    url: "https://factory.example",
    redirect_url: "https://factory.example/setup/github-app/callback",
    setup_url: "https://factory.example/setup/github-app",
    setup_on_update: true,
    public: false,
    default_permissions: { contents: "write", pull_requests: "write", metadata: "read", checks: "read", statuses: "read", actions: "read", issues: "write" },
    default_events: ["check_run", "check_suite", "status", "pull_request", "pull_request_review", "push", "issues", "issue_comment"],
    hook_attributes: { url: "https://hooks.example/api/github/webhook", active: true },
  });
});

test("the manifest's permissions and events equal REQUIRED_APP_CONFIG", () => {
  const manifest = appManifest("https://factory.example", "a1b2c3", { webhookOrigin: "https://factory.example" });
  expect({ permissions: manifest.default_permissions, events: manifest.default_events }).toEqual(REQUIRED_APP_CONFIG);
});

test("a polling factory's App asks for the same permissions and has no webhook or events", () => {
  const manifest = appManifest("http://factory.lan:3000", "a1b2c3", { webhookOrigin: null });
  expect(manifest).toMatchObject({ url: "http://factory.lan:3000", default_permissions: REQUIRED_APP_CONFIG.permissions });
  expect(manifest).not.toHaveProperty("hook_attributes");
  expect(manifest).not.toHaveProperty("default_events");
});

test("the install link goes to the App's own installation page", () => {
  expect(installUrl("marshal-factory-a1b2c3")).toBe("https://github.com/apps/marshal-factory-a1b2c3/installations/new");
});

test("the checklist names what an installation that predates statuses and Actions still lacks, and nothing once it approved", () => {
  expect(missingPermissions({ contents: "write", pull_requests: "write", metadata: "read", checks: "read" })).toEqual(["statuses", "actions", "issues"]);
  expect(missingPermissions({ contents: "write", pull_requests: "write", metadata: "read", checks: "read", statuses: "read", actions: "read" }), "an installation from before issues").toEqual(["issues"]);
  expect(missingPermissions({ contents: "read", pull_requests: "write", metadata: "read", checks: "write", statuses: "read", actions: "read", issues: "read" }), "write covers read, read does not cover write").toEqual(["contents", "issues"]);
  expect(missingPermissions(REQUIRED_APP_CONFIG.permissions)).toEqual([]);
});
