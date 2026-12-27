import { parseLine } from "@factory/events";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { RECIPE_PATH, type TurnId } from "@factory/core";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { basename, dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { AgentPid, CHECKOUT_ENV, REPORT_SOCKET_ENV, type ReportReply, fingerprintOf, SCREENSHOTS_ENV, StartResult, StoredTurnInput, TurnInput, type TurnPaths } from "../protocol";
import { alive, CLAIMER, type DriverRoot, driverRoot, ENV_AGENT, FIXTURE_LLM_TOKEN, HOSTILE_AGENT, LEAKY_AGENT, runDriverCommand, STUBBORN_AGENT } from "./fixtures/root";
import { TURN_LIMITS } from "./limits";
import { LogWriter } from "./log";
import { Secrets } from "./secrets";

let root: DriverRoot;
beforeAll(async () => {
  root = await driverRoot();
});
afterAll(() => root.dispose());

const blockingAgent = (marker: string) => ({
  FACTORY_AGENT_COMMAND: JSON.stringify(["bash", "-c", `echo $$ >> '${marker}'; exec cat > /dev/null`]),
  FACTORY_AGENT_USER: "",
  FACTORY_WORKSPACE_ROOT: root.workspace,
});

async function waitFor(predicate: () => boolean, ms = 10_000) {
  const end = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > end) throw new Error("timed out");
    await sleep(20);
  }
}

function ask(socket: string, line: string): Promise<ReportReply> {
  return new Promise((resolve, reject) => {
    let out = "";
    const previous = process.cwd();
    process.chdir(dirname(socket));
    const connection = createConnection({ path: basename(socket) }, () => connection.write(line));
    process.chdir(previous);
    connection.setEncoding("utf8");
    connection.on("data", (d: string) => (out += d));
    connection.on("error", reject);
    connection.on("close", () => resolve(JSON.parse(out) as ReportReply));
  });
}

const logLines = (paths: TurnPaths) =>
  readFileSync(paths.log, "latin1")
    .split("\n")
    .filter(Boolean)
    .map((l) => parseLine(l));

const PNG_START = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

function screenshotsDir(name: string): string {
  const dir = `${root.workspace}/.screenshots/${name}`;
  mkdirSync(dir, { recursive: true });
  return dir;
}

describe("reap", () => {
  test("a corrupt input.json still lets reap stop the agent and the driver", async () => {
    const { turn, paths } = root.turn(true);
    const marker = `${paths.dir}/spawned`;
    expect(StartResult.parse(JSON.parse((await runDriverCommand(root, ["start", turn], blockingAgent(marker))).stdout)).kind).toBe("started");
    await waitFor(() => Bun.file(marker).size > 0);
    const agentPid = Number(readFileSync(marker, "utf8").trim());
    writeFileSync(paths.input, "{not json", { mode: 0o600 });
    const reaped = await runDriverCommand(root, ["reap", turn]);
    expect(JSON.parse(reaped.stdout)).toEqual({ agent: "terminated", driver: "terminated", strays: 0 });
    await waitFor(() => !alive(agentPid), 5_000);
  });
});

describe("the claim", () => {
  test("20 concurrent claimants: exactly one claims the turn", async () => {
    const { turn } = root.turn();
    const results = await Promise.all(
      Array.from({ length: 20 }, async () => {
        const child = Bun.spawn(["bun", CLAIMER, root.root, turn], { stdout: "pipe" });
        return new Response(child.stdout).text();
      }),
    );
    expect(results.filter((r) => r === "claimed")).toHaveLength(1);
    expect(results.filter((r) => r === "taken")).toHaveLength(19);
  });

  test("two concurrent starts spawn one driver and one agent; a third reports running; reap stops both", async () => {
    const { turn, paths } = root.turn(true);
    const marker = `${paths.dir}/spawned`;
    const env = blockingAgent(marker);
    const starts = await Promise.all([runDriverCommand(root, ["start", turn], env), runDriverCommand(root, ["start", turn], env)]);
    const results = starts.map((s) => StartResult.parse(JSON.parse(s.stdout)));
    expect(results.map((r) => r.kind).sort()).toEqual(["running", "started"]);
    await waitFor(() => Bun.file(marker).size > 0);
    await sleep(300);
    expect(readFileSync(marker, "utf8").trim().split("\n")).toHaveLength(1);
    expect(StartResult.parse(JSON.parse((await runDriverCommand(root, ["start", turn], env)).stdout)).kind).toBe("running");

    const reaped = JSON.parse((await runDriverCommand(root, ["reap", turn])).stdout);
    expect(reaped).toEqual({ agent: "terminated", driver: "terminated", strays: 0 });
    expect(StartResult.parse(JSON.parse((await runDriverCommand(root, ["start", turn], env)).stdout)).kind).toBe("lost");
    expect(readFileSync(marker, "utf8").trim().split("\n")).toHaveLength(1);
  });

  test("start without input.json reports no_input and spawns nothing", async () => {
    const { turn, paths } = root.turn();
    expect(JSON.parse((await runDriverCommand(root, ["start", turn])).stdout)).toEqual({ kind: "no_input" });
    expect(await Bun.file(paths.owner).exists()).toBe(false);
  });

  test("driver.err is root's alone at 0600, and a start_failed detail read from it holds no secret of the turn", async () => {
    const { turn, paths } = root.turn(true);
    writeFileSync(paths.err, `agent said ${FIXTURE_LLM_TOKEN}\n`, { mode: 0o644 });
    chmodSync(paths.dir, 0o555);
    try {
      const started = StartResult.parse(JSON.parse((await runDriverCommand(root, ["start", turn])).stdout));
      expect(started).toMatchObject({ kind: "start_failed", detail: expect.stringContaining("agent said [redacted]") });
      expect(JSON.stringify(started)).not.toContain(FIXTURE_LLM_TOKEN);
      expect(statSync(paths.err).mode & 0o777).toBe(0o600);
    } finally {
      chmodSync(paths.dir, 0o755);
    }
  }, 30_000);
});

describe("stop", () => {
  test("a stop past the cancel deadline kills the agent and its tool in its own process group before the turn ends stopped", async () => {
    const { turn, paths } = root.turn(true);
    const toolPidFile = `${paths.dir}/tool.pid`;
    const env = {
      FACTORY_AGENT_COMMAND: JSON.stringify(["bun", STUBBORN_AGENT, toolPidFile]),
      FACTORY_AGENT_USER: "",
      FACTORY_WORKSPACE_ROOT: root.workspace,
      FACTORY_CANCEL_GRACE_MS: "300",
    };
    expect(StartResult.parse(JSON.parse((await runDriverCommand(root, ["start", turn], env)).stdout)).kind).toBe("started");
    await waitFor(() => existsSync(toolPidFile) && Bun.file(toolPidFile).size > 0);
    const tool = Number(readFileSync(toolPidFile, "utf8"));
    const agent = AgentPid.parse(JSON.parse(readFileSync(paths.agentPid, "utf8")));
    expect(alive(tool)).toBe(true);
    expect(tool).not.toBe(agent.pgid);

    writeFileSync(`${paths.control}/0001.json`, JSON.stringify({ type: "stop", control_id: "deadline", reason: "deadline" }));
    await waitFor(() => logLines(paths).some((l) => l.kind === "event" && l.event.type === "driver.finished"));
    expect(logLines(paths).at(-1)).toMatchObject({ event: { type: "driver.finished", payload: { stop: "stopped", stopped_by: "deadline", error: "the agent did not stop within 0.3 s of session/cancel" } } });
    await waitFor(() => !alive(tool) && !alive(agent.pgid), 1_000);
  });

  test("the driver exits promptly after a stop while a report connection sits open and silent", async () => {
    const { turn, paths } = root.turn(true);
    const started = StartResult.parse(JSON.parse((await runDriverCommand(root, ["start", turn], blockingAgent(`${paths.dir}/spawned`))).stdout));
    if (started.kind !== "started") throw new Error(`start: ${started.kind}`);
    await waitFor(() => existsSync(paths.socket));
    const previous = process.cwd();
    process.chdir(dirname(paths.socket));
    const silent = createConnection({ path: basename(paths.socket) });
    process.chdir(previous);
    silent.on("error", () => {});
    const closed = new Promise((resolve) => silent.once("close", resolve));
    await new Promise((resolve) => silent.once("connect", resolve));

    writeFileSync(`${paths.control}/0001.json`, JSON.stringify({ type: "stop", control_id: "job-stop-1", reason: "job_stopped" }));
    await waitFor(() => !alive(started.pid), 2_000);
    await closed;
  });
});

describe("the end of a turn", () => {
  async function startLeaky(mode: "crash" | "exit_on_cancel" | "end_turn") {
    const { turn, paths } = root.turn(true);
    const pidFile = `${paths.dir}/tool.pids`;
    const seen = `${paths.dir}/tool.saw-finished`;
    const env = { FACTORY_AGENT_COMMAND: JSON.stringify(["bun", LEAKY_AGENT, mode, pidFile, paths.log, seen]), FACTORY_AGENT_USER: "", FACTORY_WORKSPACE_ROOT: root.workspace };
    const started = StartResult.parse(JSON.parse((await runDriverCommand(root, ["start", turn], env)).stdout));
    if (started.kind !== "started") throw new Error(`start: ${started.kind}`);
    await waitFor(() => existsSync(pidFile) && Bun.file(pidFile).size > 0);
    const { runner, tool, runnerGroup, toolGroup } = JSON.parse(readFileSync(pidFile, "utf8")) as { runner: number; tool: number; runnerGroup: number; toolGroup: number };
    expect(toolGroup, "the tool runs in its own process group").toBe(tool);
    expect(runnerGroup, "the runner stays in the agent's group").toBe(AgentPid.parse(JSON.parse(readFileSync(paths.agentPid, "utf8"))).pgid);
    return { paths, driver: started.pid, runner, tool, seen };
  }

  async function afterTheTurn({ paths, driver, runner, tool, seen }: Awaited<ReturnType<typeof startLeaky>>) {
    await waitFor(() => existsSync(paths.log) && readFileSync(paths.log, "latin1").includes('"driver.finished"'), 15_000);
    await waitFor(() => !alive(driver), 2_000);
    return { toolSawTerminalLine: existsSync(seen), alive: [runner, tool].map(alive) };
  }

  test("an agent that crashes while its tool runs in its own process group: the tool is gone before driver.finished is written", async () => {
    const turn = await startLeaky("crash");
    expect(await afterTheTurn(turn)).toEqual({ toolSawTerminalLine: false, alive: [false, false] });
    expect(logLines(turn.paths).at(-1)).toMatchObject({ event: { type: "driver.finished", payload: { stop: "agent_exited", error: "agent exited (code 3)" } } });
  });

  test("an agent that exits during cancelling: its tool is gone before driver.finished stopped is written", async () => {
    const turn = await startLeaky("exit_on_cancel");
    writeFileSync(`${turn.paths.control}/0001.json`, JSON.stringify({ type: "stop", control_id: "job-stop-1", reason: "job_stopped" }));
    expect(await afterTheTurn(turn)).toEqual({ toolSawTerminalLine: false, alive: [false, false] });
    expect(logLines(turn.paths).at(-1)).toMatchObject({ event: { type: "driver.finished", payload: { stop: "stopped", stopped_by: "job-stop-1", error: null } } });
  });

  test("a turn that ends end_turn with a background process left: it is gone before driver.finished is written", async () => {
    const turn = await startLeaky("end_turn");
    expect(await afterTheTurn(turn)).toEqual({ toolSawTerminalLine: false, alive: [false, false] });
    expect(logLines(turn.paths).at(-1)).toMatchObject({ event: { type: "driver.finished", payload: { stop: "end_turn" } } });
  });
});

describe("a hostile agent", () => {
  async function runHostile(mode: string, args: string[] = [], env: Record<string, string> = {}) {
    const { turn, paths } = root.turn(true);
    const agentEnv = { FACTORY_AGENT_COMMAND: JSON.stringify(["node", HOSTILE_AGENT, mode, ...args]), FACTORY_AGENT_USER: "", FACTORY_WORKSPACE_ROOT: root.workspace, ...env };
    expect(StartResult.parse(JSON.parse((await runDriverCommand(root, ["start", turn], agentEnv)).stdout)).kind).toBe("started");
    await waitFor(() => existsSync(paths.log) && readFileSync(paths.log, "latin1").includes('"driver.finished"'), 30_000);
    return { paths, log: readFileSync(paths.log, "latin1") };
  }

  test("an agent that ignores stdin EOF, as codex-acp does, is gone once the turn ends", async () => {
    const pidFile = `${root.workspace}/deaf.pid`;
    const { log } = await runHostile("deaf", [pidFile]);
    expect(log).toContain('"stop":"end_turn"');
    const pid = Number(readFileSync(pidFile, "utf8"));
    await waitFor(() => !alive(pid), 5_000);
  });

  test("a secret value the driver holds never reaches the log, from tool input, tool output or a message", async () => {
    const key = "correct-horse-battery-staple-9";
    const password = "hunter2hunter2";
    const { paths, log } = await runHostile("leak", [key, password], { ANTHROPIC_API_KEY: key, SERVICE_DB_PASSWORD: password });
    expect(log).not.toContain(key);
    expect(log).not.toContain(password);
    const events = logLines(paths).flatMap((l) => (l.kind === "event" ? [l.event] : []));
    expect(events.find((e) => e.type === "tool.finished")).toMatchObject({ payload: { output: "SECRET=[redacted]\n[redacted]" } });
    expect(events.find((e) => e.type === "tool.started")).toMatchObject({ payload: { title: "echo [redacted]", input: '{"command":"echo [redacted]"}' } });
    expect(events.find((e) => e.type === "agent.message")).toMatchObject({ payload: { text: expect.stringContaining("I found [redacted].") } });
    expect(events.at(-1)).toMatchObject({ type: "driver.finished", payload: { stop: "end_turn" } });
  });

  test("the turn's model token from input.json never reaches the log, though the driver's own env does not hold it", async () => {
    const { paths, log } = await runHostile("leak", [FIXTURE_LLM_TOKEN]);
    expect(log).not.toContain(FIXTURE_LLM_TOKEN);
    const events = logLines(paths).flatMap((l) => (l.kind === "event" ? [l.event] : []));
    expect(events.find((e) => e.type === "tool.finished")).toMatchObject({ payload: { output: "SECRET=[redacted]\n[redacted]" } });
    expect(events.find((e) => e.type === "agent.message")).toMatchObject({ payload: { text: expect.stringContaining("I found [redacted].") } });
  });

  test("an agent that floods the log ends the turn at the line cap instead of filling the disk", async () => {
    const { paths } = await runHostile("line_flood");
    const lines = logLines(paths);
    expect(lines.length).toBeLessThan(TURN_LIMITS.logLines + 10);
    expect(lines.at(-1)).toMatchObject({ event: { type: "driver.finished", payload: { stop: "error", error: `the turn wrote ${TURN_LIMITS.logLines} log lines, its limit` } } });
  }, 30_000);
});

describe("LogWriter", () => {
  test("numbers 10 000 lines 1..10 000 with no gap, and refuses to reopen a log that has lines", () => {
    const { paths } = root.turn();
    const log = LogWriter.open(paths.log, new Secrets({}));
    for (let i = 0; i < 10_000; i++) log.event({ type: "driver.notice", payload: { level: "info", code: "n", message: `${i}` } }, new Date());
    log.close();
    expect(logLines(paths).map((l) => l.seq)).toEqual(Array.from({ length: 10_000 }, (_, i) => i + 1));
    expect(() => LogWriter.open(paths.log, new Secrets({}))).toThrow(/one writer, ever/);
  });

  test("an event that breaks its spec still takes its seq, as a bad_event notice", () => {
    const { paths } = root.turn();
    const log = LogWriter.open(paths.log, new Secrets({}));
    const seq = log.event({ type: "agent.plan", payload: { entries: Array.from({ length: 5000 }, () => ({ content: "x", status: "pending" as const })) } }, new Date());
    log.close();
    expect(seq).toBe(1);
    expect(logLines(paths)).toMatchObject([{ kind: "event", seq: 1, event: { type: "driver.notice", payload: { code: "bad_event" } } }]);
  });
});

describe("the report socket and report-mcp", () => {
  let turnPaths: TurnPaths;
  let turn: string;

  beforeAll(async () => {
    ({ turn, paths: turnPaths } = root.turn(true));
    const started = StartResult.parse(JSON.parse((await runDriverCommand(root, ["start", turn], blockingAgent(`${root.root}/report-agent`))).stdout));
    expect(started.kind).toBe("started");
    await waitFor(() => existsSync(turnPaths.socket));
  });
  afterAll(async () => {
    await runDriverCommand(root, ["reap", turn]);
  });

  test("an invalid report_stage is refused and writes no line; a valid one is answered with the seq of its line", async () => {
    const before = logLines(turnPaths).length;
    const bad = await ask(turnPaths.socket, `${JSON.stringify({ tool: "report_stage", args: { stage: "waiting", summary: "stuck" } })}\n`);
    expect(bad.ok).toBe(false);
    expect(logLines(turnPaths)).toHaveLength(before);

    const good = await ask(turnPaths.socket, `${JSON.stringify({ tool: "report_stage", args: { stage: "implementing", summary: "on it" } })}\n`);
    expect(good).toEqual({ ok: true, seq: before + 1 });
    expect(logLines(turnPaths).at(-1)).toEqual({ kind: "event", seq: before + 1, event: { type: "stage.reported", payload: { stage: "implementing", summary: "on it" } } });
  });

  async function mcp(socket: string, frames: object[], env: Record<string, string> = {}): Promise<Record<string, unknown>[]> {
    const child = Bun.spawn(["node", root.bundle.reportMcp], { env: { ...process.env, [REPORT_SOCKET_ENV]: socket, ...env }, stdin: "pipe", stdout: "pipe" });
    for (const frame of frames) child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`);
    await child.stdin.flush();
    const replies: Record<string, unknown>[] = [];
    const reader = child.stdout.getReader();
    const decoder = new TextDecoder();
    let buffered = "";
    while (replies.length < frames.filter((f) => "id" in f).length) {
      const { value, done } = await reader.read();
      if (done) break;
      buffered += decoder.decode(value, { stream: true });
      const lines = buffered.split("\n");
      buffered = lines.pop() ?? "";
      replies.push(...lines.filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>));
    }
    child.kill();
    return replies.sort((a, b) => Number(a.id) - Number(b.id));
  }

  test("report-mcp lists both tools with flat object schemas and turns a call into 'Recorded as event N.'", async () => {
    const assessment = { recommendation: "merge", interpretation: "Add hello.txt.", assumptions: [], confidence: { confident: true }, screenshots: [{ file: "old.png", caption: "in the assessment" }] };
    const screenshots = [{ file: "a.png", caption: "the page" }];
    const shots = screenshotsDir("listed");
    writeFileSync(`${shots}/a.png`, PNG_START);
    const [init, list, call, invalid] = await mcp(turnPaths.socket, [
      { id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } },
      { method: "notifications/initialized" },
      { id: 2, method: "tools/list", params: {} },
      { id: 3, method: "tools/call", params: { name: "request_pr", arguments: { title: "Add hello", body: "b", assessment, screenshots } } },
      { id: 4, method: "tools/call", params: { name: "report_stage", arguments: { stage: "nonsense", summary: "x" } } },
    ], { [SCREENSHOTS_ENV]: shots });
    expect(init).toMatchObject({ id: 1, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} } } });
    const tools = (list?.result as { tools: { name: string; inputSchema: { type: string } }[] }).tools;
    expect(tools.map((t) => [t.name, t.inputSchema.type])).toEqual([
      ["report_stage", "object"],
      ["request_pr", "object"],
    ]);
    const text = (r: Record<string, unknown> | undefined) => (r?.result as { content: { text: string }[] }).content[0]?.text;
    const seq = logLines(turnPaths).at(-1)?.seq;
    expect(text(call)).toBe(`Recorded as event ${seq}.`);
    const recorded = logLines(turnPaths).at(-1);
    expect<unknown>(recorded?.kind === "event" && recorded.event, "the claim is recorded, and the assessment normalized without screenshots").toEqual({
      type: "pr.requested",
      payload: { title: "Add hello", body: "b", assessment: { recommendation: "merge", interpretation: "Add hello.txt.", assumptions: [], confidence: { confident: true } }, screenshots },
    });
    expect(tools.find((t) => t.name === "request_pr")?.inputSchema).toMatchObject({ required: ["title", "body", "assessment"] });
    const requestPr = tools.find((t) => t.name === "request_pr") as unknown as { inputSchema: { properties: { screenshots: { description: string } } } };
    const described = requestPr.inputSchema.properties.screenshots.description;
    expect(described, "the agent learns where to save and that the files stay out of the PR").toContain(shots);
    expect(described).toContain("never committed");
    expect(invalid?.result).toMatchObject({ isError: true });
    expect(text(invalid)).toMatch(/^Invalid arguments/);
  });

  test("report-mcp refuses request_pr while the checkout's recipe is broken by this work, and lets a broken recipe main already has pass", async () => {
    const checkout = `${root.root}/recipe-checkout`;
    rmSync(checkout, { recursive: true, force: true });
    mkdirSync(`${checkout}/.factory`, { recursive: true });
    const git = (...args: string[]) => Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: checkout, stderr: "pipe" });
    const recipeFile = `${checkout}/${RECIPE_PATH}`;
    writeFileSync(recipeFile, "{ broken on main");
    git("init", "-q", "-b", "main");
    git("add", "-A");
    git("commit", "-q", "-m", "main");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    const assessment = { recommendation: "merge", interpretation: "Add the recipe.", assumptions: [], confidence: { confident: true } };
    const requestPr = async () => {
      const [, call] = await mcp(turnPaths.socket, [
        { id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
        { id: 2, method: "tools/call", params: { name: "request_pr", arguments: { title: "Add the recipe", body: "b", assessment } } },
      ], { [CHECKOUT_ENV]: checkout });
      return call?.result as { content: { type: string; text: string }[]; isError?: boolean };
    };

    expect((await requestPr()).isError, "main's own broken recipe does not block the work").toBeUndefined();
    git("update-ref", "refs/remotes/origin/develop", "HEAD");
    git("update-ref", "-d", "refs/remotes/origin/main");
    expect((await requestPr()).isError, "no base ref to compare with").toBe(true);
    git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/develop");
    expect((await requestPr()).isError, "origin/HEAD names the branch an attempt off main works from").toBeUndefined();

    writeFileSync(recipeFile, JSON.stringify({ setup: [""], checks: {} }));
    const before = logLines(turnPaths).length;
    expect(await requestPr()).toEqual({ content: [{ type: "text", text: `request_pr refused: ${RECIPE_PATH}: setup.0: A command can't be empty. Fix ${RECIPE_PATH}, then call request_pr again.` }], isError: true });
    expect(logLines(turnPaths), "a refused call records nothing").toHaveLength(before);

    writeFileSync(recipeFile, JSON.stringify({ setup: ["bun install"], checks: { test: "bun test" } }));
    expect((await requestPr()).content[0]?.text).toBe(`Recorded as event ${before + 1}.`);
  });

  test("report-mcp refuses request_pr naming a screenshot that is not a PNG in the turn's directory, and records nothing", async () => {
    const shots = screenshotsDir("advisory");
    writeFileSync(`${shots}/text.png`, "not a png");
    symlinkSync(`${shots}/text.png`, `${shots}/link.png`);
    const assessment = { recommendation: "merge", interpretation: "Show it.", assumptions: [], confidence: { confident: true } };
    const requestPr = async (file: string) => {
      const [, call] = await mcp(turnPaths.socket, [
        { id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
        { id: 2, method: "tools/call", params: { name: "request_pr", arguments: { title: "Show it", body: "b", assessment, screenshots: [{ file, caption: "the page" }] } } },
      ], { [SCREENSHOTS_ENV]: shots });
      return call?.result as { content: { type: string; text: string }[]; isError?: boolean };
    };
    const before = logLines(turnPaths).length;
    expect(await requestPr("gone.png")).toEqual({ content: [{ type: "text", text: `request_pr refused: gone.png is not in ${shots}. Save it there, then call request_pr again.` }], isError: true });
    expect((await requestPr("link.png")).content[0]?.text).toContain("link.png in");
    expect((await requestPr("link.png")).content[0]?.text).toContain("is not a regular file");
    expect(await requestPr("text.png")).toMatchObject({ content: [{ text: "request_pr refused: text.png does not start with the PNG signature. Save it as a PNG." }], isError: true });
    expect(logLines(turnPaths), "a refused call records no pr.requested").toHaveLength(before);
  });

  test("report-mcp with no driver listening tells the agent to end its turn", async () => {
    const gone = `${root.root}/nobody.sock`;
    rmSync(gone, { force: true });
    const [, call] = await mcp(gone, [
      { id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
      { id: 2, method: "tools/call", params: { name: "report_stage", arguments: { stage: "implementing", summary: "x" } } },
    ]);
    expect(call?.result).toEqual({ content: [{ type: "text", text: "The factory is not listening. End your turn." }], isError: true });
  });
});

describe("the report tool's screenshot directory", () => {
  async function mcpEnvOf(turn: TurnId, paths: TurnPaths) {
    const envFile = `${paths.dir}/agent.env`;
    const env = { FACTORY_AGENT_COMMAND: JSON.stringify(["bun", ENV_AGENT, envFile]), FACTORY_AGENT_USER: "", FACTORY_WORKSPACE_ROOT: root.workspace };
    expect(StartResult.parse(JSON.parse((await runDriverCommand(root, ["start", turn], env)).stdout)).kind).toBe("started");
    await waitFor(() => existsSync(`${envFile}.mcp`) && Bun.file(`${envFile}.mcp`).size > 0);
    const [server] = JSON.parse(readFileSync(`${envFile}.mcp`, "utf8")) as { env: { name: string; value: string }[] }[];
    return Object.fromEntries((server?.env ?? []).map((pair) => [pair.name, pair.value]));
  }

  test("a prepared directory reaches report-mcp; one that could not be prepared is left out and logged, so the tool says screenshots are unavailable", async () => {
    const prepared = root.turn(true);
    expect((await mcpEnvOf(prepared.turn, prepared.paths))[SCREENSHOTS_ENV]).toBe(`${root.workspace}/.screenshots/${prepared.turn}`);

    rmSync(`${root.workspace}/.screenshots`, { recursive: true, force: true });
    writeFileSync(`${root.workspace}/.screenshots`, "a file where the directory goes");
    try {
      const unprepared = root.turn(true);
      expect(await mcpEnvOf(unprepared.turn, unprepared.paths)).not.toHaveProperty(SCREENSHOTS_ENV);
      expect(readFileSync(unprepared.paths.err, "utf8")).toContain(`preparing ${root.workspace}/.screenshots/${unprepared.turn} failed`);
    } finally {
      rmSync(`${root.workspace}/.screenshots`, { force: true });
    }
  });
});

describe("the agent's model access", () => {
  test("the agent gets the turn's proxy URL and token, and never the sandbox's ANTHROPIC_API_KEY", async () => {
    const { turn, paths } = root.turn(true);
    const input = TurnInput.parse(JSON.parse(readFileSync(paths.input, "utf8")));
    const envFile = `${paths.dir}/agent.env`;
    const env = {
      FACTORY_AGENT_COMMAND: JSON.stringify(["bun", ENV_AGENT, envFile]),
      FACTORY_AGENT_USER: "",
      FACTORY_WORKSPACE_ROOT: root.workspace,
      ANTHROPIC_API_KEY: "sk-ant-in-the-sandbox-env",
    };
    expect(StartResult.parse(JSON.parse((await runDriverCommand(root, ["start", turn], env)).stdout)).kind).toBe("started");
    await waitFor(() => existsSync(envFile) && Bun.file(envFile).size > 0);
    const seen = JSON.parse(readFileSync(envFile, "utf8")) as Record<string, string>;
    expect(seen.ANTHROPIC_API_KEY).toBeUndefined();
    expect(Object.values(seen)).not.toContain("sk-ant-in-the-sandbox-env");
    expect(input.auth.kind).toBe("proxy");
    if (input.auth.kind === "proxy") expect({ base: seen.ANTHROPIC_BASE_URL, token: seen.ANTHROPIC_AUTH_TOKEN }).toEqual({ base: input.auth.base_url, token: input.auth.token });
  });

  test("the driver takes the credential out of input.json before the agent starts, and leaves the file 0600", async () => {
    const { turn, paths } = root.turn(true);
    const handed = TurnInput.parse(JSON.parse(readFileSync(paths.input, "utf8")));
    const envFile = `${paths.dir}/agent.env`;
    const env = { FACTORY_AGENT_COMMAND: JSON.stringify(["bun", ENV_AGENT, envFile]), FACTORY_AGENT_USER: "", FACTORY_WORKSPACE_ROOT: root.workspace };
    expect(StartResult.parse(JSON.parse((await runDriverCommand(root, ["start", turn], env)).stdout)).kind).toBe("started");
    await waitFor(() => existsSync(envFile) && Bun.file(envFile).size > 0);
    const seen = JSON.parse(readFileSync(envFile, "utf8")) as Record<string, string>;
    const stored = readFileSync(paths.input, "utf8");
    expect(handed.auth.kind === "proxy" && seen.ANTHROPIC_AUTH_TOKEN === handed.auth.token, "the agent got this turn's token through its env").toBe(true);
    if (handed.auth.kind === "proxy") expect(stored).not.toContain(handed.auth.token);
    if (handed.auth.kind === "proxy") expect(StoredTurnInput.parse(JSON.parse(stored)).auth).toEqual({ kind: "spent", was: "proxy", secrets: [fingerprintOf(handed.auth.token)], login_sha256: null });
    expect(statSync(paths.input).mode & 0o777).toBe(0o600);
    expect(readdirSync(paths.dir).filter((name) => name.startsWith("input.json."))).toEqual([]);
  });
});
