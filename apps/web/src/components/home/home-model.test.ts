import { expect, test } from "bun:test";
import { dayPartAt, homeSetupStep, placeholderRange, STARTERS } from "./home-model";

test("every starter has a bracketed placeholder for the composer to select", () => {
  for (const starter of STARTERS) {
    const range = placeholderRange(starter.text);
    expect(range, starter.label).not.toBeNull();
    expect(starter.text.slice(range![0], range![1])).toMatch(/^\[.+\]$/);
  }
  expect(placeholderRange("no brackets")).toBeNull();
});

test("dayPartAt splits the day at 5, 12 and 18, and calls the small hours night", () => {
  expect([0, 4, 5, 11, 12, 17, 18, 23].map(dayPartAt)).toEqual(["night", "night", "morning", "morning", "afternoon", "afternoon", "evening", "evening"]);
});

test("homeSetupStep is the step /setup marks next, and stays quiet when only the first job or an optional step is left", async () => {
  const { setupChecklist } = await import("@factory/core");
  const fresh = { passkey: true, keyBackedUp: true, gitHubApp: false, webhookReady: false, providerConnected: false, serverKey: false, baseSnapshot: "not_started", enabledRepo: false, anyJob: false, linear: "none", slack: "none" } as const;
  expect(homeSetupStep(setupChecklist(fresh))).toMatchObject({ id: "github_app", title: "Create the GitHub App", href: "/setup/github-app" });
  const onlyFirstJob = { ...fresh, gitHubApp: true, webhookReady: true, providerConnected: true, baseSnapshot: "ready", enabledRepo: true } as const;
  expect(homeSetupStep(setupChecklist(onlyFirstJob)), "Home is where the first job is filed").toBeNull();
  expect(homeSetupStep(setupChecklist({ ...onlyFirstJob, anyJob: true })), "optional steps never show").toBeNull();
  expect(homeSetupStep([])).toBeNull();
});
