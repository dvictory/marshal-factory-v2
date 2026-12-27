import { type LoginProviderId, TurnId } from "@factory/core";
import { type AgentEvent, parseLine } from "@factory/events";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { removeTestContainer, runTestContainer } from "@factory/testing";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { BUILD_SCRIPT } from "../../scripts/build";
import { CREDS_ROOT, DRIVER_PROTOCOL, LOGIN_FILE_ABSENT, readLoginFileCommand, type TurnInput, turnPaths } from "../protocol";
import { HOSTILE_AGENT } from "./fixtures/root";
import { TURN_LIMITS } from "./limits";

const IMAGE = "node:24-bookworm-slim";
const ROOT = "/srv/factory";
const BUNDLE = `${ROOT}/driver/test`;
const FIXTURES = "/fixtures";
/**
 * RLIMIT_NPROC counts a uid across the whole kernel, and Docker Desktop runs every container on one kernel. A uid per
 * run keeps a concurrent run's fork bomb from spending this run's agent tasks. The range clears 1000 (the image's node
 * user), 1001 (the CI runner) and 4243 and 4244 (the other contained tests).
 */
const RUNNER_UID = 100_000 + process.pid;

let container = "";
let dist = "";

function docker(args: string[], input?: string): string {
  const result = spawnSync("docker", args, { encoding: "utf8", input });
  if (result.error || result.status !== 0) throw new Error(`docker ${args.slice(0, 3).join(" ")}: ${result.error?.message ?? result.stderr.trim()}`);
  return result.stdout;
}

const inContainer = (script: string, input?: string) => docker(["exec", "-i", container, "bash", "-c", script], input);
const asRunner = (script: string) => docker(["exec", "-u", "runner", container, "bash", "-c", script]);

beforeAll(() => {
  dist = mkdtempSync(`${tmpdir()}/driver-contained-`);
  chmodSync(dist, 0o755);
  const build = spawnSync("bun", [BUILD_SCRIPT, dist], { stdio: ["ignore", "ignore", "pipe"] });
  if (build.status !== 0) throw new Error(`building the driver failed: ${build.stderr.toString()}`);
  container = runTestContainer([
    "--init",
    "--pids-limit",
    String(TURN_LIMITS.agentTasks * 2),
    "-v",
    `${dist}:${BUNDLE}:ro`,
    "-v",
    `${dirname(HOSTILE_AGENT)}:${FIXTURES}:ro`,
    IMAGE,
    "sleep",
    "infinity",
  ]);
  inContainer(`useradd --uid ${RUNNER_UID} --create-home --user-group runner && install -d -m 0755 ${ROOT}/turns && install -d -o runner -g runner /workspace/demo`);
});

afterAll(() => {
  if (container) removeTestContainer(container);
  if (dist) rmSync(dist, { recursive: true, force: true });
});

let n = 0;
async function runHostile(mode: string, env: string[] = [], launcher: string[] = [], over: Partial<TurnInput> = {}, args: string[] = []) {
  const turn = TurnId.parse(`turn_contained_${n++}`);
  const paths = turnPaths(ROOT, turn);
  const input: TurnInput = { protocol: DRIVER_PROTOCOL, turn_id: turn, input_id: turn, prompt: "p", resume: null, cwd: "/workspace/demo", model: null, harness: "claude", auth: { kind: "proxy", base_url: "https://factory.test/api/llm", token: `sft1.dHVybg.${"A".repeat(43)}` }, ...over };
  inContainer(`install -d -m 0755 ${paths.dir} ${paths.control} && cat > ${paths.input}`, JSON.stringify(input));
  const command = JSON.stringify(["node", `${FIXTURES}/hostile-agent.mjs`, mode, ...args]);
  const started = docker(["exec", "-e", `FACTORY_AGENT_COMMAND=${command}`, ...env.flatMap((e) => ["-e", e]), container, ...launcher, "node", `${BUNDLE}/driver.mjs`, "start", turn]);
  expect(JSON.parse(started)).toMatchObject({ kind: "started" });
  return { paths, events: () => readEvents(paths.log) };
}

function readEvents(log: string): AgentEvent[] {
  return inContainer(`cat ${log} 2>/dev/null || true`)
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => {
      const parsed = parseLine(line);
      return parsed.kind === "event" ? [parsed.event] : [];
    });
}

async function finished(events: () => AgentEvent[], ms: number): Promise<AgentEvent[]> {
  const end = Date.now() + ms;
  for (;;) {
    const all = events();
    if (all.at(-1)?.type === "driver.finished") return all;
    if (Date.now() > end) throw new Error(`no driver.finished within ${ms} ms; last: ${JSON.stringify(all.at(-1))}`);
    await sleep(250);
  }
}

const runnerProcesses = () =>
  Number(
    inContainer(
      `node -e 'const fs=require("fs");console.log(fs.readdirSync("/proc").filter(p=>/^\\d+$/.test(p)).filter(p=>{try{return /^Uid:\\s+${RUNNER_UID}\\s/m.test(fs.readFileSync("/proc/"+p+"/status","utf8"))}catch{return false}}).length)'`,
    ).trim(),
  );

async function idleAgentLimits(launcher: string[] = []) {
  const { paths, events } = await runHostile("idle", ["FACTORY_CANCEL_GRACE_MS=200"], launcher);
  const end = Date.now() + 10_000;
  while (inContainer(`test -s ${paths.agentPid} && echo y || true`).trim() !== "y") {
    if (Date.now() > end) throw new Error("no agent.pid");
    await sleep(100);
  }
  const { pgid } = JSON.parse(inContainer(`cat ${paths.agentPid}`)) as { pgid: number };
  const limits = inContainer(`cat /proc/${pgid}/limits`);
  inContainer(`cat > ${paths.control}/0001.json`, JSON.stringify({ type: "stop", control_id: "c1", reason: "job_stopped" }));
  return { limits, all: await finished(events, 30_000) };
}

describe("the agent contained by Linux rlimits as its own user, with the driver as root in a Debian container", () => {
  test("the agent runs under the turn's process, file size and open file limits", async () => {
    const { limits } = await idleAgentLimits();
    expect(limits).toMatch(new RegExp(`Max processes\\s+${TURN_LIMITS.agentTasks}\\s+${TURN_LIMITS.agentTasks}\\s`));
    expect(limits).toMatch(new RegExp(`Max file size\\s+${TURN_LIMITS.agentFileBytes}\\s+${TURN_LIMITS.agentFileBytes}\\s`));
    expect(limits).toMatch(new RegExp(`Max open files\\s+${TURN_LIMITS.agentOpenFiles}\\s+${TURN_LIMITS.agentOpenFiles}\\s`));
  }, 60_000);

  test("a hard open file limit below the turn's target lowers the agent's limit instead of failing its start", async () => {
    const hard = TURN_LIMITS.agentOpenFiles / 4;
    const { limits, all } = await idleAgentLimits(["prlimit", `--nofile=1024:${hard}`, "--"]);
    expect(limits).toMatch(new RegExp(`Max open files\\s+${hard}\\s+${hard}\\s`));
    expect(limits).toMatch(new RegExp(`Max processes\\s+${TURN_LIMITS.agentTasks}\\s+${TURN_LIMITS.agentTasks}\\s`));
    expect(all.at(-1)).toMatchObject({ type: "driver.finished", payload: { stop: "stopped", stopped_by: "c1" } });
  }, 60_000);

  test("a report flood ends the turn at the report cap", async () => {
    const { events } = await runHostile("report_flood");
    const all = await finished(events, 30_000);
    expect(all.filter((e) => e.type === "stage.reported")).toHaveLength(TURN_LIMITS.reports);
    expect(all.at(-1)).toMatchObject({ type: "driver.finished", payload: { stop: "error", error: `the agent sent more than ${TURN_LIMITS.reports} reports` } });
  }, 60_000);

  test("a file credential is written 0600 as runner before spawn, in a 0700 dir of runner's, and never reaches the log", async () => {
    const login = JSON.stringify({ tokens: { access_token: `at-${"x".repeat(40)}` } });
    const file = `${CREDS_ROOT}/cursor/cursor/auth.json`;
    const { events } = await runHostile("creds", [], [], { harness: "cursor", auth: { kind: "file", text: login } }, [file]);
    const all = await finished(events, 30_000);
    const seen = all.flatMap((e) => (e.type === "agent.message" ? [e.payload.text] : [])).join("");
    expect(seen).toBe(`uid=${RUNNER_UID} self=${RUNNER_UID} mode=600 dir=700 dir_uid=${RUNNER_UID} anthropic=0 text={"tokens":{"access_token":"[redacted]"}}`);
    expect(inContainer(`stat -c '%U %a' ${CREDS_ROOT}/cursor ${file}`).trim().split("\n")).toEqual(["runner 700", "runner 600"]);
    expect(all.at(-1)).toMatchObject({ type: "driver.finished", payload: { stop: "end_turn" } });
  }, 60_000);

  test("a symlink the agent plants in its creds dir is removed, never followed: root neither chmods, chowns nor writes through it", async () => {
    inContainer("install -d -m 0755 /opt/target && echo root > /opt/target/keep && echo root > /opt/target-file");
    const before = inContainer("stat -c '%U %a %s' /opt/target /opt/target/keep /opt/target-file");
    const login = JSON.stringify({ tokens: { access_token: `at-${"y".repeat(40)}` } });
    const cursorFile = `${CREDS_ROOT}/cursor/cursor/auth.json`;
    const cursor = () => runHostile("creds", [], [], { harness: "cursor", auth: { kind: "file", text: login } }, [cursorFile]);
    await finished((await cursor()).events, 30_000);
    asRunner(`rm -rf ${CREDS_ROOT}/cursor/cursor && ln -s /opt/target ${CREDS_ROOT}/cursor/cursor`);
    const dirTurn = await finished((await cursor()).events, 30_000);

    const codexFile = `${CREDS_ROOT}/codex/auth.json`;
    const codex = () => runHostile("creds", [], [], { harness: "codex", auth: { kind: "file", text: login } }, [codexFile]);
    await finished((await codex()).events, 30_000);
    asRunner(`ln -sf /opt/target-file ${codexFile} && node -e 'for (let i = 1; i < 32768; i++) require("fs").symlinkSync("/opt/target-file", "${codexFile}." + i)'`);
    const fileTurn = await finished((await codex()).events, 30_000);

    expect(inContainer("stat -c '%U %a %s' /opt/target /opt/target/keep /opt/target-file")).toBe(before);
    expect(inContainer("ls /opt/target && cat /opt/target-file")).toBe("keep\nroot\n");
    for (const all of [dirTurn, fileTurn]) expect(all.at(-1)).toMatchObject({ type: "driver.finished", payload: { stop: "end_turn" } });
    expect(inContainer(`find ${CREDS_ROOT}/cursor ${CREDS_ROOT}/codex -type l | wc -l`).trim()).toBe("0");
    expect(inContainer(`stat -c '%U %a %F' ${cursorFile} ${codexFile}`).trim().split("\n")).toEqual(["runner 600 regular file", "runner 600 regular file"]);
  }, 120_000);

  test("a hard link to a root file the agent plants in its creds dir neither bricks the next turn nor changes the file", async () => {
    inContainer("echo root > /opt/shared && chmod 0666 /opt/shared");
    const before = inContainer("stat -c '%U %a %s' /opt/shared");
    const login = JSON.stringify({ tokens: { access_token: `at-${"z".repeat(40)}` } });
    const codex = () => runHostile("creds", [], [], { harness: "codex", auth: { kind: "file", text: login } }, [`${CREDS_ROOT}/codex/auth.json`]);
    await finished((await codex()).events, 30_000);
    asRunner(`ln /opt/shared ${CREDS_ROOT}/codex/planted`);
    const next = await finished((await codex()).events, 30_000);
    expect(next.at(-1)).toMatchObject({ type: "driver.finished", payload: { stop: "end_turn" } });
    expect(inContainer("stat -c '%U %a %s' /opt/shared")).toBe(before);
    expect(inContainer(`ls -A ${CREDS_ROOT}/codex`).trim()).toBe("auth.json");
  }, 60_000);

  test("root reads a login file back as runner, so a link the agent plants never reaches a file only root can read", async () => {
    inContainer("echo root-only > /opt/secret && chmod 600 /opt/secret && install -d -m 0700 /opt/secret-dir && echo root-only > /opt/secret-dir/auth.json");
    const login = JSON.stringify({ tokens: { access_token: `at-${"z".repeat(40)}` } });
    const readBack = (provider: LoginProviderId) => {
      const read = spawnSync("docker", ["exec", container, "sh", "-c", readLoginFileCommand(CREDS_ROOT, provider, "runner")], { encoding: "utf8" });
      return { status: read.status, stdout: read.stdout };
    };
    const fileTurn = async (provider: LoginProviderId, file: string) => finished((await runHostile("creds", [], [], { harness: provider, auth: { kind: "file", text: login } }, [file])).events, 30_000);

    const codexFile = `${CREDS_ROOT}/codex/auth.json`;
    await fileTurn("codex", codexFile);
    expect(readBack("codex"), "the agent's own file").toEqual({ status: 0, stdout: login });
    asRunner(`ln -sf /opt/secret ${codexFile}`);
    expect(readBack("codex"), "runner may stat the root file but not open it").toEqual({ status: 1, stdout: "" });

    await fileTurn("cursor", `${CREDS_ROOT}/cursor/cursor/auth.json`);
    asRunner(`rm -rf ${CREDS_ROOT}/cursor/cursor && ln -s /opt/secret-dir ${CREDS_ROOT}/cursor/cursor`);
    expect(readBack("cursor"), "a linked dir runner cannot enter reads as no file").toEqual({ status: LOGIN_FILE_ABSENT, stdout: "" });
  }, 60_000);

  test("an api_key turn after a file turn finds no login file left from the file turn", async () => {
    const file = `${CREDS_ROOT}/grok/auth.json`;
    await finished((await runHostile("creds", [], [], { harness: "grok", auth: { kind: "file", text: JSON.stringify({ key: "k".repeat(40) }) } }, [file])).events, 30_000);
    expect(inContainer(`test -f ${file} && echo there`).trim()).toBe("there");
    const keyed = await finished((await runHostile("leak", [], [], { harness: "grok", auth: { kind: "api_key", value: "xai-not-a-real-key-0000" } })).events, 30_000);
    expect(keyed.at(-1)).toMatchObject({ type: "driver.finished", payload: { stop: "end_turn" } });
    expect(inContainer(`ls -A ${CREDS_ROOT}/grok`)).toBe("");
  }, 60_000);

  test("a turn's stored key is gone from its root-only input.json before the agent starts, so a later turn's agent can read neither", async () => {
    const key = `sk-ant-api03-${"k".repeat(40)}`;
    const first = await runHostile("idle", ["FACTORY_CANCEL_GRACE_MS=200"], [], { auth: { kind: "api_key", value: key } });
    const end = Date.now() + 10_000;
    while (inContainer(`test -s ${first.paths.agentPid} && echo y || true`).trim() !== "y") {
      if (Date.now() > end) throw new Error("no agent.pid");
      await sleep(100);
    }
    expect(inContainer(`stat -c '%U %a' ${first.paths.input}`).trim()).toBe("root 600");
    expect(inContainer(`cat ${first.paths.input}`)).not.toContain(key);
    inContainer(`cat > ${first.paths.control}/0001.json`, JSON.stringify({ type: "stop", control_id: "c1", reason: "job_stopped" }));
    await finished(first.events, 30_000);

    const own = turnPaths(ROOT, TurnId.parse(`turn_contained_${n}`)).input;
    const second = await runHostile("peek", [], [], {}, [first.paths.input, own]);
    expect(second.paths.input).toBe(own);
    const all = await finished(second.events, 30_000);
    const seen = all.flatMap((e) => (e.type === "agent.message" ? [e.payload.text] : [])).join("");
    expect(seen).toBe(`${first.paths.input}: EACCES\n${own}: EACCES`);
    expect(() => asRunner(`cat ${second.paths.input}`)).toThrow("Permission denied");
  }, 90_000);

  test("the Docker unit is stopped and its socket opened again before a turn starts, when it is reaped and after a command", async () => {
    const calls = () => inContainer("cat /tmp/systemctl.log; : > /tmp/systemctl.log").trim().split("\n");
    const stopped = ["stop factory-docker.socket factory-docker.service", "start factory-docker.socket"];
    const unit = "/etc/systemd/system/factory-docker.service";
    inContainer(`install -d /etc/systemd/system && touch ${unit} && : > /tmp/systemctl.log && cat > /usr/local/bin/systemctl && chmod 755 /usr/local/bin/systemctl`, '#!/bin/sh\necho "$*" >> /tmp/systemctl.log\n');
    try {
      const { paths } = await runHostile("idle", ["FACTORY_CANCEL_GRACE_MS=200"]);
      expect(calls(), "at the start").toEqual(stopped);
      inContainer(`node ${BUNDLE}/driver.mjs reap ${paths.dir.split("/").at(-1)}`);
      expect(calls(), "at the reap").toEqual(stopped);
      const text = Buffer.from("id -u").toString("base64");
      expect(inContainer(`node ${BUNDLE}/driver.mjs exec-command cmd_${"a".repeat(24)} /workspace/demo ${text}`).trim()).toBe(String(RUNNER_UID));
      expect(calls(), "after a command").toEqual(stopped);
    } finally {
      inContainer(`rm -f ${unit} /usr/local/bin/systemctl /tmp/systemctl.log`);
    }
  }, 60_000);

  test("a fork bomb ends the turn, and none of its processes outlive it", async () => {
    const { events } = await runHostile("fork_bomb");
    const all = await finished(events, 60_000);
    expect(all.at(-1)).toMatchObject({ type: "driver.finished", payload: { stop: "error", error: expect.stringMatching(new RegExp(`^the agent ran \\d+ tasks, near its limit of ${TURN_LIMITS.agentTasks}$`)) } });
    const end = Date.now() + 10_000;
    while (runnerProcesses() > 0) {
      if (Date.now() > end) throw new Error(`${runnerProcesses()} runner processes are still alive`);
      await sleep(250);
    }
  }, 120_000);
});
