import { createDatabase } from "@factory/db";
import { sandboxClient } from "../../src/services";
import { type Args, gateRefusal, parseArgs } from "./args";
import { systemClock } from "./clock";
import { repoReader } from "./github";
import type { Scenario } from "./model";
import { hostFaults, localFaults, queueControl, spawnCommand } from "./faults";
import { opsClient, queuedRunTask } from "./ops";
import { plan } from "./plan";
import { type Outcome, type Ports, type Resume, run } from "./runner";
import { SCENARIOS } from "./scenarios";
import { decodeState, encodeState, parkDecision, remainingBudget } from "./state";

type Env = Record<string, string | undefined>;

export const DEFAULT_REPO = "ski043/marshal-factory-demo";

export interface Io {
  print(line: string): void;
  connect(env: Env, local: boolean): Promise<Ports>;
  readFile(path: string): Promise<string | null>;
  writeFile(path: string, text: string): Promise<void>;
}

export const EXIT = { passed: 0, failed: 1, refused: 2, parked: 3, notYet: 75 } as const;
type Exit = (typeof EXIT)[keyof typeof EXIT];

type Live = Exclude<Args, { kind: "list" } | { usage: string }>;

const iso = (ms: number) => new Date(ms).toISOString();

async function connectOrRefuse(env: Env, args: Live, io: Io): Promise<Ports | null> {
  try {
    return await io.connect(env, args.local);
  } catch (error) {
    io.print(error instanceof Error ? error.message : String(error));
    return null;
  }
}

function report(outcomes: readonly [string, Outcome][], args: Live, io: Io): Exit {
  io.print("");
  for (const [name, outcome] of outcomes) {
    if (outcome.kind === "passed") io.print(`PASS  ${name}${args.stopAfter ? ` (steps 1-${args.stopAfter})` : ""}`);
    else if (outcome.kind === "parked") io.print(`PARK  ${name}  until ${iso(outcome.resumeAt)}; after that, run: resume --state ${args.statePath}`);
    else for (const f of outcome.failures) io.print(`FAIL  ${name}  step ${f.step}${f.job ? `  job ${f.job}` : ""}${f.stage ? `  stage ${f.stage}` : ""}  ${f.message}`);
  }
  if (outcomes.some(([, o]) => o.kind === "failed")) return EXIT.failed;
  return outcomes.some(([, o]) => o.kind === "parked") ? EXIT.parked : EXIT.passed;
}

export async function main(argv: readonly string[], env: Env, io: Io, scenarios: Readonly<Record<string, Scenario>> = SCENARIOS): Promise<Exit> {
  const args = parseArgs(argv, env, scenarios);
  if ("usage" in args) {
    io.print(args.usage);
    return EXIT.refused;
  }
  if (args.kind === "list") {
    const width = Math.max(...Object.keys(scenarios).map((name) => name.length));
    for (const [name, s] of Object.entries(scenarios)) io.print(`${name.padEnd(width)}  ${s.gate.padEnd(5)}  ${s.summary}`);
    return EXIT.passed;
  }
  const repo = env.ACCEPTANCE_REPO || DEFAULT_REPO;
  const save = args.statePath === null ? null : async (state: Parameters<typeof encodeState>[0]) => io.writeFile(args.statePath as string, encodeState(state));
  const options = (runDeadline: number) => ({ repo, runDeadline, pollMs: args.pollMs, stopAfter: args.stopAfter, waitMs: args.waitMs, save });

  if (args.kind === "resume") {
    const text = await io.readFile(args.statePath);
    const loaded = text === null ? { refused: `no state file at ${args.statePath}` } : decodeState(text, scenarios);
    if ("refused" in loaded) {
      io.print(loaded.refused);
      return EXIT.refused;
    }
    const { state, scenario } = loaded;
    const refused = gateRefusal(state.scenario, scenario, args, env);
    if (refused) {
      io.print(refused);
      return EXIT.refused;
    }
    const bindings = Object.entries(state.bindings).map(([alias, job]) => `${alias}=${job}`).join(", ") || "none";
    io.print(`resume ${state.scenario} at step ${state.next + 1}${state.resumeAt !== null ? `, not before ${iso(state.resumeAt)}` : ""}; jobs: ${bindings}`);
    if (args.dryRun) {
      io.print(plan(state.scenario, scenario, state.next).join("\n"));
      return EXIT.passed;
    }
    const ports = await connectOrRefuse(env, args, io);
    if (!ports) return EXIT.refused;
    const runDeadline = ports.clock.now() + args.deadlineMs;
    if (state.resumeAt !== null) {
      const decision = parkDecision(ports.clock.now(), state.resumeAt, runDeadline, remainingBudget(scenario.steps, state.next));
      if (decision.kind === "park") {
        io.print(`not yet: ${state.scenario} resumes at ${iso(state.resumeAt)}, too late for its remaining steps before this run's deadline`);
        return EXIT.notYet;
      }
      if (decision.ms > 0) {
        io.print(`sleeping until ${iso(state.resumeAt)}`);
        await ports.clock.sleep(decision.ms);
      }
    }
    const from: Resume = { next: state.next, bindings: state.bindings, dispatched: state.dispatched, pendingAnswer: state.pendingAnswer };
    return report([[state.scenario, await run(state.scenario, scenario, ports, options(runDeadline), from)]], args, io);
  }

  if (args.dryRun) {
    for (const name of args.scenarios) io.print(plan(name, scenarios[name] as Scenario).join("\n"));
    return EXIT.passed;
  }
  const ports = await connectOrRefuse(env, args, io);
  if (!ports) return EXIT.refused;
  const runDeadline = ports.clock.now() + args.deadlineMs;
  const outcomes: [string, Outcome][] = [];
  for (const name of args.scenarios) outcomes.push([name, await run(name, scenarios[name] as Scenario, ports, options(runDeadline))]);
  return report(outcomes, args, io);
}

async function connect(env: Env, local: boolean): Promise<Ports> {
  if (!env.DATABASE_URL) throw new Error(local ? "--local needs DATABASE_URL; load .verify/current/env" : "a live run needs the factory's DATABASE_URL; run it on the host");
  const repo = repoReader(env.ACCEPTANCE_REPO || DEFAULT_REPO, env.ACCEPTANCE_GITHUB_TOKEN || null);
  const database = createDatabase(env.DATABASE_URL, 2);
  const runs = queueControl(database.db);
  const faults = local ? localFaults(runs) : hostFaults({ env, runs, sandboxes: sandboxClient(database, env), command: spawnCommand });
  return { ops: opsClient(queuedRunTask(database.db)), repo, clock: systemClock, log: (line) => console.log(line), faults };
}

const readFile = async (path: string) => {
  const file = Bun.file(path);
  return (await file.exists()) ? file.text() : null;
};

const writeFile = async (path: string, text: string) => void (await Bun.write(path, text));

if (import.meta.main) process.exit(await main(Bun.argv.slice(2), process.env, { print: (line) => console.log(line), connect, readFile, writeFile }));
