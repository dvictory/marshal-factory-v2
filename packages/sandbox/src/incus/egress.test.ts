import { SandboxGroupId, SandboxId } from "@factory/core";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import http from "node:http";
import net from "node:net";
import tls from "node:tls";
import type { SandboxPolicyInput } from "../api";
import { allows, type EgressGateway, egressGateway, egressGatewayConfig, isPrivateAddress } from "./egress";
import type { Sandbox } from "./instances";

const HERE = "127.0.0.1";
let sandboxes: Sandbox[];
let refusals: Record<string, unknown>[];
let resolved: string[];
let gateway: EgressGateway;
let tlsUpstream: net.Server;
let httpUpstream: http.Server;
const opened: { hello: Buffer }[] = [];

const sandbox = (policy: SandboxPolicyInput, address = HERE): Sandbox => ({
  id: SandboxId.parse("sbx-a"), groupId: SandboxGroupId.parse("sbg-factory"), name: "job", incusStatus: "Running", policy, env: {}, address,
  createdAt: new Date(), idleSeconds: 900, activeAt: new Date(), expiresAt: null, suspendedAt: null,
});
const list = (...hosts: string[]): SandboxPolicyInput => ({ type: "allow-list", rules: hosts.map((domain) => ({ domain })) });
const portOf = (server: net.Server) => (server.address() as net.AddressInfo).port;
const listening = (server: net.Server) => new Promise<void>((resolve) => server.listen(0, HERE, () => resolve()));

beforeEach(async () => {
  sandboxes = [];
  refusals = [];
  opened.length = 0;
  resolved = [HERE];
  // Answers the hello with a marker, so the test sees that both directions pass through unopened.
  tlsUpstream = net.createServer((socket) => {
    socket.on("error", () => {});
    socket.once("data", (hello: Buffer) => (opened.push({ hello }), socket.end("from upstream")));
  });
  httpUpstream = http.createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ method: request.method, url: request.url, host: request.headers.host, cookie: request.headers.cookie ?? null, forwarded: request.headers["x-forwarded-for"] ?? null, auth: request.headers.authorization ?? null, body }));
    });
  });
  await Promise.all([listening(tlsUpstream), listening(httpUpstream)]);
  gateway = await egressGateway({
    config: { listenHost: HERE, httpsPort: 0, httpPort: 0, llm: { host: "llm.factory.internal", path: "/api/llm", upstream: new URL(`http://${HERE}:${portOf(httpUpstream)}`) }, privateHosts: new Set(["mirror.lan", "github.com"]) },
    sandboxes: async () => sandboxes,
    resolve: async () => resolved,
    upstreamPort: { https: portOf(tlsUpstream), http: portOf(httpUpstream) },
    log: (_msg, fields) => void refusals.push(fields ?? {}),
  });
});
afterEach(async () => {
  await gateway.close();
  tlsUpstream.close();
  httpUpstream.close();
});

/** The first bytes the far end answers to a real TLS hello for `servername`. */
function dial(servername: string): Promise<string> {
  return new Promise((resolve) => {
    const raw = net.connect(gateway.httpsPort, HERE);
    let answer = Buffer.alloc(0);
    raw.on("data", (data: Buffer) => (answer = Buffer.concat([answer, data])));
    raw.on("error", () => {});
    raw.on("close", () => resolve(answer.toString("latin1")));
    void helloFor(servername).then((hello) => raw.write(hello));
  });
}
async function helloFor(servername: string): Promise<Buffer> {
  const catcher = net.createServer();
  await listening(catcher);
  const hello = new Promise<Buffer>((resolve) => catcher.once("connection", (socket) => (socket.on("error", () => {}), socket.once("data", (data: Buffer) => (resolve(data), socket.destroy(), catcher.close())))));
  tls.connect({ port: portOf(catcher), host: HERE, servername, rejectUnauthorized: false }).on("error", () => {});
  return hello;
}
const get = (host: string, path = "/", init: { method?: string; body?: string; headers?: Record<string, string> } = {}) =>
  new Promise<{ status: number; body: string }>((resolve, reject) => {
    const request = http.request({ host: HERE, port: gateway.httpPort, path, method: init.method ?? "GET", headers: { host, ...init.headers }, agent: false }, (response) => {
      let body = "";
      response.on("data", (chunk) => (body += chunk));
      response.on("end", () => resolve({ status: response.statusCode ?? 0, body }));
    });
    request.on("error", reject);
    request.end(init.body);
  });

describe("TLS", () => {
  test("an allowed name passes through unopened, and any other is refused with an alert", async () => {
    sandboxes = [sandbox(list("github.com"))];
    expect(await dial("github.com")).toBe("from upstream");
    expect(opened[0]?.hello[0], "the upstream gets the client's own hello").toBe(22);
    expect(await dial("evil.example")).toBe("\x15\x03\x01\x00\x02\x02\x70");
    expect(opened).toHaveLength(1);
    expect(refusals).toEqual([{ address: HERE, host: "evil.example", reason: "not_allowed" }]);
  });

  test("an address no sandbox holds gets nothing, whatever it asks for", async () => {
    sandboxes = [sandbox({ type: "allow-all" }, "10.77.0.99")];
    expect(await dial("github.com")).toBe("\x15\x03\x01\x00\x02\x02\x70");
    expect(refusals[0]?.reason).toBe("unknown_sandbox");
  });

  test("a name that resolves to this host or the LAN is refused unless it is listed as private", async () => {
    sandboxes = [sandbox({ type: "allow-all" })];
    resolved = ["127.0.0.1", "10.0.0.5"];
    expect(await dial("rebind.example")).not.toBe("from upstream");
    expect(refusals[0]?.reason).toBe("private_address");
    expect(await dial("mirror.lan")).toBe("from upstream");
  });

  test("something that is not TLS is refused", async () => {
    sandboxes = [sandbox({ type: "allow-all" })];
    const closed = new Promise<void>((resolve) => {
      const raw = net.connect(gateway.httpsPort, HERE, () => raw.write("SSH-2.0-x\r\n"));
      raw.on("error", () => {}).on("data", () => {}).on("close", () => resolve());
    });
    await closed;
    expect(refusals[0]?.reason).toBe("no_host");
  });
});

describe("plain HTTP", () => {
  test("the model proxy is reachable by its name, with its credential and body, and nothing the sandbox forged", async () => {
    sandboxes = [sandbox(list("llm.factory.internal"))];
    const answer = await get("llm.factory.internal", "/api/llm/anthropic/v1/messages?beta=true", { method: "POST", body: "{\"x\":1}", headers: { authorization: "Bearer t", cookie: "session=stolen", "x-forwarded-for": "1.2.3.4" } });
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.body)).toEqual({ method: "POST", url: "/api/llm/anthropic/v1/messages?beta=true", host: `${HERE}:${portOf(httpUpstream)}`, cookie: null, forwarded: null, auth: "Bearer t", body: "{\"x\":1}" });
  });

  test("the rest of the dashboard behind that name is not", async () => {
    sandboxes = [sandbox({ type: "allow-all" })];
    for (const path of ["/", "/settings", "/api/auth/session", "/api/llm/../auth/session", "/api/llm/%2e%2e/auth/session", "/api/llmx", "//evil/api/llm/"]) {
      expect((await get("llm.factory.internal", path)).status, path).toBe(403);
    }
  });

  test("each request on a host is held against the allow-list", async () => {
    sandboxes = [sandbox(list("mirror.lan"))];
    expect((await get("mirror.lan", "/debian/")).status).toBe(200);
    expect((await get("other.lan")).status).toBe(403);
    expect((await get("llm.factory.internal", "/api/llm/x")).status).toBe(403);
  });
});

test("allow rules match a host exactly, or its subdomains with a leading wildcard", () => {
  expect(allows(list("github.com"), "github.com")).toBe(true);
  expect(allows(list("github.com"), "api.github.com")).toBe(false);
  expect(allows(list("*.github.com"), "api.github.com")).toBe(true);
  expect(allows(list("*.github.com"), "github.com")).toBe(false);
  expect(allows(list("*.github.com"), "evilgithub.com")).toBe(false);
  expect(allows({ type: "deny-all" }, "github.com")).toBe(false);
  expect(allows({ type: "allow-all" }, "github.com")).toBe(true);
});

test("only public unicast addresses count as public", () => {
  for (const address of ["127.0.0.1", "10.1.2.3", "172.31.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "255.255.255.255", "::1", "::", "fe80::1", "fd00::1", "::ffff:10.0.0.1", "::ffff:a00:1", "64:ff9b::a00:1", "nonsense"]) expect(isPrivateAddress(address), address).toBe(true);
  for (const address of ["140.82.112.3", "8.8.8.8", "172.32.0.1", "2606:50c0:8000::153"]) expect(isPrivateAddress(address), address).toBe(false);
});

test("the gateway listens on the bridge's own address and takes the proxy's name and path from FACTORY_LLM_URL", () => {
  const config = egressGatewayConfig({ FACTORY_LLM_URL: "http://llm.factory.internal/api/llm", FACTORY_EGRESS_PRIVATE_HOSTS: "npm.lan, Git.LAN,," }, "10.77.0.1/22");
  expect(config).toMatchObject({ listenHost: "10.77.0.1", httpsPort: 443, httpPort: 80, llm: { host: "llm.factory.internal", path: "/api/llm" } });
  expect(config.llm?.upstream.href).toBe("http://127.0.0.1:3000/");
  expect([...config.privateHosts]).toEqual(["npm.lan", "git.lan"]);
  expect(egressGatewayConfig({ FACTORY_LLM_URL: "" }, "10.77.0.1/22").llm).toBeNull();
});
