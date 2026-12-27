import { HARNESSES, type HarnessId, SnapshotId, type SandboxId, TurnId, turnPrompt } from "@factory/core";
import { type AgentEvent, parseLine } from "@factory/events";
import { BASE_SCRIPT_PATH, BUILDER_EGRESS, FACTORY_DIR, incusSandboxes, SandboxClient, verifyBase } from "@factory/sandbox";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { driverHost, loadDriverBundle, type TurnInputFields } from "../src/host";
import { FACTORY_ROOT, Owner, turnPaths } from "../src/protocol";
import { buildDriver } from "./build";

const { values: args } = parseArgs({
  options: {
    snapshot: { type: "string" },
    runs: { type: "string", default: "3" },
    "record-fixtures": { type: "boolean", default: false },
  },
});
const RUNS = Number(args.runs);

type Harness = Exclude<HarnessId, "claude">;
type Case = { harness: Harness; name: string; auth: TurnInputFields["auth"]; model: string | null };
const CASES: Case[] = [
  { harness: "codex", name: "fake-key", auth: { kind: "api_key", value: "sk-proj-not-a-real-key-p4-driver-0000" }, model: "gpt-6.2-astra" },
  { harness: "codex", name: "fake-login", auth: { kind: "file", text: JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: "sk-proj-not-a-real-key-p4-login-0000" }) }, model: null },
  { harness: "cursor", name: "fake-key", auth: { kind: "api_key", value: "key_not-a-real-key-p4-driver-0000" }, model: null },
  { harness: "grok", name: "fake-key", auth: { kind: "api_key", value: "xai-not-a-real-key-p4-driver-0000" }, model: null },
];
const HARNESS_NUMBER: Record<Harness, number> = { codex: 2, cursor: 3, grok: 4 };
const FIXTURES = fileURLToPath(new URL("../../testing/fixtures/acp/", import.meta.url));
const WORKSPACE = "/workspace/demo";

const t0 = Date.now();
const log = (msg: string, fields: Record<string, unknown> = {}) => console.log(`${((Date.now() - t0) / 1000).toFixed(1).padStart(7)}s`, msg, Object.keys(fields).length ? JSON.stringify(fields) : "");

const incus = incusSandboxes(process.env);
const sandboxes = new SandboxClient(incus);
const groupId = await sandboxes.defaultGroupId();
await buildDriver();
const bundle = loadDriverBundle();
log("bundle", { sha12: bundle.sha12 });

const created: SandboxId[] = [];
let builtSnapshot: SnapshotId | null = null;

async function buildSnapshot(): Promise<SnapshotId> {
  const sandbox = await sandboxes.create({ name: "spike-p4-driver-1", groupId, source: { kind: "base-image" }, networkPolicy: BUILDER_EGRESS, timeoutSeconds: 3_600 });
  created.push(sandbox.id);
  await sandboxes.waitUntilRunning(sandbox.id);
  await sandboxes.execOrThrow(sandbox.id, `mkdir -p ${FACTORY_DIR}`);
  await sandboxes.writeFile(sandbox.id, BASE_SCRIPT_PATH, readFileSync(fileURLToPath(new URL("../../sandbox/provision/base.sh", import.meta.url)), "utf8"));
  const started = Date.now();
  await sandboxes.execOrThrow(sandbox.id, `bash ${BASE_SCRIPT_PATH} install`, { timeoutMs: 20 * 60_000 });
  log("base installed", { sandboxId: sandbox.id, seconds: (Date.now() - started) / 1000, versions: await verifyBase(sandboxes, sandbox.id) });
  const snapshot = await sandboxes.snapshot(sandbox.id, { name: "spike-p4-driver", ttlSeconds: 4 * 3_600 });
  builtSnapshot = snapshot.id;
  log("snapshot", { snapshotId: snapshot.id, sizeBytes: snapshot.sizeBytes });
  await sandboxes.terminate(sandbox.id);
  return snapshot.id;
}

type Run = { case: string; ready: boolean; harness: string | null; version: string | null; readyMs: number | null; finishedMs: number; stop: string; error: string | null; notices: string[] };

async function runCase(host: ReturnType<typeof driverHost>, sandboxId: SandboxId, c: Case, i: number): Promise<Run> {
  const turn = TurnId.parse(`turn_${c.harness}_${c.name.replace("-", "_")}_${i}_${Date.now().toString(36)}`);
  await host.putInput(turn, { turn_id: turn, input_id: turn, prompt: turnPrompt("start", "Create hello.txt containing hi."), resume: null, cwd: WORKSPACE, model: c.model, harness: c.harness, auth: c.auth });
  const start = await host.start(turn);
  if (start.kind !== "started") throw new Error(`${turn}: start ${JSON.stringify(start)}`);
  const end = await host.follow(turn, 0, () => {}, { maxMs: 180_000 });
  if (end.kind !== "finished") throw new Error(`${turn}: follow ended ${end.kind}`);
  const paths = turnPaths(FACTORY_ROOT, turn);
  const raw = await host.readLog(turn);
  const lines = raw.trim().split("\n").map(parseLine);
  const events = raw.trim().split("\n").flatMap((line, n) => {
    const parsed = lines[n];
    return parsed?.kind === "event" ? [{ at: Date.parse((JSON.parse(line) as { at: string }).at), event: parsed.event }] : [];
  });
  const owner = Owner.parse(JSON.parse(new TextDecoder().decode(await sandboxes.readFile(sandboxId, paths.owner))));
  const runAt = Date.parse(owner.started_at);
  const ready = events.find((e) => e.event.type === "session.ready") as { at: number; event: Extract<AgentEvent, { type: "session.ready" }> } | undefined;
  const finished = events.find((e) => e.event.type === "driver.finished") as { at: number; event: Extract<AgentEvent, { type: "driver.finished" }> };
  if (args["record-fixtures"] && i === 1) {
    const base = `${FIXTURES}${c.harness}-${c.name}`;
    writeFileSync(`${base}.acp.jsonl`, new TextDecoder().decode(await sandboxes.readFile(sandboxId, paths.acp)));
    writeFileSync(`${base}.events.jsonl`, raw);
    log("recorded", { fixture: base });
  }
  return {
    case: `${c.harness}/${c.name}`,
    ready: ready !== undefined,
    harness: ready?.event.payload.harness ?? null,
    version: ready?.event.payload.harness_version ?? null,
    readyMs: ready ? ready.at - runAt : null,
    finishedMs: finished.at - runAt,
    stop: finished.event.payload.stop,
    error: finished.event.payload.error,
    notices: events.flatMap((e) => (e.event.type === "driver.notice" ? [e.event.payload.code] : [])),
  };
}

const results: Run[] = [];
try {
  const snapshotId = args.snapshot ? SnapshotId.parse(args.snapshot) : await buildSnapshot();
  for (const harness of ["codex", "cursor", "grok"] as const) {
    const hosts = HARNESSES[harness].egress.api_key;
    const sandbox = await sandboxes.create({
      name: `spike-p4-driver-${HARNESS_NUMBER[harness]}`,
      groupId,
      source: { kind: "snapshot", snapshotId },
      networkPolicy: { type: "allow-list", hosts },
      timeoutSeconds: 1_800,
    });
    created.push(sandbox.id);
    await sandboxes.waitUntilRunning(sandbox.id);
    log("job sandbox", { harness, sandboxId: sandbox.id, hosts });
    await sandboxes.execOrThrow(sandbox.id, `install -d -o runner -g runner ${WORKSPACE}`);
    const host = driverHost(sandboxes, sandbox.id, { bundle, record: args["record-fixtures"] });
    for (const c of CASES.filter((k) => k.harness === harness)) {
      for (let i = 1; i <= RUNS; i++) {
        const run = await runCase(host, sandbox.id, c, i);
        results.push(run);
        log("run", run);
      }
    }
    await sandboxes.terminate(sandbox.id);
  }
} finally {
  for (const id of created) await sandboxes.terminate(id).catch((error: unknown) => log("terminate failed", { id, error: String(error) }));
  if (builtSnapshot) await incus.snapshots.delete({ sandboxGroupId: groupId, snapshotId: builtSnapshot }).then(() => log("snapshot deleted", { builtSnapshot }), (error: unknown) => log("snapshot delete failed", { error: String(error) }));
}

const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? null;
for (const name of [...new Set(results.map((r) => r.case))]) {
  const runs = results.filter((r) => r.case === name);
  log("summary", {
    case: name,
    stops: runs.map((r) => r.stop),
    readyMs: runs.map((r) => r.readyMs),
    readyMedianMs: median(runs.flatMap((r) => (r.readyMs === null ? [] : [r.readyMs]))),
    finishedMs: runs.map((r) => r.finishedMs),
    finishedMedianMs: median(runs.map((r) => r.finishedMs)),
  });
}
