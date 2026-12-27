import { describe, expect, test } from "bun:test";
import type { Faults } from "./faults";
import { emptyRepo, fakeClock, fakeOps, JOB, jobView, pull, repo, turnView } from "./fixtures.test-support";
import type { RepoReader } from "./github";
import type { Scenario } from "./model";
import { type Ops, OpsError } from "./ops";
import { type RunOptions, run } from "./runner";
import { BREAK_MAIN, SCENARIOS } from "./scenarios";
import type { RunState } from "./state";

const OPTIONS: RunOptions = { repo: "ski043/marshal-factory-demo", runDeadline: 10 * 3_600_000, pollMs: 30_000, stopAfter: null, waitMs: null, save: null };

const scenario = (steps: Scenario["steps"]): Scenario => ({ gate: "live", summary: "test", steps });

describe("run", () => {
  test("starts a job and polls until the expectation holds", async () => {
    const clock = fakeClock();
    const { ops, calls } = fakeOps([{ stage: "queued" }, { stage: "implementing" }, { stage: "waiting", question: { id: "q_1" } }]);
    const lines: string[] = [];
    const outcome = await run("t", scenario([{ do: "start", as: "a", prompt: "do it" }, { do: "expect", job: "a", that: [{ kind: "questionOpen" }], within: "20m" }]), { ops, repo: emptyRepo, clock, log: (l) => lines.push(l) }, OPTIONS);
    expect(outcome).toEqual({ kind: "passed" });
    expect(calls[0]).toEqual({ task: "smokeTurn", args: [{ prompt: "do it", repo: "ski043/marshal-factory-demo" }] });
    expect(calls.filter((c) => c.task === "jobState")).toHaveLength(3);
    expect(clock.slept).toEqual([30_000, 30_000]);
    expect(lines.some((l) => l.includes(`a is ${JOB}`))).toBe(true);
  });

  test("a failed job stops the wait early with the step, job and stage", async () => {
    const clock = fakeClock();
    const { ops } = fakeOps([{ stage: "implementing" }, { stage: "failed" }]);
    const outcome = await run("t", scenario([{ do: "start", as: "a", prompt: "p" }, { do: "expect", job: "a", that: [{ kind: "stage", is: "merged" }], within: "90m" }]), { ops, repo: emptyRepo, clock, log: () => {} }, OPTIONS);
    expect(outcome).toEqual({ kind: "failed", failures: [{ step: 2, job: "a", stage: "failed", message: "the job failed: stage is failed, expected merged" }] });
    expect(clock.slept).toHaveLength(1);
  });

  test("a deadline produces a failure naming the step and the unmet expectation", async () => {
    const clock = fakeClock();
    const { ops } = fakeOps([{ stage: "implementing" }]);
    const outcome = await run("t", scenario([{ do: "start", as: "a", prompt: "p" }, { do: "expect", job: "a", that: [{ kind: "turnsIdle" }, { kind: "stage", is: "pr" }], within: "5m" }]), { ops, repo: emptyRepo, clock, log: () => {} }, OPTIONS);
    expect(outcome).toEqual({ kind: "failed", failures: [{ step: 2, job: "a", stage: "implementing", message: "stage is implementing, expected pr (waited 300s of 5m)" }] });
    expect(clock.now()).toBeLessThanOrEqual(5 * 60_000);
  });

  test("the run deadline cuts a long within short", async () => {
    const clock = fakeClock();
    const { ops } = fakeOps([{ stage: "implementing" }]);
    const outcome = await run("t", scenario([{ do: "start", as: "a", prompt: "p" }, { do: "expect", job: "a", that: [{ kind: "stage", is: "pr" }], within: "90m" }]), { ops, repo: emptyRepo, clock, log: () => {} }, { ...OPTIONS, runDeadline: 120_000 });
    expect(outcome).toMatchObject({ kind: "failed", failures: [{ step: 2, message: "stage is implementing, expected pr (waited 120s of 90m)" }] });
  });

  test("a refused intent fails its step, and --stop-after skips the rest", async () => {
    const { ops, calls } = fakeOps([{}], { smokeTakeover: () => ({ job: JOB, ok: false, refusal: "not_allowed", driver: null }) });
    const steps: Scenario["steps"] = [{ do: "start", as: "a", prompt: "p" }, { do: "takeover", job: "a", action: "take_over" }, { do: "command", job: "a", text: "true" }];
    const refused = await run("t", scenario(steps), { ops, repo: emptyRepo, clock: fakeClock(), log: () => {} }, OPTIONS);
    expect(refused).toMatchObject({ kind: "failed", failures: [{ step: 2, job: "a" }] });
    expect(calls.map((c) => c.task)).toEqual(["smokeTurn", "smokeTakeover"]);
    expect(await run("t", scenario(steps), { ops, repo: emptyRepo, clock: fakeClock(), log: () => {} }, { ...OPTIONS, stopAfter: 1 })).toEqual({ kind: "passed" });
  });

  test("a command is polled with show until it ends, then checked", async () => {
    const shows: string[] = ["running", "ended"];
    const command = (state: string) => ({ job: JOB, id: "cmd_1", command: { state, ended: state === "ended" ? { outcome: "ok", exit_code: 0 } : null } });
    const { ops, calls } = fakeOps([{}], {
      smokeTakeover: () => ({ job: JOB, ok: true, driver: { by: "act_owner" } }),
      smokeCommand: (args) => (args[0].action === "run" ? { ...command("requested"), ok: true } : command(shows.shift() ?? "ended")) as never,
    });
    const steps: Scenario["steps"] = [
      { do: "start", as: "a", prompt: "p" },
      { do: "takeover", job: "a", action: "take_over" },
      { do: "command", job: "a", text: "git status --short" },
      { do: "expect", job: "a", that: [{ kind: "commandSucceeded" }, { kind: "driver", held: true }] },
    ];
    expect(await run("t", scenario(steps), { ops, repo: emptyRepo, clock: fakeClock(), log: () => {} }, OPTIONS)).toEqual({ kind: "passed" });
    expect(calls.filter((c) => c.task === "smokeCommand").map((c) => (c.args[0] as { action: string }).action)).toEqual(["run", "show", "show"]);
  });

  test("an unbound alias fails the step instead of calling the factory", async () => {
    const { ops, calls } = fakeOps([{}]);
    const outcome = await run("t", scenario([{ do: "control", job: "ghost", action: "interrupt" }]), { ops, repo: emptyRepo, clock: fakeClock(), log: () => {} }, OPTIONS);
    expect(outcome).toMatchObject({ kind: "failed", failures: [{ step: 1, job: "ghost", message: "no job is bound to ghost; start it in an earlier step" }] });
    expect(calls).toEqual([]);
  });
});

describe("transient read errors", () => {
  const flaky = (fails: number) => {
    let left = fails;
    return () => {
      if (left-- > 0) throw new Error("jobState failed: the queue is down");
      return jobView({ stage: "waiting", question: { id: "q_1" } });
    };
  };

  test("a one-shot expectation retries a read error before it fails", async () => {
    const clock = fakeClock();
    const { ops, calls } = fakeOps([], { jobState: flaky(2) as never });
    const steps: Scenario["steps"] = [{ do: "start", as: "a", prompt: "p" }, { do: "expect", job: "a", that: [{ kind: "questionOpen" }] }];
    expect(await run("t", scenario(steps), { ops, repo: emptyRepo, clock, log: () => {} }, OPTIONS)).toEqual({ kind: "passed" });
    expect(calls.filter((c) => c.task === "jobState")).toHaveLength(3);
  });

  test("a read that keeps failing fails a one-shot expectation as a read error, not a miss", async () => {
    const { ops, calls } = fakeOps([], { jobState: flaky(99) as never });
    const steps: Scenario["steps"] = [{ do: "start", as: "a", prompt: "p" }, { do: "expect", job: "a", that: [{ kind: "questionOpen" }] }];
    const outcome = await run("t", scenario(steps), { ops, repo: emptyRepo, clock: fakeClock(), log: () => {} }, OPTIONS);
    expect(outcome).toMatchObject({ kind: "failed", failures: [{ step: 2, message: "read failed 3 times: jobState failed: the queue is down" }] });
    expect(calls.filter((c) => c.task === "jobState")).toHaveLength(3);
  });

  test("a failed command show inside the poll window keeps polling", async () => {
    const command = (state: string) => ({ job: JOB, id: "cmd_1", command: { state, ended: state === "ended" ? { outcome: "ok", exit_code: 0 } : null } });
    const shows: (string | Error)[] = [new Error("smokeCommand failed"), new Error("smokeCommand failed"), new Error("smokeCommand failed"), new Error("smokeCommand failed"), "ended"];
    const { ops } = fakeOps([{}], {
      smokeCommand: (args) => {
        if (args[0].action === "run") return { ...command("requested"), ok: true } as never;
        const next = shows.shift() ?? "ended";
        if (next instanceof Error) throw next;
        return command(next) as never;
      },
    });
    const steps: Scenario["steps"] = [{ do: "start", as: "a", prompt: "p" }, { do: "command", job: "a", text: "true" }, { do: "expect", job: "a", that: [{ kind: "commandSucceeded" }] }];
    expect(await run("t", scenario(steps), { ops, repo: emptyRepo, clock: fakeClock(), log: () => {} }, OPTIONS)).toEqual({ kind: "passed" });
  });
});

describe("revert scenario", () => {
  const merged = jobView({ stage: "merged", pr: { number: 7, state: "merged", head: "abc" } });
  const revertPulls = [pull({ number: 7, head: "factory/d-qey73zrm", merged: true, state: "closed" }), pull({ number: 8, head: "revert-7", title: 'Revert "x" (#7)', body: "<!-- factory:revert:mrg_1 -->", merged: true, state: "closed" })];
  const reader = (sentinel: boolean[]): RepoReader => ({
    read: async (q) => repo({ pulls: q.heads.length || q.reverts ? revertPulls : [], files: Object.fromEntries(q.files.map((f) => [f, f === BREAK_MAIN ? (sentinel.length > 1 ? sentinel.shift() : sentinel[0]) ?? false : true])) }),
  });

  test("a sentinel left on main from an earlier run fails before any job starts", async () => {
    const { ops, calls } = fakeOps([merged]);
    const outcome = await run("revert", SCENARIOS.revert, { ops, repo: reader([true]), clock: fakeClock(), log: () => {} }, OPTIONS);
    expect(outcome).toMatchObject({ kind: "failed", failures: [{ step: 1, message: expect.stringContaining(`${BREAK_MAIN} is present on the default branch, expected absent`) }] });
    expect(calls).toEqual([]);
  });

  test("a stale contents read of the sentinel after the revert is polled, not failed", async () => {
    const { ops } = fakeOps([merged]);
    const outcome = await run("revert", SCENARIOS.revert, { ops, repo: reader([false, true, true, false]), clock: fakeClock(), log: () => {} }, OPTIONS);
    expect(outcome).toEqual({ kind: "passed" });
  });
});

describe("park and answer", () => {
  const HOUR = 3_600_000;
  const QUESTION = "q:turn_1:0";
  const waitThenAnswer: Scenario["steps"] = [
    { do: "start", as: "a", prompt: "ask first" },
    { do: "park", for: "24h" },
    { do: "answer", job: "a", option: 0 },
  ];
  const answering = () => fakeOps([{ stage: "waiting", question: { id: QUESTION } }], { smokeAnswer: () => ({ job: JOB, ok: true }) });
  const recorder = () => {
    const saved: RunState[] = [];
    return { saved, save: async (s: RunState) => void saved.push(s) };
  };

  test("a park that ends before the run deadline sleeps through it and goes on", async () => {
    const clock = fakeClock();
    const { ops, calls } = answering();
    const { saved, save } = recorder();
    const outcome = await run("t", scenario(waitThenAnswer), { ops, repo: emptyRepo, clock, log: () => {} }, { ...OPTIONS, runDeadline: 30 * HOUR, save });
    expect(outcome).toEqual({ kind: "passed" });
    expect(clock.slept).toEqual([24 * HOUR]);
    expect(calls.map((c) => c.task)).toEqual(["smokeTurn", "jobState", "smokeAnswer"]);
    expect(calls.at(-1)?.args).toEqual([{ job: JOB, questionId: QUESTION, option: 0, requestId: expect.any(String) }]);
    expect(saved.map((s) => [s.next, s.resumeAt])).toEqual([
      [1, null],
      [2, 24 * HOUR],
      [2, null],
      [2, null],
      [3, null],
    ]);
    expect(saved[3]?.pendingAnswer).toMatchObject({ step: 2, questionId: QUESTION });
  });

  test("--wait replaces every park's duration", async () => {
    const clock = fakeClock();
    const { ops } = answering();
    expect(await run("t", scenario(waitThenAnswer), { ops, repo: emptyRepo, clock, log: () => {} }, { ...OPTIONS, waitMs: 60_000 })).toEqual({ kind: "passed" });
    expect(clock.slept).toEqual([60_000]);
  });

  test("a park past the run deadline saves where to resume and returns parked", async () => {
    const clock = fakeClock();
    const { ops, calls } = answering();
    const { saved, save } = recorder();
    const outcome = await run("t", scenario(waitThenAnswer), { ops, repo: emptyRepo, clock, log: () => {} }, { ...OPTIONS, runDeadline: 5 * HOUR, save });
    expect(outcome).toEqual({ kind: "parked", resumeAt: 24 * HOUR });
    expect(saved.at(-1)).toMatchObject({ v: 1, scenario: "t", next: 2, bindings: { a: JOB }, resumeAt: 24 * HOUR });
    expect(calls.map((c) => c.task)).toEqual(["smokeTurn"]);
    expect(clock.slept).toEqual([]);
  });

  test("a park past the run deadline with nowhere to save fails instead of losing the job", async () => {
    const { ops } = answering();
    const outcome = await run("t", scenario(waitThenAnswer), { ops, repo: emptyRepo, clock: fakeClock(), log: () => {} }, { ...OPTIONS, runDeadline: 5 * HOUR });
    expect(outcome).toMatchObject({ kind: "failed", failures: [{ step: 2, job: null, message: expect.stringContaining("pass --state") }] });
  });

  test("an answer whose result was lost is sent again with the same request and counts once", async () => {
    const answered = { questionId: QUESTION, option: 0, text: "", by: "ops" };
    let sends = 0;
    const { ops, calls } = fakeOps([{ stage: "waiting", question: { id: QUESTION } }, { stage: "implementing" }], {
      smokeAnswer: () => {
        if (sends++ === 0) throw new Error("smokeAnswer failed: connection reset");
        return { job: JOB, ok: false, refusal: "already_answered", answer: answered };
      },
    });
    const { saved, save } = recorder();
    const steps = scenario([waitThenAnswer[0], waitThenAnswer[2]] as Scenario["steps"]);
    expect(await run("t", steps, { ops, repo: emptyRepo, clock: fakeClock(), log: () => {} }, { ...OPTIONS, save })).toMatchObject({ kind: "failed", failures: [{ step: 2 }] });
    const last = saved.at(-1) as RunState;
    expect(last.next).toBe(1);
    const resumed = await run("t", steps, { ops, repo: emptyRepo, clock: fakeClock(), log: () => {} }, { ...OPTIONS, save }, { next: last.next, bindings: last.bindings, pendingAnswer: last.pendingAnswer });
    expect(resumed).toEqual({ kind: "passed" });
    const sent = calls.filter((c) => c.task === "smokeAnswer").map((c) => c.args[0] as { requestId: string });
    expect(sent).toHaveLength(2);
    expect(sent[0]?.requestId).toBeString();
    expect(sent[1]?.requestId).toBe(sent[0]?.requestId as string);
    expect(saved.at(-1)).toMatchObject({ next: 2, pendingAnswer: null });
  });

  test("an answer refused because someone else answered differently fails", async () => {
    const { ops } = fakeOps([{ stage: "waiting", question: { id: QUESTION } }], {
      smokeAnswer: () => ({ job: JOB, ok: false, refusal: "already_answered", answer: { questionId: QUESTION, option: 1, text: "", by: "user:owner" } }),
    });
    const outcome = await run("t", scenario([waitThenAnswer[0], waitThenAnswer[2]] as Scenario["steps"]), { ops, repo: emptyRepo, clock: fakeClock(), log: () => {} }, OPTIONS);
    expect(outcome).toMatchObject({ kind: "failed", failures: [{ step: 2, message: expect.stringContaining("already_answered") }] });
  });

  test("answering a job with no open question fails without calling smokeAnswer", async () => {
    const { ops, calls } = fakeOps([{ stage: "implementing" }]);
    const outcome = await run("t", scenario([waitThenAnswer[0], waitThenAnswer[2]] as Scenario["steps"]), { ops, repo: emptyRepo, clock: fakeClock(), log: () => {} }, OPTIONS);
    expect(outcome).toMatchObject({ kind: "failed", failures: [{ step: 2, job: "a", stage: "implementing", message: "no question is open to answer (stage implementing)" }] });
    expect(calls.map((c) => c.task)).toEqual(["smokeTurn", "jobState"]);
  });
});

describe("crash steps", () => {
  const SANDBOX = "sbx-live1";
  const live = turnView({ n: 1, state: "running", runId: "trn-live", sandboxId: SANDBOX });

  function fakeFaults(over: Partial<Faults> = {}) {
    const hits: string[] = [];
    const faults: Faults = {
      cancelRun: async (runId) => void hits.push(`cancel ${runId}`),
      restartWeb: async () => void hits.push("restart web"),
      terminateSandbox: async (id) => void hits.push(`terminate ${id}`),
      runAttempts: async (runId) => (hits.push(`attempts ${runId}`), 1),
      sandboxStatus: async (id) => (hits.push(`status ${id}`), "running"),
      runStatus: async (runId) => (hits.push(`run status ${runId}`), "canceled"),
      ...over,
    };
    return { faults, hits };
  }

  const ports = (ops: Ops, faults?: Faults) => ({ ops, repo: emptyRepo, clock: fakeClock(), log: () => {}, ...(faults ? { faults } : {}) });
  const begin: Scenario["steps"] = [{ do: "start", as: "a", prompt: "p" }];

  test("each fault aims at the latest turn's run or sandbox, read from jobState", async () => {
    const { ops } = fakeOps([{ turns: [turnView({ n: 1, id: "turn_old", state: "ended", runId: "trn-old", sandboxId: "sbx-old" }), live] }]);
    const { faults, hits } = fakeFaults();
    const steps: Scenario["steps"] = [
      ...begin,
      { do: "fault", job: "a", fault: { kind: "cancelRun" } },
      { do: "fault", job: "a", fault: { kind: "restartWeb" } },
      { do: "fault", job: "a", fault: { kind: "terminateSandbox" } },
    ];
    expect(await run("t", scenario(steps), ports(ops, faults), OPTIONS)).toEqual({ kind: "passed" });
    expect(hits).toEqual(["cancel trn-live", "run status trn-live", "restart web", `terminate ${SANDBOX}`]);
  });

  test("a fault aims at the run the triggering read saw, even when a later turn is newer", async () => {
    const { ops } = fakeOps([{ turns: [live] }, { turns: [live, turnView({ n: 2, state: "running", runId: "trn-next", sandboxId: "sbx-next" })] }]);
    const { faults, hits } = fakeFaults();
    const steps: Scenario["steps"] = [...begin, { do: "expect", job: "a", that: [{ kind: "turnRunning" }], within: "30m" }, { do: "fault", job: "a", fault: { kind: "cancelRun" } }];
    expect(await run("t", scenario(steps), ports(ops, faults), OPTIONS)).toEqual({ kind: "passed" });
    expect(hits).toEqual(["cancel trn-live", "run status trn-live"]);
  });

  test("a turn that ended between the trigger and the fault fails the cell as inconclusive and hits nothing", async () => {
    const steps = (kind: "cancelRun" | "terminateSandbox"): Scenario["steps"] => [...begin, { do: "expect", job: "a", that: [{ kind: "turnRunning" }], within: "30m" }, { do: "fault", job: "a", fault: { kind } }];
    for (const kind of ["cancelRun", "terminateSandbox"] as const) {
      const { faults, hits } = fakeFaults();
      const { ops } = fakeOps([{ turns: [live] }, { turns: [{ ...live, state: "ended", outcome: "done" }] }]);
      expect(await run("t", scenario(steps(kind)), ports(ops, faults), OPTIONS)).toMatchObject({ kind: "failed", failures: [{ step: 3, message: expect.stringContaining("inconclusive: turn 1 is ended") }] });
      expect(hits).toEqual([]);
    }
  });

  test("a cancel that reached a run already finished fails the cell as inconclusive", async () => {
    const { ops } = fakeOps([{ turns: [live] }]);
    const { faults } = fakeFaults({ runStatus: async () => "succeeded" });
    const steps: Scenario["steps"] = [...begin, { do: "fault", job: "a", fault: { kind: "cancelRun" } }];
    expect(await run("t", scenario(steps), ports(ops, faults), OPTIONS)).toMatchObject({ kind: "failed", failures: [{ step: 2, message: "inconclusive: run trn-live is succeeded after the cancel, so the turn finished before the cancel landed" }] });
  });

  test("a self-kill start that queues the job without a turn fails at once", async () => {
    const { ops, calls } = fakeOps([{}], { smokeTurn: () => ({ job: JOB, attempt: 1, turn: null, runId: null }) });
    const steps: Scenario["steps"] = [{ do: "start", as: "a", prompt: "p", crashAt: "after-attach" }, { do: "expect", job: "a", that: [{ kind: "selfKilled" }], within: "30m" }];
    expect(await run("t", scenario(steps), ports(ops, fakeFaults().faults), OPTIONS)).toMatchObject({ kind: "failed", failures: [{ step: 1, job: "a", message: expect.stringContaining("no slot was free") }] });
    expect(calls.map((c) => c.task)).toEqual(["smokeTurn"]);
  });

  test("the first runTurn run survives a resume, so selfKilled still reads it", async () => {
    const selfKill: Scenario["steps"] = [{ do: "start", as: "a", prompt: "p", crashAt: "after-attach" }, { do: "expect", job: "a", that: [{ kind: "selfKilled" }], within: "2m" }];
    const saved: RunState[] = [];
    const first = fakeOps([{ turns: [turnView({ n: 1, id: "turn_1", state: "running" })] }]);
    await run("t", scenario(selfKill), ports(first.ops, fakeFaults().faults), { ...OPTIONS, save: async (st) => void saved.push(st), stopAfter: 1 });
    const state = saved.at(-1) as RunState;
    expect(state.dispatched).toEqual({ a: { turn: "turn_1", runId: "trn-1" } });
    const { faults, hits } = fakeFaults({ runAttempts: async (runId) => (hits.push(`attempts ${runId}`), 2) });
    const later = fakeOps([{ turns: [turnView({ n: 1, id: "turn_1", state: "running" })] }]);
    expect(await run("t", scenario(selfKill), ports(later.ops, faults), OPTIONS, { next: state.next, bindings: state.bindings, dispatched: state.dispatched })).toEqual({ kind: "passed" });
    expect(hits).toEqual(["attempts trn-1"]);
  });

  test("an expect step with its own poll interval polls at that interval", async () => {
    const clock = fakeClock();
    const { ops } = fakeOps([{ stage: "triage" }, { stage: "implementing" }]);
    const steps: Scenario["steps"] = [...begin, { do: "expect", job: "a", that: [{ kind: "stageIn", in: ["implementing", "verifying"] }], within: "30m", poll: "5s" }];
    expect(await run("t", scenario(steps), { ops, repo: emptyRepo, clock, log: () => {} }, OPTIONS)).toEqual({ kind: "passed" });
    expect(clock.slept).toEqual([5_000]);
  });

  test("a fault with no target, or with no faults port, fails its step and hits nothing", async () => {
    const { ops } = fakeOps([{ turns: [turnView({ n: 1, state: "pending" })] }]);
    const { faults, hits } = fakeFaults();
    const cancel: Scenario["steps"] = [...begin, { do: "fault", job: "a", fault: { kind: "cancelRun" } }];
    expect(await run("t", scenario(cancel), ports(ops, faults), OPTIONS)).toMatchObject({ kind: "failed", failures: [{ step: 2, message: "the latest turn 1 (pending) has no runId to aim at" }] });
    expect(hits).toEqual([]);
    expect(await run("t", scenario(cancel), ports(ops), OPTIONS)).toMatchObject({ kind: "failed", failures: [{ step: 2, message: expect.stringContaining("only a live run builds that client") }] });
  });

  test("a self-kill passes once the first run took a retry or its turn a revive, and names the run when it did not", async () => {
    const selfKill: Scenario["steps"] = [{ do: "start", as: "a", prompt: "p", crashAt: "after-attach" }, { do: "expect", job: "a", that: [{ kind: "selfKilled" }], within: "2m" }];
    const turn = (generation: number) => turnView({ n: 1, id: "turn_1", state: "running", generation });
    const attempts = [1, 2];
    const retried = fakeFaults({ runAttempts: async () => attempts.shift() ?? 2 });
    const { ops, calls } = fakeOps([{ turns: [turn(1)] }]);
    expect(await run("t", scenario(selfKill), ports(ops, retried.faults), OPTIONS)).toEqual({ kind: "passed" });
    expect(calls[0]?.args[0]).toMatchObject({ crashAt: "after-attach" });

    const revived = fakeOps([{ turns: [turn(2)] }]);
    expect(await run("t", scenario(selfKill), ports(revived.ops, fakeFaults().faults), OPTIONS)).toEqual({ kind: "passed" });

    const never = fakeOps([{ turns: [turn(1)] }]);
    expect(await run("t", scenario(selfKill), ports(never.ops, fakeFaults().faults), OPTIONS)).toMatchObject({
      kind: "failed",
      failures: [{ step: 2, message: expect.stringContaining("turn 1 ran once (run trn-1 has 1 attempt, generation 1), so the crash point never fired") }],
    });
  });

  test("sandboxSuspended reads the latest turn's sandbox from the host until it is suspended", async () => {
    const statuses = ["running", "suspending", "suspended"];
    const { faults, hits } = fakeFaults({ sandboxStatus: async (id) => (hits.push(`status ${id}`), statuses.shift() ?? "suspended") });
    const { ops } = fakeOps([{ turns: [{ ...live, state: "ended", outcome: "interrupted" }] }]);
    const steps: Scenario["steps"] = [...begin, { do: "expect", job: "a", that: [{ kind: "sandboxSuspended" }], within: "40m" }];
    expect(await run("t", scenario(steps), ports(ops, faults), OPTIONS)).toEqual({ kind: "passed" });
    expect(hits).toEqual([`status ${SANDBOX}`, `status ${SANDBOX}`, `status ${SANDBOX}`]);
  });

  describe("audit", () => {
    const ended = [turnView({ n: 1, id: "turn_1", state: "ended", outcome: "done", generation: 2 }), turnView({ n: 2, id: "turn_2", attempt: 1, state: "ended", outcome: "done" })];
    const audit: Scenario["steps"] = [...begin, { do: "audit", job: "a" }];

    test("audits every ended turn of the current attempt and passes when each passes", async () => {
      const { ops, calls } = fakeOps([{ turns: [turnView({ n: 1, id: "turn_0", attempt: 0, state: "ended", outcome: "failed_sandbox" }), ...ended, live] }], { auditTurn: () => ({ pass: true, failures: [] }) });
      expect(await run("t", scenario(audit), ports(ops), OPTIONS)).toEqual({ kind: "passed" });
      expect(calls.filter((c) => c.task === "auditTurn").map((c) => c.args)).toEqual([["turn_1"], ["turn_2"]]);
    });

    test("a failed audit fails the step with every failure, by turn", async () => {
      const { ops } = fakeOps([{ turns: ended }], { auditTurn: ([turn]) => (turn === "turn_2" ? { pass: false, failures: ["2 turn.ended facts", "the file's seqs are 1..N"] } : { pass: true, failures: [] }) });
      expect(await run("t", scenario(audit), ports(ops), OPTIONS)).toMatchObject({ kind: "failed", failures: [{ step: 2, message: "audit failed: turn 2: 2 turn.ended facts; turn 2: the file's seqs are 1..N" }] });
    });

    test("a released sandbox skips the audit only when the job has merged", async () => {
      const gone = () => {
        throw new OpsError("auditTurn", "failed", "turn turn_1 has no sandbox to audit");
      };
      const merged = fakeOps([{ turns: ended }, { stage: "merged", turns: ended }], { auditTurn: gone });
      const lines: string[] = [];
      expect(await run("t", scenario(audit), { ...ports(merged.ops), log: (l) => lines.push(l) }, OPTIONS)).toEqual({ kind: "passed" });
      expect(lines.filter((l) => l.includes("AUDIT SKIPPED"))).toHaveLength(2);
      const working = fakeOps([{ stage: "pr", turns: ended }], { auditTurn: gone });
      expect(await run("t", scenario(audit), ports(working.ops), OPTIONS)).toMatchObject({ kind: "failed", failures: [{ step: 2, message: "auditTurn failed: turn turn_1 has no sandbox to audit" }] });
    });

    test("an attempt with no ended turn has nothing to audit", async () => {
      const { ops } = fakeOps([{ turns: [live] }]);
      expect(await run("t", scenario(audit), ports(ops), OPTIONS)).toMatchObject({ kind: "failed", failures: [{ step: 2, message: "attempt 1 has no ended turn to audit" }] });
    });
  });

  test("retry submits smokeRetry and waits until the reactor opens a new attempt", async () => {
    const retry: Scenario["steps"] = [...begin, { do: "retry", job: "a" }];
    const { ops, calls } = fakeOps([{ stage: "failed", attempt: 1 }, { stage: "failed", attempt: 1 }, { stage: "implementing", attempt: 2 }], { smokeRetry: () => ({ job: JOB, ok: true }) });
    expect(await run("t", scenario(retry), ports(ops), OPTIONS)).toEqual({ kind: "passed" });
    expect(calls.map((c) => c.task)).toEqual(["smokeTurn", "jobState", "smokeRetry", "jobState", "jobState"]);
    const refused = fakeOps([{ stage: "failed" }], { smokeRetry: () => ({ job: JOB, ok: false }) });
    expect(await run("t", scenario(retry), ports(refused.ops), OPTIONS)).toMatchObject({ kind: "failed", failures: [{ step: 2 }] });
    const stuck = fakeOps([{ stage: "failed", attempt: 1 }], { smokeRetry: () => ({ job: JOB, ok: true }) });
    expect(await run("t", scenario(retry), ports(stuck.ops), OPTIONS)).toMatchObject({ kind: "failed", failures: [{ step: 2, message: "the retry opened no new attempt: still attempt 1 at stage failed" }] });
  });

  test("a web restart rechecks its trigger and fails as inconclusive when the trigger is gone", async () => {
    const steps: Scenario["steps"] = [...begin, { do: "fault", job: "a", fault: { kind: "restartWeb" }, while: [{ kind: "stage", is: "implementing" }] }];
    const held = fakeFaults();
    expect(await run("t", scenario(steps), ports(fakeOps([{ stage: "implementing" }]).ops, held.faults), OPTIONS)).toEqual({ kind: "passed" });
    expect(held.hits).toEqual(["restart web"]);
    const gone = fakeFaults();
    expect(await run("t", scenario(steps), ports(fakeOps([{ stage: "pr" }]).ops, gone.faults), OPTIONS)).toMatchObject({ kind: "failed", failures: [{ step: 2, message: expect.stringContaining("inconclusive: the trigger no longer holds") }] });
    expect(gone.hits).toEqual([]);
  });
});
