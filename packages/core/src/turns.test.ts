import { describe, expect, test } from "bun:test";
import { turnPrompt } from "./prompts";
import { controlIdOf } from "./controls";
import { AttemptNumber, JobId, RepoFullName, SandboxId, TurnId } from "./ids";
import { canTurnTransition, isTerminalTurn, TURN_KINDS, nextTurnStep, OUTCOMES, outcomeOf, StopReason, TURN_STATES, TurnOutcome, type TurnProgress, type TurnState } from "./turns";

const allowed: [TurnState, TurnState][] = [
  ["pending", "running"],
  ["pending", "cancelled"],
  ["pending", "failed"],
  ["running", "done"],
  ["running", "cancelled"],
  ["running", "failed"],
];

describe("turn states", () => {
  test("exactly these moves are allowed", () => {
    const every = TURN_STATES.flatMap((from) => TURN_STATES.map((to): [TurnState, TurnState] => [from, to]));
    expect(every.filter(([from, to]) => canTurnTransition(from, to))).toEqual(allowed);
  });

  test.each(["done", "cancelled", "failed"] as const)("%s is terminal and has no exits", (state) => {
    expect(isTerminalTurn(state)).toBe(true);
    expect(TURN_STATES.filter((to) => canTurnTransition(state, to))).toEqual([]);
  });

  test("pending and running are not terminal", () => {
    expect(isTerminalTurn("pending")).toBe(false);
    expect(isTerminalTurn("running")).toBe(false);
  });

  test("a turn never goes back to pending or reruns", () => {
    expect(TURN_STATES.filter((from) => canTurnTransition(from, "pending"))).toEqual([]);
    expect(canTurnTransition("running", "running")).toBe(false);
  });
});

describe("turn outcomes", () => {
  test("outcomeOf is total over StopReason and every outcome lands in a state reachable from running", () => {
    for (const stop of StopReason.options) {
      const outcome = outcomeOf({ stop, stoppedBy: null });
      expect(canTurnTransition("running", OUTCOMES[outcome].state)).toBe(true);
    }
    for (const outcome of TurnOutcome.options) expect(canTurnTransition("running", OUTCOMES[outcome].state)).toBe(true);
  });

  test("a stop by the deadline control fails the job; any other stop only cancels the turn", () => {
    expect(outcomeOf({ stop: "stopped", stoppedBy: "deadline" })).toBe("stopped_deadline");
    expect(OUTCOMES.stopped_deadline.failsJobWith).toBe("turn_failed");
    expect(OUTCOMES.cancelled.failsJobWith).toBe("stop");
    expect(outcomeOf({ stop: "stopped", stoppedBy: "job_stopped" })).toBe("cancelled");
    expect(outcomeOf({ stop: "end_turn", stoppedBy: null })).toBe("done");
    expect(outcomeOf({ stop: "agent_exited", stoppedBy: null })).toBe("failed_agent");
  });

  test("outcomeOf maps an interrupt id to interrupted, which fails no job and dispatches no openPr", () => {
    const interrupt = controlIdOf("interrupt", new Date("2026-11-27T10:00:00Z"), "req-1");
    const outcome = outcomeOf({ stop: "stopped", stoppedBy: interrupt });
    expect(outcome).toBe("interrupted");
    expect(OUTCOMES.interrupted).toEqual({ state: "cancelled", failsJobWith: null });
    const ended: TurnProgress = {
      job: { id: JobId.parse("dashboard:j1"), key: "D1", repo: RepoFullName.parse("acme/web"), harness: "claude", model: null },
      attempt: AttemptNumber.parse(1),
      attemptVersion: 3,
      sandbox: { state: "attached", name: "fx-a", sandboxId: SandboxId.parse("sbx-abc"), credential: null },
      baseBranch: "main",
      workspace: { path: "/workspace/D1", baseSha: "a".repeat(40) },
      setup: { state: "none" },
      turn: {
        id: TurnId.parse("turn_1"),
        n: 1,
        kind: "start",
        prompt: "p",
        model: null,
        resume: null,
        life: { phase: "ended", outcome },
        credential: null,
        ingestedSeq: 9,
        finished: { stop: "stopped", stoppedBy: interrupt },
        prRequestSeq: 8,
        prSettled: false,
        lastReport: "verifying",
        baseRefresh: null,
      },
    };
    expect(nextTurnStep(ended)).toEqual({ kind: "finished", outcome: "interrupted" });
  });

  test("a steer whose cancel the agent ignored ends interrupted; a stop or an unknown id still cancels", () => {
    const at = new Date("2026-11-27T10:00:00Z");
    expect(outcomeOf({ stop: "stopped", stoppedBy: controlIdOf("steer", at, "r") })).toBe("interrupted");
    expect(outcomeOf({ stop: "stopped", stoppedBy: controlIdOf("stop", at, "r") })).toBe("cancelled");
    expect(outcomeOf({ stop: "stopped", stoppedBy: "ops-stop-1764237600000" })).toBe("cancelled");
    expect(outcomeOf({ stop: "stopped", stoppedBy: null })).toBe("cancelled");
  });
});

test("TURN_KINDS has no nudge or handback, and TASK_MAX is unchanged", () => {
  expect(TURN_KINDS).toEqual(["start", "answer", "steer", "ci_fix", "conflict", "changes"]);
  expect(Math.max(...TURN_KINDS.map((kind) => turnPrompt(kind, "").length)), "the longest opener, which TASK_MAX follows, is conflict's").toBe(turnPrompt("conflict", "").length);
});
