import { ACTION_REFUSALS, MAX_ATTEMPTS } from "@factory/core";
import { describe, expect, test } from "bun:test";
import { commandMessage, commandNoText, driverMessage, NO_TEXT, noText, retryJobMessage, retryRefusedText } from "./refusals";

describe("refusal text", () => {
  test("retryJob maps each refusal to a message, and a refused intent reads as the disabled control does", () => {
    expect(retryJobMessage({ refusal: "stale_attempt", attempt: 2 })).toBe("Attempt 2 has already started. The page shows it now.");
    expect(retryJobMessage({ refusal: "not_failed", stage: "pr" })).toBe(NO_TEXT.not_failed);
    expect(retryJobMessage({ refusal: "too_many_attempts" })).toBe(NO_TEXT.too_many_attempts);
    expect(retryJobMessage({ refusal: "retry_open", note: "Use the v2 API." })).toBe(`${NO_TEXT.retry_open} The first request's note: “Use the v2 API.”`);
    expect(retryJobMessage({ refusal: "retry_open", note: null })).toBe(NO_TEXT.retry_open);
    expect(retryJobMessage({ refusal: "role" })).toBe(NO_TEXT.role);
    expect(retryJobMessage({ refusal: "job_unknown" })).toBe("This job does not exist.");
    expect(NO_TEXT.too_many_attempts).toContain(String(MAX_ATTEMPTS));
  });

  test("every refusal jobActions can return has its own text", () => {
    const texts = ACTION_REFUSALS.map((no) => NO_TEXT[no]);
    expect(texts.every((t) => t.length > 0)).toBe(true);
    expect(new Set(texts).size).toBe(ACTION_REFUSALS.length);
  });

  test("a refused take over or hand back reads as its disabled control does, and held_by names the driver", () => {
    const refusals = ["role", "not_driver", "not_held", "terminal", "not_started", "merging", "command_open"] as const;
    for (const refusal of refusals) expect(driverMessage({ refusal }, null), refusal).toBe(NO_TEXT[refusal]);
    expect(driverMessage({ refusal: "already_stopped" }, null)).toBe(NO_TEXT.stopping);
    expect(driverMessage({ refusal: "held_by", by: null }, null)).toBe(NO_TEXT.held_by);
    expect(driverMessage({ refusal: "held_by", by: null }, "octocat")).toBe(noText({ no: "held_by" }, "octocat"));
    expect(noText({ no: "held_by" }, "octocat")).toBe("octocat has taken over this job. Only they can do this until they hand it back.");
    expect(noText({ no: "not_driver" }, "octocat")).toBe("Only octocat, who took over, can hand it back.");
    expect(noText({ no: "merging" }, "octocat"), "a name changes only the driver's refusals").toBe(NO_TEXT.merging);
    expect(driverMessage({ refusal: "no_control", stage: "waiting" }, null), "a note at waiting points at the question").toContain("Answer the question");
  });

  test("a refused command reads as the disabled Command box does: take over first, interrupt a live turn, wait for the open command, and held_by names the driver", () => {
    expect(commandNoText({ no: "not_held" }, null)).toBe("Take over to run commands.");
    expect(commandNoText({ no: "turn_live" }, null)).toBe("A turn is running. Interrupt it first.");
    for (const refusal of ["role", "not_held", "terminal", "turn_live", "command_open", "no_sandbox"] as const) expect(commandMessage({ refusal }, null), refusal).toBe(commandNoText({ no: refusal }, null));
    expect(commandMessage({ refusal: "already_stopped" }, null)).toBe(commandNoText({ no: "stopping" }, null));
    expect(commandMessage({ refusal: "held_by", by: null }, "octocat")).toBe("octocat has taken over this job. Only they can do this until they hand it back.");
    expect(commandNoText({ no: "held_by" }, "octocat")).toBe(commandMessage({ refusal: "held_by", by: null }, "octocat"));
    expect(commandMessage({ refusal: "secret_in_command" }, null), "a refused secret says why, not that the job is in the wrong state").toContain("looks like a secret");
    expect(commandMessage({ refusal: "job_unknown" }, null)).toBe("This job does not exist.");
  });

  test("a take over refused for an open merge tells the person how to get the job", () => {
    expect(NO_TEXT.merging).toBe("A merge is in progress. Press Stop to cancel it, or take over when it has its result.");
  });

  test("a refused retry names the close's message and the next step", () => {
    const close = { number: 12, merged: false };
    expect(retryRefusedText({ reason: "close_refused", detail: "Pull request is locked", close })).toBe("PR #12 was not closed: Pull request is locked. Close PR #12 on GitHub, then press Retry again.");
    expect(retryRefusedText({ reason: "close_failed", detail: "502 Bad Gateway", close })).toBe("Closing PR #12 kept failing: 502 Bad Gateway. Close PR #12 on GitHub, then press Retry again.");
    const notOwned = "#174 has commits the factory did not push (head c0a34ec). Close it on GitHub, then press Retry again.";
    expect(retryRefusedText({ reason: "pr_not_owned", detail: notOwned, close: null }), "decideRetry's sentence already names the next step").toBe(notOwned);
    expect(retryRefusedText({ reason: "close_refused", detail: "Pull request is locked.", close })).toBe("PR #12 was not closed: Pull request is locked. Close PR #12 on GitHub, then press Retry again.");
    expect(retryRefusedText({ reason: "close_refused", detail: "Not Found", close: null })).toBe("The PR was not closed: Not Found. Close the PR on GitHub, then press Retry again.");
  });

  test("a close the factory refused itself is not blamed on GitHub", () => {
    const text = retryRefusedText({ reason: "close_refused", detail: "The factory has not observed its own PR's author yet.", close: { number: 31, merged: false } });
    expect(text).toBe("PR #31 was not closed: The factory has not observed its own PR's author yet. Close PR #31 on GitHub, then press Retry again.");
  });

  test("a PR the close found merged reads as merged, with no step to close it and the fact that a new attempt is not told about it", () => {
    const detail = "#40 was merged on GitHub before the factory could close it. Press Retry again to start a new attempt anyway.";
    const text = retryRefusedText({ reason: "close_refused", detail, close: { number: 40, merged: true } });
    expect(text).toBe("PR #40 was merged on GitHub before the factory could close it, so its work is on the base branch. Press Retry again only to start a new attempt anyway. That attempt is not told about PR #40.");
  });
});
