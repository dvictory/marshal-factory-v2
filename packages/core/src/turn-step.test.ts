import { describe, expect, test } from "bun:test";
import { decidePrRevive, decideRevive, type RunStatus } from "./dispatch";
import { AttemptNumber, JobId, RepoFullName, SandboxId, TurnId } from "./ids";
import { RecipeHash } from "./recipe";
import { nextTurnStep, type TurnProgress, type TurnStep, TURN_STATES } from "./turns";

const sandboxId = SandboxId.parse("sbx-abc");
const deadline = new Date("2026-11-24T13:00:00Z");

const recipe = RecipeHash.parse("c".repeat(64));

type Over = { sandbox?: TurnProgress["sandbox"]; workspace?: TurnProgress["workspace"]; setup?: TurnProgress["setup"]; turn?: Partial<TurnProgress["turn"]> };

function progress(over: Over = {}): TurnProgress {
  return {
    job: { id: JobId.parse("dashboard:j1"), key: "D1", repo: RepoFullName.parse("acme/web"), harness: "claude", model: null },
    attempt: AttemptNumber.parse(1),
    attemptVersion: 3,
    sandbox: over.sandbox ?? { state: "attached", name: "fx-a", sandboxId, credential: null },
    baseBranch: "main",
    workspace: over.workspace === undefined ? { path: "/workspace/D1", baseSha: "a".repeat(40) } : over.workspace,
    setup: over.setup ?? { state: "none" },
    turn: {
      id: TurnId.parse("turn_1"),
      n: 1,
      kind: "start",
      prompt: "p",
      model: null,
      resume: null,
      life: { phase: "running", deadline },
      credential: null,
      ingestedSeq: 7,
      finished: null,
      prRequestSeq: null,
      prSettled: false,
      lastReport: null,
      baseRefresh: null,
      ...over.turn,
    },
  };
}

describe("nextTurnStep", () => {
  test.each<[string, Over, TurnStep]>([
    ["a done turn not yet dispatched dispatches openPr", { turn: { life: { phase: "ended", outcome: "done" }, prRequestSeq: 12 } }, { kind: "dispatch_pr", requestSeq: 12 }],
    ["a done turn without pr.requested still dispatches openPr", { turn: { life: { phase: "ended", outcome: "done" } } }, { kind: "dispatch_pr", requestSeq: null }],
    [
      "a done turn whose last report is waiting finishes without dispatch_pr",
      { turn: { life: { phase: "ended", outcome: "done" }, prRequestSeq: 12, lastReport: "waiting" } },
      { kind: "finished", outcome: "done" },
    ],
    ["a done turn that reported waiting and then implementing still dispatches openPr", { turn: { life: { phase: "ended", outcome: "done" }, lastReport: "implementing" } }, { kind: "dispatch_pr", requestSeq: null }],
    ["a done and dispatched turn is finished", { turn: { life: { phase: "ended", outcome: "done" }, prSettled: true } }, { kind: "finished", outcome: "done" }],
    ["a failed turn is finished without a PR", { turn: { life: { phase: "ended", outcome: "failed_lost" } } }, { kind: "finished", outcome: "failed_lost" }],
    ["an ingested driver.finished ends the turn", { turn: { finished: { stop: "end_turn", stoppedBy: null } } }, { kind: "end_turn", outcome: "done" }],
    ["a deadline stop ends the turn stopped_deadline", { turn: { finished: { stop: "stopped", stoppedBy: "deadline" } } }, { kind: "end_turn", outcome: "stopped_deadline" }],
    ["no sandbox reserves one", { sandbox: { state: "none", name: "fx-a" }, workspace: null, turn: { life: { phase: "pending" } } }, { kind: "reserve_sandbox", name: "fx-a" }],
    ["a reserved sandbox with a pending turn attaches", { sandbox: { state: "reserved", name: "fx-a" }, workspace: null, turn: { life: { phase: "pending" } } }, { kind: "attach_sandbox", name: "fx-a" }],
    ["an attached sandbox without a workspace prepares it", { workspace: null, turn: { life: { phase: "pending" } } }, { kind: "prepare_workspace", sandboxId }],
    ["a prepared pending turn starts", { turn: { life: { phase: "pending" } } }, { kind: "start_turn", sandboxId }],
    [
      "a pinned recipe is set up after the workspace is prepared",
      { workspace: null, setup: { state: "pending", recipe }, turn: { life: { phase: "pending" } } },
      { kind: "prepare_workspace", sandboxId },
    ],
    ["a prepared workspace with a pinned recipe runs its setup before the turn starts", { setup: { state: "pending", recipe }, turn: { life: { phase: "pending" } } }, { kind: "setup_workspace", sandboxId, recipe }],
    ["a set-up workspace starts the turn", { setup: { state: "ok", recipe }, turn: { life: { phase: "pending" } } }, { kind: "start_turn", sandboxId }],
    ["a failed setup ends the turn failed_setup without starting it", { setup: { state: "failed", recipe }, turn: { life: { phase: "pending" } } }, { kind: "end_turn", outcome: "failed_setup" }],
    ["a later turn of the attempt does not run setup again", { setup: { state: "ok", recipe }, turn: { n: 2, life: { phase: "pending" } } }, { kind: "start_turn", sandboxId }],
    ["a running turn follows from the stream head with its stored deadline", {}, { kind: "follow", sandboxId, after: 7, deadline }],
    ["a running turn past its deadline still follows: the stream decides the stop", { turn: { life: { phase: "running", deadline: new Date(0) } } }, { kind: "follow", sandboxId, after: 7, deadline: new Date(0) }],
  ])("%s", (_, over, step) => {
    expect(nextTurnStep(progress(over))).toEqual(step);
  });

  test("a terminal turn never repeats a side effect, whatever else the progress holds", () => {
    const ended = progress({ sandbox: { state: "none", name: "fx-a" }, workspace: null, turn: { life: { phase: "ended", outcome: "cancelled" }, finished: { stop: "end_turn", stoppedBy: null } } });
    expect(nextTurnStep(ended)).toEqual({ kind: "finished", outcome: "cancelled" });
  });
});

describe("decideRevive", () => {
  const last = { generation: 2, runId: "trn-2" };
  test.each(TURN_STATES.filter((s) => s === "done" || s === "cancelled" || s === "failed"))("a %s turn is done, whatever its run", (state) => {
    expect(decideRevive({ state, lastDispatch: last }, "running")).toEqual({ kind: "done" });
  });
  test.each<RunStatus>(["pending", "running", "unknown"])("a run that is %s is alive", (run) => {
    expect(decideRevive({ state: "running", lastDispatch: last }, run)).toEqual({ kind: "alive" });
  });
  test.each<RunStatus>(["failed", "canceled", "succeeded"])("a %s run is replaced by the next generation", (run) => {
    expect(decideRevive({ state: "running", lastDispatch: last }, run)).toEqual({ kind: "dispatch", generation: 3 });
  });
  test("a turn never dispatched gets generation 1", () => {
    expect(decideRevive({ state: "pending", lastDispatch: null }, null)).toEqual({ kind: "dispatch", generation: 1 });
  });
});

describe("decidePrRevive", () => {
  test("a PR with no recorded dispatch gets generation 2, never runTurn's generation 1 key", () => {
    expect(decidePrRevive({ opened: false, lastDispatch: null }, null)).toEqual({ kind: "dispatch", generation: 2 });
  });
  test("a failed generation 1 is replaced by generation 2", () => {
    expect(decidePrRevive({ opened: false, lastDispatch: { generation: 1, runId: "trn-1" } }, "failed")).toEqual({ kind: "dispatch", generation: 2 });
  });
  test("an opened PR is done", () => {
    expect(decidePrRevive({ opened: true, lastDispatch: null }, null)).toEqual({ kind: "done" });
  });
});
