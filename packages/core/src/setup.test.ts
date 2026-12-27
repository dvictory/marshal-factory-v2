import { describe, expect, test } from "bun:test";
import { baseSnapshotPhase, nextSetupStep, type SetupFacts, setupChecklist, setupRemaining } from "./setup";

const FRESH: SetupFacts = { passkey: false, keyBackedUp: false, gitHubApp: false, webhookReady: false, providerConnected: false, serverKey: false, baseSnapshot: "not_started", enabledRepo: false, anyJob: false, linear: "none", slack: "none" };
const FINISHED: SetupFacts = { passkey: true, keyBackedUp: true, gitHubApp: true, webhookReady: true, providerConnected: true, serverKey: true, baseSnapshot: "ready", enabledRepo: true, anyJob: true, linear: "connected", slack: "connected" };

const stateOf = (facts: SetupFacts) => Object.fromEntries(setupChecklist(facts).map((step) => [step.id, step.state]));

describe("setupChecklist", () => {
  test("lists the steps in deploy order, each linking to the page that does it", () => {
    expect(setupChecklist(FRESH).map(({ id, href }) => [id, href])).toEqual([
      ["sign_in", undefined],
      ["passkey", "/settings/account"],
      ["backup_key", "/setup/encryption-key"],
      ["github_app", "/setup/github-app"],
      ["install_app", "/setup/github-app"],
      ["provider", "/settings/harnesses"],
      ["base_snapshot", "/health"],
      ["repo", "/repos"],
      ["first_job", "/"],
      ["linear", "/setup/linear"],
      ["slack", "/setup/slack"],
    ]);
  });

  test("a fresh factory has only the sign-in done", () => {
    expect(stateOf(FRESH)).toEqual({
      sign_in: "done",
      passkey: "todo",
      backup_key: "todo",
      github_app: "todo",
      install_app: "todo",
      provider: "todo",
      base_snapshot: "todo",
      repo: "todo",
      first_job: "todo",
      linear: "todo",
      slack: "todo",
    });
    expect(setupRemaining(setupChecklist(FRESH)), "the optional Slack step is not left").toBe(8);
  });

  test("Connect Linear is optional: it never counts toward the steps left, and is done once Linear is connected", () => {
    const linear = (facts: SetupFacts) => setupChecklist(facts).find((s) => s.id === "linear");
    const ready: SetupFacts = { ...FINISHED, linear: "none" };
    expect(linear(ready)).toMatchObject({ state: "todo", optional: true, href: "/setup/linear" });
    expect(setupRemaining(setupChecklist(ready))).toBe(0);
    expect(linear(FINISHED)).toMatchObject({ state: "done" });
  });

  test("Linear shows the same checking and refused states as Slack", () => {
    const linear = (state: SetupFacts["linear"]) => setupChecklist({ ...FINISHED, linear: state }).find((s) => s.id === "linear");
    expect(linear("connecting")).toMatchObject({ state: "todo", phase: "checking", detail: expect.stringContaining("Checking") });
    expect(linear("failed")).toMatchObject({ state: "todo", phase: "failed", detail: expect.stringContaining("check failed") });
  });

  test("every step the owner acts on names its action", () => {
    expect(setupChecklist(FRESH).filter((step) => step.href && !step.action)).toEqual([]);
  });

  test("the next step is the first required one left, never an optional one", () => {
    expect(nextSetupStep(setupChecklist(FRESH))?.id).toBe("passkey");
    expect(nextSetupStep(setupChecklist({ ...FRESH, passkey: true }))).toMatchObject({ id: "backup_key", action: "Back up key", href: "/setup/encryption-key" });
    expect(nextSetupStep(setupChecklist({ ...FRESH, passkey: true, keyBackedUp: true }))).toMatchObject({ id: "github_app", action: "Create GitHub App", href: "/setup/github-app" });
    expect(nextSetupStep(setupChecklist({ ...FINISHED, linear: "none", slack: "none" }))).toBeNull();
  });

  test("a finished factory has nothing left", () => {
    expect(Object.values(stateOf(FINISHED)).filter((state) => state !== "done")).toEqual([]);
    expect(setupRemaining(setupChecklist(FINISHED))).toBe(0);
  });

  test("slack is optional: the factory is ready without it, and the step says what is in the way", () => {
    expect(setupRemaining(setupChecklist({ ...FINISHED, slack: "none" }))).toBe(0);
    const step = (slack: SetupFacts["slack"]) => setupChecklist({ ...FINISHED, slack }).find((s) => s.id === "slack");
    expect(step("none")).toMatchObject({ state: "todo", optional: true, detail: expect.stringContaining("Slack") });
    expect(step("failed")).toMatchObject({ state: "todo", detail: expect.stringContaining("check failed") });
    expect(step("connected")).toMatchObject({ state: "done" });
  });

  test("the passkey step is done once the owner has a passkey", () => {
    const step = (facts: SetupFacts) => setupChecklist(facts).find((s) => s.id === "passkey");
    expect(step(FRESH)).toMatchObject({ state: "todo", href: "/settings/account", action: "Add passkey" });
    expect(step({ ...FRESH, passkey: true })).toEqual({ id: "passkey", title: "Add a passkey", href: "/settings/account", action: "Add passkey", state: "done" });
  });

  test("the install step never asks the owner to configure the webhook, and is done once the stored App has a webhook secret", () => {
    const step = (facts: SetupFacts) => setupChecklist(facts).find((s) => s.id === "install_app");
    expect(step({ ...FRESH, webhookReady: true })).toMatchObject({ state: "todo", detail: "Create the GitHub App first.", blocked: true });
    expect(step({ ...FRESH, gitHubApp: true })).toMatchObject({ state: "todo", detail: "Pick the repositories the factory may work on." });
    expect(JSON.stringify(setupChecklist({ ...FRESH, gitHubApp: true }))).not.toMatch(/webhook/i);
    expect(step({ ...FRESH, gitHubApp: true, webhookReady: true })).toEqual({ id: "install_app", title: "Install the App on repositories", href: "/setup/github-app", action: "Install App", state: "done" });
  });

  test("the encryption key step is required and done once the owner confirms the backup", () => {
    const step = (facts: SetupFacts) => setupChecklist(facts).find((s) => s.id === "backup_key");
    expect(step(FRESH)).toMatchObject({ state: "todo", href: "/setup/encryption-key", action: "Back up key", detail: expect.stringContaining("only copy") });
    expect(step(FRESH)?.optional).toBeUndefined();
    expect(step({ ...FRESH, keyBackedUp: true })).toEqual({ id: "backup_key", title: "Back up the encryption key", href: "/setup/encryption-key", action: "Back up key", state: "done" });
    expect(setupRemaining(setupChecklist({ ...FINISHED, keyBackedUp: false }))).toBe(1);
  });

  test.each([
    [{ providerConnected: true }, "done"],
    [{ serverKey: true }, "done"],
    [{}, "todo"],
  ] as const)("the provider step with %p is %s", (facts, state) => {
    expect(stateOf({ ...FRESH, ...facts }).provider).toBe(state);
  });

  test.each(["not_started", "building", "failed", "exhausted"] as const)("the base snapshot step is todo while %s, with a detail", (phase) => {
    const step = setupChecklist({ ...FRESH, baseSnapshot: phase }).find((s) => s.id === "base_snapshot");
    expect(step?.state).toBe("todo");
    expect(step?.detail).toBeString();
  });
});

describe("baseSnapshotPhase", () => {
  test.each([
    [null, "not_started"],
    [{ kind: "missing", failures: 0 }, "not_started"],
    [{ kind: "missing", failures: 2 }, "failed"],
    [{ kind: "exhausted", failures: 3 }, "exhausted"],
    [{ kind: "building" }, "building"],
    [{ kind: "ready" }, "ready"],
  ] as const)("%p is %s", (state, phase) => {
    expect(baseSnapshotPhase(state)).toBe(phase);
  });
});
