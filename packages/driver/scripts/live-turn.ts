import { controlIdOf, type ControlKind, outcomeOf, SandboxGroupId, type SandboxId, SnapshotId, SWEEP, TurnId, turnPrompt } from "@factory/core";
import { type AgentEvent, parseLine } from "@factory/events";
import { incusSandboxes, SandboxClient } from "@factory/sandbox";
import { mkdirSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { type DriverHost, driverHost, type FollowEnd, loadDriverBundle } from "../src/host";
import { type ControlMessage, FACTORY_ROOT, shellQuote as q, turnPaths } from "../src/protocol";
import { buildDriver } from "./build";
import { fileURLToPath } from "node:url";

const { values: args } = parseArgs({
  options: {
    snapshot: { type: "string" },
    group: { type: "string" },
    record: { type: "boolean", default: false },
    model: { type: "string", default: "haiku" },
    "steer-after": { type: "string", multiple: true, default: [] },
    "cancel-after": { type: "string" },
    "kill-after-steer": { type: "boolean", default: false },
    json: { type: "string" },
  },
});
const seqArg = (flag: string, value: string) => {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) throw new Error(`--${flag} takes a line seq (0 = right after start), got ${value}`);
  return n;
};
type PlannedControl = { kind: Exclude<ControlKind, "stop">; after: number; text: string | null };
const planned: PlannedControl[] = [
  ...(args["steer-after"] ?? []).map((v, i): PlannedControl => ({ kind: "steer", after: seqArg("steer-after", v), text: `Steer ${i + 1}: also create steer-${i + 1}.txt containing the single line steer ${i + 1}.` })),
  ...(args["cancel-after"] === undefined ? [] : [{ kind: "interrupt" as const, after: seqArg("cancel-after", args["cancel-after"]), text: null }]),
];
const controlled = planned.length > 0 || args["kill-after-steer"];
if (args["kill-after-steer"] && !planned.some((c) => c.kind === "steer")) throw new Error("--kill-after-steer needs a --steer-after");
const llmUrl = process.env.FACTORY_LLM_URL;
const llmToken = process.env.FACTORY_LLM_TOKEN;
if (!llmUrl || !llmToken || !args.snapshot || !args.group) {
  throw new Error(
    "usage, on the Incus host: FACTORY_LLM_URL=https://…/api/llm FACTORY_LLM_TOKEN=sft1.… bun live-turn.ts --snapshot snp-… --group sbg-… [--record] [--model haiku]\n" +
      "  [--steer-after <seq>]… [--cancel-after <seq>] [--kill-after-steer] [--json <path>]: one controlled turn instead of the Phase 1 checks\n" +
      "The sandbox reaches the model only through a factory proxy; the token must be one that proxy admits.",
  );
}
const llm = { harness: "claude" as const, auth: { kind: "proxy" as const, base_url: llmUrl, token: llmToken } };

const t0 = Date.now();
const clock = () => `${((Date.now() - t0) / 1000).toFixed(1).padStart(6)}s`;
const log = (msg: string, fields: Record<string, unknown> = {}) => console.log(clock(), msg, Object.keys(fields).length ? JSON.stringify(fields) : "");
const failures: string[] = [];
const check = (ok: boolean, what: string, detail: unknown = "") => {
  log(`${ok ? "PASS" : "FAIL"} ${what}`, detail === "" ? {} : { detail });
  if (!ok) failures.push(what);
};

const FIXTURES = fileURLToPath(new URL("../../testing/fixtures/acp/", import.meta.url));
const WORKSPACE = "/workspace/demo";

const sandboxes = new SandboxClient(incusSandboxes(process.env));
await buildDriver();
const bundle = loadDriverBundle();
log("bundle", { sha12: bundle.sha12, driverBytes: bundle.driver.length, reportMcpBytes: bundle.reportMcp.length });

type Collected = { raw: string; seq: number; event: AgentEvent };

async function followAll(host: DriverHost, turn: TurnId, collected: Collected[], hook?: (line: Collected, abort: () => void) => void): Promise<{ ends: FollowEnd[] }> {
  const ends: FollowEnd[] = [];
  for (;;) {
    const controller = new AbortController() as unknown as { abort(): void; signal: AbortSignal };
    const after = collected.at(-1)?.seq ?? 0;
    const end = await host.follow(
      turn,
      after,
      (raw) => {
        const parsed = parseLine(raw);
        if (parsed.kind !== "event") throw new Error(`line ${parsed.seq} rejected: ${parsed.detail}`);
        const line = { raw, seq: parsed.seq, event: parsed.event };
        collected.push(line);
        hook?.(line, () => controller.abort());
      },
      { maxMs: 120_000, signal: controller.signal },
    );
    ends.push(end);
    log(`follow segment after ${after} ended ${end.kind}`, { lines: collected.length, lastSeq: collected.at(-1)?.seq ?? 0 });
    if (end.kind === "finished" || end.kind === "lost" || end.kind === "not_started" || end.kind === "protocol_mismatch" || end.kind === "gone") return { ends };
  }
}

const dense = (lines: Collected[]) => lines.every((line, i) => line.seq === i + 1);
const countTypes = (lines: Collected[]) => lines.reduce<Record<string, number>>((acc, l) => ({ ...acc, [l.event.type]: (acc[l.event.type] ?? 0) + 1 }), {});

const SANDBOX_TIMEOUT_SECONDS = SWEEP.unownedGraceMs / 1000 - 60;

async function controlledTurn(host: DriverHost, id: SandboxId) {
  const turn = TurnId.parse(`turn_ctl_${Date.now().toString(36)}`);
  const task = "First run this shell command and wait for it to finish: sleep 20. Then create a file hello.txt containing the single line hi. Report the stage implementing, then call request_pr with a short title and body.";
  await host.putInput(turn, { turn_id: turn, input_id: turn, prompt: turnPrompt("start", task), resume: null, cwd: WORKSPACE, model: args.model ?? null, ...llm });
  const startedAt = Date.now();
  const start = await host.start(turn);
  check(start.kind === "started", "the controlled turn started", start);
  const pid = "pid" in start ? start.pid : 0;

  type Sent = PlannedControl & { controlId: string; writtenAt: number | null };
  const controls: Sent[] = [];
  let lastAt = 0;
  let writes = Promise.resolve();
  const send = (c: PlannedControl) => {
    lastAt = Math.max(Date.now(), lastAt + 1);
    const controlId = controlIdOf(c.kind, new Date(lastAt), `${turn}-${controls.length}`);
    const sent: Sent = { ...c, controlId, writtenAt: null };
    controls.push(sent);
    const message: ControlMessage = c.kind === "steer" ? { type: "steer", control_id: controlId, message: c.text as string } : { type: "cancel", control_id: controlId };
    writes = writes.then(async () => {
      await host.control(turn, message);
      sent.writtenAt = Date.now();
      log(`wrote ${c.kind}`, { controlId, afterSeq: c.after, ms: sent.writtenAt - startedAt });
    });
  };
  const waiting = [...planned];
  const due = (seq: number) => {
    for (const c of waiting.filter((w) => w.after <= seq)) {
      waiting.splice(waiting.indexOf(c), 1);
      send(c);
    }
  };
  due(0);

  const lines: Collected[] = [];
  const seenAt = new Map<number, number>();
  let kill: Promise<unknown> | null = null;
  const { ends } = await followAll(host, turn, lines, (line) => {
    seenAt.set(line.seq, Date.now());
    due(line.seq);
    if (args["kill-after-steer"] && !kill && line.event.type === "prompt.sent" && line.event.payload.source === "steer") {
      log("killing the driver right after its steer prompt", { pid, seq: line.seq });
      kill = sandboxes.exec(id, `kill -9 ${pid}`);
    }
  });
  const killed = kill !== null;
  if (killed) {
    await kill;
    check(ends.at(-1)?.kind === "lost", "after kill -9 mid-follow, the follow reports lost", ends.map((e) => e.kind));
    const again: Collected[] = [];
    await followAll(host, turn, again);
    check(JSON.stringify(again.map((l) => l.raw)) === JSON.stringify(lines.map((l) => l.raw)), "a second follow from 0 reads the same lines", { first: lines.length, second: again.length });
    const restart = await host.start(turn);
    check(restart.kind === "lost", "start after the kill reports lost, so no driver reads the steer again", restart);
    log("reap", await host.reap(turn));
  }
  await writes;
  check(waiting.length === 0 && controls.every((c) => c.writtenAt !== null), "every planned control was written before the turn ended", { unsent: waiting.map((w) => `${w.kind}@${w.after}`), lastSeq: lines.at(-1)?.seq ?? 0 });
  log("follow ends", { ends: ends.map((e) => e.kind), ms: Date.now() - startedAt });

  check(dense(lines), "lines are seq 1..N, dense, once each", { n: lines.length });
  const prompts = lines.flatMap((l) => (l.event.type === "prompt.sent" ? [{ seq: l.seq, ...l.event.payload }] : []));
  const bySource = prompts.reduce<Record<string, number>>((acc, p) => ({ ...acc, [p.source]: (acc[p.source] ?? 0) + 1 }), {});
  log("prompt.sent sources", bySource);
  for (const p of prompts) log("prompt.sent", { seq: p.seq, source: p.source, input_id: p.input_id, text: p.text.slice(0, 200) });
  check(bySource.turn === 1, "one prompt.sent of source turn", bySource);
  const notices = lines.flatMap((l) => (l.event.type === "driver.notice" ? [l.event.payload] : []));
  for (const n of notices) log("driver.notice", n);
  check(!notices.some((n) => n.code === "control_unsupported" || n.code === "control_mismatch"), "no control_unsupported or control_mismatch notice", notices.map((n) => n.code));

  const received = new Map(lines.flatMap((l) => (l.event.type === "control.received" ? [[l.event.payload.control_id, l.seq] as const] : [])));
  const finished = lines.at(-1)?.event;
  const finishedAt = lines.at(-1) ? seenAt.get(lines.at(-1)?.seq ?? -1) : undefined;
  for (const c of controls) {
    const seq = received.get(c.controlId);
    const line = lines.find((l) => l.seq === seq);
    log(`${c.kind} ${c.controlId}`, { writtenMs: c.writtenAt === null ? null : c.writtenAt - startedAt, receivedSeq: seq ?? null, receivedAt: line ? (JSON.parse(line.raw) as { at: string }).at : null });
  }

  const steers = controls.filter((c) => c.kind === "steer");
  const interrupt = controls.find((c) => c.kind === "interrupt");
  const steerPrompts = prompts.filter((p) => p.source === "steer");
  const applied = steers.filter((s) => steerPrompts.some((p) => p.seq > (received.get(s.controlId) ?? Infinity) && p.text.includes(s.text as string)));
  const firstTurnSeq = prompts.find((p) => p.source === "turn")?.seq ?? Infinity;
  check(steerPrompts.every((p) => p.seq > firstTurnSeq), "every steer prompt comes after the first prompt", steerPrompts.map((p) => p.seq));
  const order = steerPrompts.flatMap((p) => steers.filter((s) => p.text.includes(s.text as string)).map((s) => steers.indexOf(s)));
  check(order.every((v, i) => i === 0 || v > (order[i - 1] as number)), "steer texts reach the agent in the order they were written, each once", order);
  for (const s of steers) {
    const p = steerPrompts.find((sp) => sp.text.includes(s.text as string));
    const rx = received.get(s.controlId);
    if (p && s.writtenAt !== null) log("steer latency", { controlId: s.controlId, writeToPromptSentMs: (seenAt.get(p.seq) ?? 0) - s.writtenAt, receivedToPromptSentSeqs: rx === undefined ? null : p.seq - rx });
  }

  if (killed) {
    check(finished?.type !== "driver.finished", "a killed driver wrote no terminal line", finished);
  } else if (finished?.type !== "driver.finished") {
    check(false, "the turn ended with driver.finished", finished);
  } else {
    const outcome = outcomeOf({ stop: finished.payload.stop, stoppedBy: finished.payload.stopped_by });
    log("driver.finished", { stop: finished.payload.stop, stopped_by: finished.payload.stopped_by, outcome, tokens: finished.payload.tokens });
    if (interrupt) {
      check(finished.payload.stop === "stopped" && finished.payload.stopped_by === interrupt.controlId, "the turn ends stopped with the interrupt id", finished.payload);
      check(outcome === "interrupted", "outcomeOf maps it to interrupted, which fails no job", outcome);
      if (interrupt.writtenAt !== null && finishedAt !== undefined) {
        log("interrupt latency", { writeToFinishedMs: finishedAt - interrupt.writtenAt });
        check(finishedAt - interrupt.writtenAt <= 60_000, "the turn is terminal within 60 s of the interrupt", finishedAt - interrupt.writtenAt);
      }
      const before = steers.filter((s) => s.after < interrupt.after);
      check(steerPrompts.length <= Math.max(1, before.length), "no steer prompt after the interrupt", { steerPrompts: steerPrompts.length });
    } else {
      check(applied.length === steers.length, "every steer was applied in a steer prompt", { applied: applied.map((s) => s.controlId), steers: steers.map((s) => s.controlId) });
      check(finished.payload.stop === "end_turn", "the steered turn continues to its end", finished.payload);
    }
  }
  if (args["kill-after-steer"]) check(steerPrompts.length === 1, "the steer is applied once across the kill and the reattach", steerPrompts.length);
  const files = (await sandboxes.exec(id, `cd ${WORKSPACE} && ls hello.txt steer-*.txt 2>/dev/null || true`)).stdout.trim();
  log("workspace files", { files });

  if (args.record) {
    mkdirSync(FIXTURES, { recursive: true });
    const t = turnPaths(FACTORY_ROOT, turn);
    const name = interrupt ? "interrupt" : "steer";
    writeFileSync(`${FIXTURES}claude-0.110.1-${name}.acp.jsonl`, new TextDecoder().decode(await sandboxes.readFile(id, t.acp)));
    writeFileSync(`${FIXTURES}claude-0.110.1-${name}.events.jsonl`, new TextDecoder().decode(await sandboxes.readFile(id, t.log)));
    log("recorded fixtures", { name });
  }
  if (args.json) {
    writeFileSync(
      args.json,
      JSON.stringify({ turn, sandboxId: id, controls, prompts, notices, finished: finished ?? null, killed, lines: lines.map((l) => JSON.parse(l.raw)), failures }, null, 2),
    );
    log("wrote", { json: args.json });
  }
}

let sandboxId: SandboxId | null = null;
let createdAt = 0;
try {
  const created = await sandboxes.create({
    name: `fx-live-turn-${Date.now().toString(36)}`,
    groupId: SandboxGroupId.parse(args.group),
    source: { kind: "snapshot", snapshotId: SnapshotId.parse(args.snapshot) },
    networkPolicy: { type: "allow-list", hosts: [new URL(llmUrl).hostname] },
    idleTimeoutSeconds: 300,
    timeoutSeconds: SANDBOX_TIMEOUT_SECONDS,
  });
  sandboxId = created.id;
  createdAt = Date.now();
  log("created", { sandboxId, status: created.status });
  const running = await sandboxes.waitUntilRunning(created.id);
  log("running", { policy: running.networkPolicy });
  const id = created.id;
  const sh = (command: string) => sandboxes.execOrThrow(id, command);

  await sh(
    [
      `install -d -o runner -g runner ${WORKSPACE}`,
      `cd ${WORKSPACE}`,
      "runuser -u runner -- git init -q -b main",
      "runuser -u runner -- git -c user.name=factory -c user.email=factory@localhost commit -q --allow-empty -m 'factory scratch'",
    ].join(" && "),
  );
  log("scratch workspace", { head: (await sh(`cd ${WORKSPACE} && runuser -u runner -- git rev-parse HEAD`)).trim() });

  const host = driverHost(sandboxes, id, { bundle, record: args.record });
  await host.install();
  const installedAt = Date.now();
  await host.install();
  log("installed twice", { secondInstallMs: Date.now() - installedAt });

  if (controlled) await controlledTurn(host, id);
  else {
    const turn = TurnId.parse(`turn_live_${Date.now().toString(36)}`);
    const task = "Create a file hello.txt containing the single line hi. Report the stage implementing, then call request_pr with a short title and body.";
    await host.putInput(turn, { turn_id: turn, input_id: turn, prompt: turnPrompt("start", task), resume: null, cwd: WORKSPACE, model: args.model ?? null, ...llm });
    const startedAt = Date.now();
    const starts = await Promise.all([host.start(turn), host.start(turn)]);
    log("two concurrent starts", { starts, ms: Date.now() - startedAt });
    check(starts.filter((s) => s.kind === "started").length === 1 && starts.filter((s) => s.kind === "running").length === 1, "exactly one start spawned the driver", starts);
    const pids = new Set(starts.flatMap((s) => ("pid" in s ? [s.pid] : [])));
    check(pids.size === 1, "both starts name the same driver pid", [...pids]);
    const drivers = (await sh(`ps -eo args | grep -c '[d]river.mjs run ${turn}' || true`)).trim();
    check(drivers === "1", "one driver process runs the turn", drivers);

    const lines: Collected[] = [];
    let firstLineMs: number | null = null;
    const { ends } = await followAll(host, turn, lines, (line, abort) => {
      firstLineMs ??= Date.now() - startedAt;
      if (line.seq === 3 && !lines.slice(0, -1).some((l) => l.seq === 3)) abort();
    });
    const finishedAt = Date.now();
    check(ends[0]?.kind === "dropped", "the aborted follow surfaced as dropped", ends[0]?.kind);
    check(dense(lines), "turn 1 lines are seq 1..N, dense, once each", { n: lines.length, seqs: lines.map((l) => l.seq).join(",") });
    const types = countTypes(lines);
    log("turn 1 event counts", types);
    for (const type of ["session.ready", "prompt.sent", "agent.message", "tool.started", "tool.finished", "stage.reported", "pr.requested", "agent.usage", "driver.finished"]) {
      check((types[type] ?? 0) > 0, `turn 1 has ${type}`);
    }
    check(lines.some((l) => l.event.type === "stage.reported" && l.event.payload.stage === "implementing"), "stage.reported implementing");
    const toolTitles = lines.flatMap((l) => (l.event.type === "tool.started" ? [l.event.payload.title] : []));
    log("tool titles", { toolTitles });
    const last = lines.at(-1)?.event;
    check(last?.type === "driver.finished" && last.payload.stop === "end_turn", "the last line is driver.finished end_turn", last);
    const costs = lines.flatMap((l) => (l.event.type === "agent.usage" ? [l.event.payload.session_cost_usd] : []));
    check(costs.length > 0 && (costs.at(-1) ?? 0) > 0, "agent.usage reports a cost above 0", costs);
    log("turn 1 cost (agent-reported, advisory)", { sessionCumulative: costs.at(-1) });
    log("turn 1 timings", { firstLineMs, turnMs: finishedAt - startedAt });

    const third = await host.start(turn);
    check(third.kind === "finished", "a third start after the end reports finished", third);
    const t = turnPaths(FACTORY_ROOT, turn);
    const owners = (await sh(`stat -c '%U %a %n' ${q(`${WORKSPACE}/hello.txt`)} ${q(t.log)} ${q(t.dir)}`)).trim();
    log("ownership", { owners });
    check(/^runner /.test(owners), "hello.txt exists and is owned by runner", owners);
    check(/root 644 .*events\.jsonl/.test(owners), "events.jsonl is root:644");
    const runnerWrites = await sandboxes.exec(id, `runuser -u runner -- test -w ${q(t.log)}`);
    check(runnerWrites.exitCode !== 0, "runner cannot write events.jsonl", runnerWrites.exitCode);
    log("hello.txt", { content: (await sh(`cat ${q(`${WORKSPACE}/hello.txt`)}`)).trim() });

    if (args.record) {
      mkdirSync(FIXTURES, { recursive: true });
      const acp = new TextDecoder().decode(await sandboxes.readFile(id, t.acp));
      const events = new TextDecoder().decode(await sandboxes.readFile(id, t.log));
      writeFileSync(`${FIXTURES}claude-0.110.1-turn.acp.jsonl`, acp);
      writeFileSync(`${FIXTURES}claude-0.110.1-turn.events.jsonl`, events);
      log("recorded fixtures", { acpFrames: acp.split("\n").filter(Boolean).length, events: events.split("\n").filter(Boolean).length });
    }

    const turn2 = TurnId.parse(`turn_kill_${Date.now().toString(36)}`);
    const longTask = "First run this shell command and wait for it to finish: for i in $(seq 1 60); do echo tick $i; sleep 2; done. Then write an essay of about 1500 words on the history of version control into essay.md.";
    await host.putInput(turn2, { turn_id: turn2, input_id: turn2, prompt: turnPrompt("start", longTask), resume: null, cwd: WORKSPACE, model: args.model ?? null, ...llm });
    const start2 = await host.start(turn2);
    check(start2.kind === "started", "turn 2 started", start2);
    const pid2 = "pid" in start2 ? start2.pid : 0;
    const lines2: Collected[] = [];
    const midTurn = new AbortController() as unknown as { abort(): void; signal: AbortSignal };
    const first = await host.follow(
      turn2,
      0,
      (raw) => {
        const parsed = parseLine(raw);
        if (parsed.kind !== "event") throw new Error(`line ${parsed.seq} rejected`);
        lines2.push({ raw, seq: parsed.seq, event: parsed.event });
        if (parsed.event.type === "tool.started" && parsed.event.payload.kind === "execute") midTurn.abort();
      },
      { maxMs: 120_000, signal: midTurn.signal },
    );
    log("turn 2 first segment", { end: first.kind, lines: lines2.length, types: countTypes(lines2) });
    const runnerPs = `ps -o pid,pgid,stat,user,args -u runner --no-headers || true`;
    const t2 = turnPaths(FACTORY_ROOT, turn2);
    // Freeze the agent first, so it can't exit on its own when the driver's pipe closes: reap must do the cleanup.
    const freezeAndKill = `${runnerPs}; pg=$(sed 's/.*"pgid":\\([0-9]*\\).*/\\1/' ${q(t2.agentPid)}) && kill -STOP -"$pg" && kill -9 ${pid2}`;
    const killed = await sandboxes.exec(id, freezeAndKill);
    log("runner processes before kill", { ps: killed.stdout.trim() });
    if (killed.exitCode !== 0) {
      log("driver was not running at the kill", { stderr: killed.stderr, driverErr: (await sh(`tail -c 3000 ${q(t2.err)} || true`)).trim(), log: (await sh(`tail -n 5 ${q(t2.log)} | cut -c1-600`)).trim() });
      throw new Error("turn 2's driver ended before the kill");
    }
    const lostAt = Date.now();
    log("runner processes right after kill", { ps: (await sh(runnerPs)).trim() });
    const { ends: ends3 } = await followAll(host, turn2, lines2);
    check(ends3.at(-1)?.kind === "lost", "after kill -9, follow reports lost", ends3.map((e) => e.kind));
    log("lost detection", { msFromKillToLost: Date.now() - lostAt });
    check(dense(lines2), "turn 2 lines are dense through the kill", { n: lines2.length });
    check(!lines2.some((l) => l.event.type === "driver.finished"), "a killed driver wrote no terminal line");
    const start3 = await host.start(turn2);
    check(start3.kind === "lost", "start after the kill reports lost, never restarts", start3);
    log("runner processes before reap", { ps: (await sh(runnerPs)).trim() });
    const reaped = await host.reap(turn2);
    log("reap", reaped);
    check(reaped.agent === "killed", "reap SIGKILLed the frozen agent group after the SIGTERM grace", reaped);
    check(reaped.strays > 0, "reap swept the tool command running in its own process group", reaped);
    const after = (await sh(runnerPs)).trim();
    check(after === "", "no runner process (agent, claude, report-mcp, tool children) is left after reap", after);
    if (args.record) writeFileSync(`${FIXTURES}claude-0.110.1-lost.events.jsonl`, new TextDecoder().decode(await sandboxes.readFile(id, turnPaths(FACTORY_ROOT, turn2).log)));
  }
} finally {
  if (sandboxId) {
    await sandboxes.terminate(sandboxId);
    const left = await sandboxes.listFirstPage({ status: ["creating", "running", "suspending", "suspended", "resuming"] });
    log("terminated", { sandboxId, stillAlive: left.map((s) => `${s.id} ${s.name} ${s.status}`) });
  }
  if (createdAt) log("sandbox minutes", { minutes: ((Date.now() - createdAt) / 60_000).toFixed(2) });
}
log(failures.length ? `FAILED: ${failures.join("; ")}` : "ALL CHECKS PASSED");
process.exitCode = failures.length ? 1 : 0;
