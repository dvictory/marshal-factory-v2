import type { Expect, Fault, Scenario, Step } from "./model";

const EXPECT_TEXT: { [K in Expect["kind"]]: (e: Extract<Expect, { kind: K }>) => string } = {
  stage: (e) => `stage is ${e.is}`,
  stageIn: (e) => `stage is ${e.in.join(" or ")}`,
  turnLive: () => "a turn is live",
  turnRunning: () => "the latest turn is running",
  turnsIdle: () => "no turn is live",
  questionOpen: () => "a question is open",
  steerApplied: () => "the last steer is applied",
  driver: (e) => (e.held ? "a driver holds the job" : "no driver holds the job"),
  commandSucceeded: () => "the last command exited 0",
  commandEnded: (e) => `the last command ended ${e.outcome}`,
  merged: () => "merged, and its PR merged on GitHub",
  reverted: () => "exactly one factory revert PR merged",
  noDuplicates: () => "no duplicate PRs, comments, merges or reverts",
  resumed: () => "the answer turn resumed the session of the turn that asked",
  prOpened: () => "its PR is open",
  lastTurnEnded: (e) => `the latest turn ended ${e.outcome}`,
  selfKilled: () => "the crash point fired: the first run took a retry or the turn a revive",
  sandboxSuspended: () => "the idle sandbox was suspended",
  file: (e) => `${e.path} is ${e.present ? "present" : "absent"} on the default branch`,
};

const FAULT_TEXT: { [K in Fault["kind"]]: string } = {
  cancelRun: "cancel the live turn's runTurn run in the queue",
  restartWeb: "restart factory-web.service on the host",
  terminateSandbox: "terminate the live turn's sandbox on the Incus host",
};

const expectText = <K extends Expect["kind"]>(e: Extract<Expect, { kind: K }>) => EXPECT_TEXT[e.kind](e);

export function describe(step: Step): string {
  switch (step.do) {
    case "start":
      return `start ${step.as}${step.harness ? ` on ${step.harness}` : ""}${step.model ? ` (${step.model})` : ""}${step.crashAt ? ` with crashAt ${step.crashAt}` : ""}: ${step.prompt}`;
    case "expect":
      return `expect${step.job ? ` ${step.job}` : ""}: ${step.that.map(expectText).join(", ")}${step.within ? ` within ${step.within}` : ""}${step.poll ? `, polling every ${step.poll}` : ""}`;
    case "control":
      return step.action === "message" ? `steer ${step.job}: ${step.text}` : `${step.action} ${step.job}`;
    case "takeover":
      return `${step.action === "take_over" ? "take over" : "hand back"} ${step.job}`;
    case "command":
      return `run command on ${step.job}${step.crashAt ? ` with crashAt ${step.crashAt}` : ""}: ${step.text}`;
    case "fault":
      return `fault ${step.job}: ${FAULT_TEXT[step.fault.kind]}`;
    case "audit":
      return `audit ${step.job}: auditTurn on every ended turn of the current attempt`;
    case "retry":
      return `retry ${step.job} as a new attempt`;
    case "park":
      return `park for ${step.for} (--wait overrides)`;
    case "answer":
      return `answer ${step.job}${"option" in step ? ` with option ${step.option}` : ""}${step.text ? `: ${step.text}` : ""}`;
  }
}

export function plan(name: string, scenario: Scenario, from = 0): string[] {
  const rest = scenario.steps.slice(from);
  const starts = rest.filter((s) => s.do === "start").length;
  const faults = rest.filter((s) => s.do === "fault").length;
  return [
    `${name} (gate ${scenario.gate}): ${scenario.summary}`,
    ...rest.map((step, i) => `  ${from + i + 1}. ${describe(step)}`),
    `  ${starts} smokeTurn run${starts === 1 ? "" : "s"}, each a job with model and sandbox spend${faults ? `, and ${faults} fault${faults === 1 ? "" : "s"} against the deployed factory` : ""}`,
  ];
}
