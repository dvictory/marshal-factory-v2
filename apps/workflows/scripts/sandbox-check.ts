import { createDatabase, sandboxTurns } from "@factory/db";
import { type CreateSandbox, DOCKER_HUB_HOSTS, incusConfig, IncusSandboxes, incusTransport, SandboxClient, type SandboxInfo } from "@factory/sandbox";
import { createHash, randomBytes } from "node:crypto";
import { networkInterfaces } from "node:os";

/** Proves the sandbox backend against this host's real Incus. deploy/README.md says how to run it. */
const url = process.env.DATABASE_URL;
if (!url) throw new Error("load factory.env and incus.env first; see deploy/README.md");
const database = createDatabase(url, 2);
const settings = incusConfig(process.env);
const connect = (maxSandboxes: number) => new IncusSandboxes({ transport: incusTransport(settings.endpoint), config: { ...settings, maxSandboxes }, exclusive: sandboxTurns(database) });
const api = connect(settings.maxSandboxes);
const client = new SandboxClient(api, { pollMs: 250 });
const groupId = settings.groupId;
const ALLOWED = "registry.npmjs.org";
const GIB = 1024 ** 3;

const made: SandboxInfo[] = [];
let failed = 0;

async function step(name: string, work: () => Promise<unknown>) {
  const started = performance.now();
  let problem = "";
  try {
    await work();
  } catch (error) {
    failed++;
    problem = `  ${error instanceof Error ? error.message : String(error)}`;
  }
  console.log(`${problem ? "FAIL" : "ok  "} ${String(Math.round(performance.now() - started)).padStart(6)} ms  ${name}${problem}`);
}

function expect(what: string, got: unknown, want: unknown) {
  if (got !== want) throw new Error(`${what} is ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
}

async function boot(source: CreateSandbox["source"], networkPolicy: CreateSandbox["networkPolicy"], env?: Record<string, string>) {
  const sandbox = await client.create({ name: `check-${randomBytes(4).toString("hex")}`, groupId, source, networkPolicy, ...(env ? { env } : {}), timeoutSeconds: 1_800 });
  made.push(sandbox);
  await client.waitUntilRunning(sandbox.id);
  return sandbox.id;
}
type Box = Awaited<ReturnType<typeof boot>>;

const run = (id: Box, command: string) => client.execOrThrow(id, command, { timeoutMs: 60_000 });
const curl = async (id: Box, target: string) => (await client.exec(id, `curl -s -o /dev/null -m 5 -w '%{http_code}' ${target}`, { timeoutMs: 20_000 })).stdout.trim();
const opens = async (id: Box, host: string, port: number) => (await client.exec(id, `timeout 3 bash -c '</dev/tcp/${host}/${port}' 2>/dev/null`, { timeoutMs: 20_000 })).exitCode === 0;
const addressOf = async (id: Box) => (await api.sandboxes()).find((sandbox) => sandbox.id === id)?.address;

try {
  let box!: Box;
  await step("create from the base image", async () => (box = await boot({ kind: "base-image" }, { type: "allow-list", hosts: [ALLOWED] }, { CHECK: "a 'quoted' $value" })));

  await step("exec returns both streams, the exit code and the environment", async () => {
    const result = await client.exec(box, `printf %s "$CHECK"; echo err >&2; exit 7`);
    expect("stdout", result.stdout, "a 'quoted' $value");
    expect("stderr", result.stderr, "err\n");
    expect("the exit code", result.exitCode, 7);
    expect("the exit code of a killed command", (await client.exec(box, "kill -9 $$")).exitCode, 137);
  });
  await step("exec streams 20 MB without losing a byte", async () => {
    let bytes = 0;
    await client.execStream(box, "head -c 20000000 /dev/zero | tr '\\0' x", { onData: (_, data) => void (bytes += data.length) });
    expect("bytes", bytes, 20_000_000);
  });
  await step("an aborted exec ends its command", async () => {
    await client.exec(box, "exec sleep 4242", { timeoutMs: 1_500 }).catch(() => {});
    await Bun.sleep(500);
    expect("sleeps left", (await client.exec(box, "pgrep -fc '^sleep 4242'")).stdout.trim(), "0");
  });
  await step("20 commands at once", async () => {
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => run(box, `echo ${i}`)));
    results.forEach((out, i) => expect(`command ${i}`, out, `${i}\n`));
  });
  await step("a 10 MB file goes up and comes back", async () => {
    const data = randomBytes(10_000_000);
    await client.writeFile(box, "/root/check.bin", data);
    const sum = createHash("sha256").update(data).digest("hex");
    expect("its sum inside", (await run(box, "sha256sum /root/check.bin")).slice(0, 64), sum);
    expect("its sum back", createHash("sha256").update(await client.readFile(box, "/root/check.bin")).digest("hex"), sum);
  });

  await step(`sees ${settings.cpus} CPUs, ${settings.memory} of memory and a ${settings.disk} disk`, async () => {
    expect("nproc", (await run(box, "nproc")).trim(), String(settings.cpus));
    const wanted = Number.parseInt(settings.memory) * (settings.memory.endsWith("GiB") ? GIB : GIB / 1024);
    const memory = 1024 * Number(await run(box, "awk '/MemTotal/ { print $2 }' /proc/meminfo"));
    if (memory > wanted || memory < wanted * 0.85) throw new Error(`MemTotal is ${memory}`);
    const disk = Number((await run(box, "df -B1 --output=size / | tail -1")).trim());
    const wantedDisk = Number.parseInt(settings.disk) * (settings.disk.endsWith("GiB") ? GIB : GIB / 1024);
    // On ZFS, df adds what the sandbox shares with its image to the size.
    if (disk > wantedDisk * 1.25 || disk < wantedDisk * 0.85) throw new Error(`the disk is ${disk} bytes`);
  });
  await step("a command that takes more memory than that is killed, and the sandbox lives", async () => {
    const hog = await client.exec(box, `node -e 'const held = []; for (;;) held.push(Buffer.alloc(64 << 20, 1))'`, { timeoutMs: 60_000 });
    if (hog.exitCode === 0) throw new Error("it ended normally");
    expect("a command after it", await run(box, "echo alive"), "alive\n");
  });

  await step("reaches an allowed host and the model proxy", async () => {
    expect(ALLOWED, await curl(box, `https://${ALLOWED}/is-odd`), "200");
    const proxy = await curl(box, new URL("/api/health", process.env.FACTORY_LLM_URL ?? "http://llm.factory.internal").href);
    if (proxy === "000") throw new Error("the model proxy did not answer");
  });
  await step("reaches no other host, by name, by address or with an allowed name on another address", async () => {
    for (const target of ["https://example.com", "https://1.1.1.1", `--resolve ${ALLOWED}:443:1.1.1.1 https://${ALLOWED}/is-odd`]) expect(target, await curl(box, target), "000");
    expect("the gateway's answer for http://example.com", await curl(box, "http://example.com"), "403");
    expect("a name lookup", (await run(box, "getent ahostsv4 example.com | awk 'NR == 1 { print $1 }'")).trim(), (await api.bridgeAddress()).split("/")[0]);
  });
  await step("a lookup of a record the bridge does not serve is answered, not refused, or programs built on musl find no host", async () => {
    expect("the answer for an IPv6 address", (await run(box, `node -e 'require("node:dns").resolve6("${ALLOWED}", (error) => console.log(error?.code))'`)).trim(), "ENODATA");
  });
  await step("reaches no port of the host but the gateway's", async () => {
    const addresses = Object.values(networkInterfaces()).flatMap((list) => list ?? []).filter((entry) => entry.family === "IPv4" && !entry.internal);
    const tries = addresses.flatMap(({ address }) => [22, 53, 3000, 5432, 8443].map(async (port) => ((await opens(box, address, port)) ? [`${address}:${port}`] : [])));
    const reached = (await Promise.all(tries)).flat().filter((target) => target !== `${settings.bridgeAddress?.split("/")[0]}:53`);
    expect("ports reached", reached.join(" "), "");
  });

  let snapshotId!: Awaited<ReturnType<SandboxClient["snapshot"]>>["id"];
  await step("snapshot", async () => {
    await run(box, "echo before > /root/state; mkdir /root/fresh; for i in $(seq 2000); do echo $i > /root/fresh/$i; done");
    snapshotId = (await client.snapshot(box, { name: "check", ttlSeconds: 1_800 })).id;
    await run(box, "echo after > /root/state");
  });
  let clone!: Box;
  await step("create from the snapshot", async () => (clone = await boot({ kind: "snapshot", snapshotId }, { type: "allow-list", hosts: [ALLOWED, ...DOCKER_HUB_HOSTS] })));
  await step("the clone holds the snapshot's files under its own name and address", async () => {
    expect("its file", await run(clone, "cat /root/state"), "before\n");
    expect("files written right before the snapshot", await run(clone, "cat /root/fresh/* | sort -n | md5sum"), await run(clone, "seq 2000 | md5sum"));
    const [one, other] = await Promise.all([box, clone].map((id) => run(id, "hostname; hostname -I")));
    if (one!.split("\n").some((line, i) => line !== "" && line === other!.split("\n")[i])) throw new Error(`both are ${one}`);
  });
  await step("one sandbox cannot reach another", async () => {
    await run(clone, "setsid -f node -e 'require(\"http\").createServer((_, res) => res.end()).listen(8000)' >/dev/null 2>&1; sleep 1");
    expect("the clone's own port", await opens(clone, "127.0.0.1", 8_000), true);
    expect("that port from the other sandbox", await opens(box, (await addressOf(clone))!, 8_000), false);
  });
  await step("a deny-all sandbox has no network", async () => {
    const closed = await boot({ kind: "snapshot", snapshotId }, { type: "deny-all" });
    expect(ALLOWED, await curl(closed, `https://${ALLOWED}`), "000");
    expect("its interfaces", (await run(closed, "ls /sys/class/net")).trim(), "lo");
  });

  await step("an agent's browser opens a page and takes a screenshot", async () => {
    await run(clone, `cd /tmp && runuser -u runner -- env HOME=$(getent passwd runner | cut -d: -f6) AGENT_BROWSER_EXECUTABLE_PATH=/usr/local/bin/chrome-headless-shell AGENT_BROWSER_NO_VERSION_CHECK=1 AGENT_BROWSER_ARGS=--no-sandbox sh -c 'agent-browser open "data:text/html,<h1>ok</h1>" && agent-browser screenshot /tmp/check.png && agent-browser close && test -s /tmp/check.png'`);
  });

  if (settings.instanceType === "virtual-machine") {
    const asAgent = (command: string) => client.exec(clone, `cd /tmp && runuser -u runner -- bash -c '${command}'`, { timeoutMs: 120_000 });
    await step("the agent runs a database in Docker and reaches it on a published port", async () => {
      const pulled = await asAgent("for try in 1 2 3; do timeout 35 docker pull -q postgres:17-alpine && exit; done; exit 1");
      expect("the pull's exit code", pulled.exitCode, 0);
      const ran = await asAgent("docker run -d --name db -p 5433:5432 -e POSTGRES_PASSWORD=x postgres:17-alpine >/dev/null && for try in {1..60}; do docker exec db pg_isready -qh 127.0.0.1 && break; sleep 0.5; done; docker exec db psql -h 127.0.0.1 -U postgres -tAc \"select 40 + 2\"");
      expect("the query's answer", ran.stdout.trim(), "42");
      expect("the published port", await opens(clone, "127.0.0.1", 5_433), true);
    });
    await step("Docker reaches no registry off the allow-list", async () => {
      const refused = await asAgent("docker pull -q quay.io/prometheus/busybox");
      if (refused.exitCode === 0 || !/quay\.io.*unrecognized name/s.test(refused.stderr)) throw new Error(`exit ${refused.exitCode}: ${refused.stderr.trim()}`);
    });
    await step("stopping the Docker unit ends every container, and the next command starts Docker again with its images", async () => {
      await run(clone, "systemctl stop factory-docker.socket factory-docker.service; systemctl start factory-docker.socket");
      expect("postgres processes left", (await client.exec(clone, "pgrep -c postgres")).stdout.trim(), "0");
      expect("the image", (await asAgent("docker images --format {{.Repository}}")).stdout.trim(), "postgres");
    });
  }

  await step("suspend stops an unused sandbox", async () => {
    // Incus lists a command as in use for 5 s after its end.
    let suspended = false;
    for (let tries = 0; tries < 15 && !suspended; tries++) {
      suspended = await api.suspendIdle(box, new Date(Date.now() + 60_000));
      if (!suspended) await Bun.sleep(1_000);
    }
    expect("suspended", suspended, true);
    expect("its status", (await client.get(box)).status, "suspended");
  });
  await step("the next command wakes it with its files, address and network", async () => {
    const before = await addressOf(box);
    expect("its file", await run(box, "cat /root/state"), "after\n");
    expect("its address", (await run(box, "hostname -I")).trim(), before);
    expect(ALLOWED, await curl(box, `https://${ALLOWED}/is-odd`), "200");
  });
  await step("the sandbox cap refuses one more", async () => {
    const live = (await client.listAll({ status: ["running", "creating"] })).length;
    const refused = await connect(live).create({ name: "check-over", sandboxGroupId: groupId, networkPolicy: { type: "deny-all" } }).then(
      () => null,
      (error: { statusCode?: number }) => error.statusCode,
    );
    expect("the status", refused, 429);
  });
  await step("a clone outlives its snapshot", async () => {
    await client.deleteSnapshot(groupId, snapshotId);
    expect("the snapshot", await client.getSnapshot(groupId, snapshotId), null);
    expect("the clone's file", await run(clone, "cat /root/state"), "before\n");
  });
} finally {
  await step("terminate them all", async () => {
    await Promise.all(made.map((sandbox) => client.terminate(sandbox.id)));
    const left = new Set((await client.listAll()).map((sandbox) => sandbox.id));
    expect("sandboxes left", made.filter((sandbox) => left.has(sandbox.id)).length, 0);
  });
  await database.end();
}
console.log(failed === 0 ? "Every check passed." : `${failed} checks failed.`);
process.exit(failed === 0 ? 0 : 1);
