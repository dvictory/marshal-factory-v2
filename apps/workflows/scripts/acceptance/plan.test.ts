import { describe, expect, test } from "bun:test";
import { main } from "./cli";
import type { Scenario } from "./model";
import { plan } from "./plan";
import { SCENARIO_NAMES, SCENARIOS } from "./scenarios";

const noFiles = { readFile: async () => null, writeFile: () => Promise.reject(new Error("a dry run wrote a file")) };

describe("plan", () => {
  test.each(SCENARIO_NAMES)("%s renders one numbered line per step and its spend", (name) => {
    const scenario = SCENARIOS[name] as Scenario;
    const lines = plan(name, scenario);
    expect(lines[0]).toStartWith(`${name} (gate ${scenario.gate}): `);
    expect(lines.slice(1, -1).map((l) => l.trim().split(".")[0])).toEqual(scenario.steps.map((_, i) => String(i + 1)));
    expect(lines.at(-1)).toContain(`${scenario.steps.filter((s) => s.do === "start").length} smokeTurn run`);
  });

  test("the takeover plan steers, takes over, runs a command, then hands back", () => {
    const lines = plan("takeover", SCENARIOS.takeover).join("\n");
    const order = ["steer job", "take over job", "run command on job", "hand back job", "merged"].map((s) => lines.indexOf(s));
    expect(order.every((at) => at > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  test("a plan from a later step keeps the scenario's step numbers", () => {
    const lines = plan("wait-resume", SCENARIOS["wait-resume"], 3);
    expect(lines.slice(1, -1).map((l) => l.trim().split(".")[0])).toEqual(["4", "5", "6", "7"]);
    expect(lines[1]).toContain("answer job: alpha");
    expect(lines.at(-1)).toContain("0 smokeTurn runs");
  });
});

test("a fault cell's plan names the trigger, the fault and its count", () => {
  const lines = plan("crash-web-mid-turn", SCENARIOS["crash-web-mid-turn"] as Scenario);
  expect(lines).toContain("  2. expect job: the latest turn is running within 30m");
  expect(lines).toContain("  3. fault job: restart factory-web.service on the host");
  expect(lines.at(-1)).toBe("  1 smokeTurn run, each a job with model and sandbox spend, and 1 fault against the deployed factory");
});

describe("dry run", () => {
  test("prints every plan and connects to nothing", async () => {
    const printed: string[] = [];
    const connect = () => Promise.reject(new Error("a dry run connected"));
    const code = await main(["run", ...SCENARIO_NAMES, "--dry-run"], {}, { print: (l) => printed.push(l), connect, ...noFiles });
    expect(code).toBe(0);
    expect(printed).toHaveLength(SCENARIO_NAMES.length);
    for (const name of SCENARIO_NAMES) expect(printed.some((p) => p.startsWith(`${name} (gate ${(SCENARIOS[name] as Scenario).gate})`))).toBe(true);
  });

  test("a refused gate exits 2 before connecting", async () => {
    const printed: string[] = [];
    let connected = false;
    const code = await main(["run", "harnesses"], { DATABASE_URL: "postgres://unused" }, { print: (l) => printed.push(l), connect: async () => ((connected = true), Promise.reject(new Error("no"))), ...noFiles });
    expect(code).toBe(2);
    expect(connected).toBe(false);
    expect(printed[0]).toContain("--i-understand-this-costs-money");
  });
});
