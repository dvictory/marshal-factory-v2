import { CRASH_POINTS, parseSelfKill } from "../../src/turn/crash";
import type { Duration, Expect, Fault, Scenario, Step } from "./model";

export type Component = "task" | "command" | "web" | "sandbox";

export type Kill =
  | { kind: "selfKill"; crashAt: string }
  | { kind: "commandKill"; crashAt: string }
  | { kind: "fault"; when: Expect; poll?: Duration; fault: Fault; what: string }
  | { kind: "idleSuspend" };

export interface Cell {
  component: Component;
  point: string;
  kill: Kill;
}

const INGEST_SEQ = 5;

/** The runTurn points a self-kill can hit: a retry would reach the others again with the same crashAt and die again. */
const SELF_KILL_POINTS = CRASH_POINTS.filter((point) => {
  try {
    parseSelfKill(point);
    return true;
  } catch {
    return false;
  }
});

const CRASH_PROMPT = (cell: string) => `Append one line to acceptance/crash-${cell}.md (create the file and its folder if missing) that says the ${cell} crash cell passed. Change nothing else.`;
const SLOW_CRASH_PROMPT = (cell: string) => `First run the shell command \`sleep 120\` and wait for it to finish. Then: ${CRASH_PROMPT(cell)}`;
const CRASH_COMMAND_TEXT = "echo acceptance-crash-check";

const turnRunning: Expect = { kind: "turnRunning" };

export const CRASH_MATRIX: readonly Cell[] = [
  ...SELF_KILL_POINTS.map((point): Cell => ({ component: "task", point, kill: { kind: "selfKill", crashAt: point } })),
  { component: "task", point: `ingest-after-commit-seq${INGEST_SEQ}`, kill: { kind: "selfKill", crashAt: `ingest-after-commit@seq${INGEST_SEQ}` } },
  { component: "task", point: "cancel-run", kill: { kind: "fault", when: turnRunning, fault: { kind: "cancelRun" }, what: "The live turn's runTurn run is cancelled, so no retry follows" } },
  { component: "command", point: "before-exec", kill: { kind: "commandKill", crashAt: "before-exec" } },
  { component: "command", point: "after-exit", kill: { kind: "commandKill", crashAt: "after-exit" } },
  { component: "command", point: "after-output-commit-seq1", kill: { kind: "commandKill", crashAt: "after-output-commit@seq1" } },
  {
    component: "web",
    point: "implementing",
    kill: { kind: "fault", when: { kind: "stageIn", in: ["implementing", "verifying"] }, poll: "5s", fault: { kind: "restartWeb" }, what: "factory-web restarts while the job is at implementing or verifying" },
  },
  { component: "web", point: "mid-turn", kill: { kind: "fault", when: turnRunning, fault: { kind: "restartWeb" }, what: "factory-web restarts while the turn runs" } },
  { component: "web", point: "pr", kill: { kind: "fault", when: { kind: "prOpened" }, fault: { kind: "restartWeb" }, what: "factory-web restarts once the job's PR is open" } },
  { component: "sandbox", point: "suspend", kill: { kind: "idleSuspend" } },
  { component: "sandbox", point: "terminate", kill: { kind: "fault", when: turnRunning, fault: { kind: "terminateSandbox" }, what: "The live turn's sandbox is terminated" } },
];

export const cellName = (cell: Cell) => `crash-${cell.component}-${cell.point}`;

const JOB = "job";
const expect = (that: Expect[], within?: Duration): Step => ({ do: "expect", job: JOB, that, ...(within ? { within } : {}) });

const auditThenMerge: Step[] = [expect([{ kind: "prOpened" }], "2h"), { do: "audit", job: JOB }, expect([{ kind: "merged" }], "2h"), expect([{ kind: "noDuplicates" }])];

function scenarioOf(cell: Cell): Scenario {
  const kill = cell.kill;
  const waitsForRunningTurn = kill.kind === "commandKill" || kill.kind === "idleSuspend" || (kill.kind === "fault" && kill.when.kind === "turnRunning");
  const prompt = (waitsForRunningTurn ? SLOW_CRASH_PROMPT : CRASH_PROMPT)(`${cell.component}-${cell.point}`);
  const crash = (summary: string, steps: Step[]): Scenario => ({ gate: "crash", summary, steps });
  switch (kill.kind) {
    case "selfKill":
      return crash(`runTurn SIGKILLs itself at ${kill.crashAt}; a retry or a revive finishes the turn, the audit passes, and the job merges once.`, [
        { do: "start", as: JOB, prompt, crashAt: kill.crashAt },
        expect([{ kind: "selfKilled" }], "30m"),
        ...auditThenMerge,
      ]);
    case "commandKill":
      return crash(`During a takeover, runCommand SIGKILLs itself at ${kill.crashAt}; the reactor ends the command lost, the next command succeeds, and the job merges once.`, [
        { do: "start", as: JOB, prompt },
        expect([turnRunning], "20m"),
        { do: "takeover", job: JOB, action: "take_over" },
        expect([{ kind: "turnsIdle" }], "15m"),
        { do: "command", job: JOB, text: CRASH_COMMAND_TEXT, crashAt: kill.crashAt },
        expect([{ kind: "commandEnded", outcome: "lost" }]),
        { do: "command", job: JOB, text: "git status --short" },
        expect([{ kind: "commandSucceeded" }]),
        { do: "takeover", job: JOB, action: "hand_back" },
        ...auditThenMerge,
      ]);
    case "idleSuspend":
      return crash("During a takeover, the worker suspends the idle sandbox; after the hand back the next turn resumes it, and the job merges once.", [
        { do: "start", as: JOB, prompt },
        expect([turnRunning], "20m"),
        { do: "takeover", job: JOB, action: "take_over" },
        expect([{ kind: "turnsIdle" }], "15m"),
        expect([{ kind: "sandboxSuspended" }], "40m"),
        { do: "takeover", job: JOB, action: "hand_back" },
        ...auditThenMerge,
      ]);
    case "fault": {
      const trigger: Step = { do: "expect", job: JOB, that: [kill.when], within: "30m", ...(kill.poll ? { poll: kill.poll } : {}) };
      const begin: Step[] = [{ do: "start", as: JOB, prompt }, trigger, { do: "fault", job: JOB, fault: kill.fault, while: [kill.when] }];
      if (kill.fault.kind !== "terminateSandbox") return crash(`${kill.what}; the audit passes, and the job merges once.`, [...begin, ...auditThenMerge]);
      return crash(`${kill.what}; the turn ends failed_sandbox, and a retry merges once. No audit, because the sandbox is gone.`, [
        ...begin,
        expect([{ kind: "lastTurnEnded", outcome: "failed_sandbox" }, { kind: "stage", is: "failed" }], "20m"),
        { do: "retry", job: JOB },
        expect([{ kind: "merged" }], "2h"),
        expect([{ kind: "noDuplicates" }]),
      ]);
    }
  }
}

export const CRASH_SCENARIOS: Readonly<Record<string, Scenario>> = Object.fromEntries(CRASH_MATRIX.map((cell) => [cellName(cell), scenarioOf(cell)]));
