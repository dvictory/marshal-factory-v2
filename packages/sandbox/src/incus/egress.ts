import { DEFAULT_LLM_UPSTREAM } from "@factory/core";
import dns from "node:dns/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import net from "node:net";
import { z } from "zod";
import type { SandboxPolicyInput } from "../api";
import type { Log } from "../snapshot-build";
import { parseBridge } from "./address";
import { CLIENT_HELLO_MAX_BYTES, hostName, serverNameOf } from "./client-hello";
import type { Sandbox } from "./instances";

export interface EgressGatewayConfig {
  listenHost: string;
  httpsPort: number;
  httpPort: number;
  /** The name sandboxes reach the model proxy by. The gateway forwards only the proxy's path to the dashboard. */
  llm: { host: string; path: string; upstream: URL } | null;
  /** Names that may resolve to a private address, such as a package mirror on the LAN. */
  privateHosts: ReadonlySet<string>;
}

export interface EgressGatewayDeps {
  config: EgressGatewayConfig;
  sandboxes: () => Promise<Sandbox[]>;
  resolve?: (host: string) => Promise<string[]>;
  /** Where allowed traffic goes. Tests point it at local servers. */
  upstreamPort?: { https: number; http: number };
  log: Log;
}

export interface EgressGateway {
  httpsPort: number;
  httpPort: number;
  close(): Promise<void>;
}

const HELLO_TIMEOUT_MS = 10_000;
const CONNECT_TIMEOUT_MS = 15_000;
const IDLE_TIMEOUT_MS = 30 * 60_000;
/** How stale the address book may be. A sandbox's policy never changes, and addresses are handed out at random. */
const DIRECTORY_MS = 2_000;
const CONNECTIONS_PER_SANDBOX = 512;
/** TLS alert: fatal, unrecognized_name. The client then reports a refused name at once instead of a reset. */
const UNRECOGNIZED_NAME = Buffer.from([0x15, 0x03, 0x01, 0x00, 0x02, 0x02, 0x70]);

const PRIVATE = new net.BlockList();
for (const [subnet, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 3]] as const) {
  PRIVATE.addSubnet(subnet, bits, "ipv4");
}
for (const [subnet, bits] of [["::", 127], ["64:ff9b::", 96], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8]] as const) PRIVATE.addSubnet(subnet, bits, "ipv6");

const unmapped = (address: string): string => /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1] ?? address;

/** Loopback, private, link-local and other addresses that are not the public internet, which includes this host. */
export function isPrivateAddress(address: string): boolean {
  const plain = unmapped(address);
  const family = net.isIP(plain);
  return family === 0 || (family === 6 && /^::ffff:/i.test(plain)) || PRIVATE.check(plain, family === 4 ? "ipv4" : "ipv6");
}

export function allows(policy: SandboxPolicyInput, host: string): boolean {
  if (policy.type !== "allow-list") return policy.type === "allow-all";
  return policy.rules.some(({ domain }) => {
    const rule = domain.toLowerCase();
    return rule.startsWith("*.") ? host.endsWith(rule.slice(1)) : host === rule;
  });
}

type Refusal = "unknown_sandbox" | "no_host" | "not_allowed" | "private_address" | "unresolved" | "too_many_connections";
class Refused extends Error {
  constructor(readonly reason: Refusal) {
    super(reason);
  }
}

const HOP_BY_HOP = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade", "host", "cookie", "forwarded"]);
const forwardable = (headers: IncomingMessage["headers"]) => Object.fromEntries(Object.entries(headers).filter(([name, value]) => value !== undefined && !HOP_BY_HOP.has(name) && !name.startsWith("x-forwarded-")));

/**
 * The only way out of the sandbox bridge. The bridge's DNS answers every name with this gateway's address and its ACL
 * drops everything else, so a sandbox can reach a host only by naming it here: in the TLS server name, or in the Host
 * header. Each name is held against the allow-list of the sandbox that owns the source address. TLS is passed through unopened.
 */
export async function egressGateway({ config, sandboxes, resolve = lookupAll, upstreamPort = { https: 443, http: 80 }, log }: EgressGatewayDeps): Promise<EgressGateway> {
  let directory: { at: number; byAddress: Promise<Map<string, Sandbox>> } | undefined;
  const connections = new Map<string, number>();
  const sockets = new Set<net.Socket>();

  async function sandboxAt(address: string): Promise<Sandbox> {
    const known = directory && Date.now() - directory.at < DIRECTORY_MS ? directory : undefined;
    const fresh = known ?? { at: Date.now(), byAddress: sandboxes().then((all) => new Map(all.flatMap((sandbox) => (sandbox.address ? [[sandbox.address, sandbox] as const] : [])))) };
    if (!known) {
      directory = fresh;
      fresh.byAddress.catch(() => (directory = undefined));
    }
    const sandbox = (await fresh.byAddress).get(address);
    if (!sandbox) throw new Refused("unknown_sandbox");
    return sandbox;
  }

  async function permit(address: string, host: string | null): Promise<{ sandbox: Sandbox; host: string }> {
    const sandbox = await sandboxAt(address);
    if (!host) throw new Refused("no_host");
    if (!allows(sandbox.policy, host)) throw new Refused("not_allowed");
    return { sandbox, host };
  }

  async function publicAddress(host: string): Promise<string> {
    const found = await resolve(host).catch(() => []);
    if (found.length === 0) throw new Refused("unresolved");
    const usable = config.privateHosts.has(host) ? found[0] : found.find((address) => !isPrivateAddress(address));
    if (!usable) throw new Refused("private_address");
    return usable;
  }

  const refused = (address: string, host: string | null, error: unknown) =>
    log("egress refused", { address, host, reason: error instanceof Refused ? error.reason : error instanceof Error ? error.message : String(error) });

  function track(socket: net.Socket, address: string): boolean {
    const held = connections.get(address) ?? 0;
    if (held >= CONNECTIONS_PER_SANDBOX) return false;
    connections.set(address, held + 1);
    sockets.add(socket);
    socket.on("close", () => {
      sockets.delete(socket);
      const left = (connections.get(address) ?? 1) - 1;
      if (left > 0) connections.set(address, left);
      else connections.delete(address);
    });
    return true;
  }

  const tlsServer = net.createServer((client) => {
    const address = unmapped(client.remoteAddress ?? "");
    client.on("error", () => client.destroy());
    if (!track(client, address)) {
      refused(address, null, new Refused("too_many_connections"));
      return client.destroy();
    }
    const deadline = setTimeout(() => client.destroy(), HELLO_TIMEOUT_MS);
    client.on("close", () => clearTimeout(deadline));
    let seen = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      seen = Buffer.concat([seen, chunk]);
      const name = serverNameOf(seen);
      if (name.kind === "incomplete" && seen.length <= CLIENT_HELLO_MAX_BYTES) return;
      client.off("data", onData);
      client.pause();
      clearTimeout(deadline);
      void passThrough(client, address, name.kind === "host" ? name.host : null, seen);
    };
    client.on("data", onData);
  });

  async function passThrough(client: net.Socket, address: string, host: string | null, hello: Buffer): Promise<void> {
    try {
      const target = await publicAddress((await permit(address, host)).host);
      if (client.destroyed) return;
      const upstream = net.connect({ host: target, port: upstreamPort.https });
      sockets.add(upstream);
      const connecting = setTimeout(() => upstream.destroy(), CONNECT_TIMEOUT_MS);
      upstream.on("close", () => {
        clearTimeout(connecting);
        sockets.delete(upstream);
        client.destroy();
      });
      client.on("close", () => upstream.destroy());
      upstream.on("error", () => upstream.destroy());
      upstream.on("connect", () => {
        clearTimeout(connecting);
        upstream.write(hello);
        client.pipe(upstream);
        upstream.pipe(client);
      });
      for (const socket of [client, upstream]) socket.setTimeout(IDLE_TIMEOUT_MS, () => socket.destroy());
    } catch (error) {
      refused(address, host, error);
      client.end(UNRECOGNIZED_NAME);
    }
  }

  const httpServer = http.createServer((request, response) => void forward(request, response));
  httpServer.on("connection", (socket: net.Socket) => {
    if (!track(socket, unmapped(socket.remoteAddress ?? ""))) socket.destroy();
  });
  httpServer.requestTimeout = 0;

  async function forward(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const address = unmapped(request.socket.remoteAddress ?? "");
    const host = hostName((request.headers.host ?? "").replace(/:\d+$/, ""));
    try {
      const permitted = await permit(address, host);
      const asked = request.url ?? "/";
      const url = new URL(asked.startsWith("/") ? `http://${permitted.host}${asked}` : asked);
      const target = await routeOf(permitted.host, url);
      const upstream = http.request(
        { host: target.address, port: target.port, method: request.method, path: `${url.pathname}${url.search}`, headers: { ...forwardable(request.headers), host: target.hostHeader }, agent: false },
        (answer) => {
          response.writeHead(answer.statusCode ?? 502, Object.fromEntries(Object.entries(answer.headers).filter(([name]) => !HOP_BY_HOP.has(name))));
          response.flushHeaders();
          answer.pipe(response);
          answer.on("error", () => response.destroy());
        },
      );
      upstream.on("error", () => (response.headersSent ? response.destroy() : response.writeHead(502).end("the egress gateway could not reach the host\n")));
      response.on("close", () => upstream.destroy());
      request.pipe(upstream);
    } catch (error) {
      refused(address, host, error);
      request.resume();
      response.writeHead(403, { "content-type": "text/plain" }).end(`the sandbox's egress policy refuses ${host ?? "a request without a host"}\n`);
    }
  }

  async function routeOf(host: string, url: URL): Promise<{ address: string; port: number; hostHeader: string }> {
    const { llm } = config;
    if (!llm || host !== llm.host) return { address: await publicAddress(host), port: upstreamPort.http, hostHeader: host };
    // The dashboard answers on the same port as the model proxy, and a sandbox has no business with the rest of it.
    if (url.pathname !== llm.path && !url.pathname.startsWith(`${llm.path}/`)) throw new Refused("not_allowed");
    return { address: llm.upstream.hostname, port: Number(llm.upstream.port || 80), hostHeader: llm.upstream.host };
  }

  await Promise.all([listen(tlsServer, config.httpsPort, config.listenHost), listen(httpServer, config.httpPort, config.listenHost)]);
  return {
    httpsPort: (tlsServer.address() as net.AddressInfo).port,
    httpPort: (httpServer.address() as net.AddressInfo).port,
    async close() {
      const closed = Promise.all([tlsServer, httpServer].map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
      for (const socket of sockets) socket.destroy();
      httpServer.closeAllConnections();
      await closed;
    },
  };
}

const listen = (server: net.Server, port: number, host: string) =>
  new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });

const lookupAll = async (host: string): Promise<string[]> => (await dns.lookup(host, { all: true, order: "ipv4first" })).map((entry) => entry.address);

const EgressEnv = z.object({
  FACTORY_LLM_URL: z.url({ protocol: /^http$/ }).optional(),
  FACTORY_LLM_UPSTREAM: z.url({ protocol: /^http$/ }).default(DEFAULT_LLM_UPSTREAM),
  FACTORY_EGRESS_PRIVATE_HOSTS: z.string().default(""),
});

export function egressGatewayConfig(env: Record<string, string | undefined>, bridgeAddress: string): EgressGatewayConfig {
  const values = EgressEnv.parse(Object.fromEntries(Object.entries(env).filter(([, value]) => value)));
  const llm = values.FACTORY_LLM_URL ? new URL(values.FACTORY_LLM_URL) : null;
  return {
    listenHost: parseBridge(bridgeAddress).gateway,
    httpsPort: 443,
    httpPort: 80,
    llm: llm ? { host: llm.hostname, path: llm.pathname.replace(/\/$/, ""), upstream: new URL(values.FACTORY_LLM_UPSTREAM) } : null,
    privateHosts: new Set(values.FACTORY_EGRESS_PRIVATE_HOSTS.split(",").flatMap((host) => hostName(host.trim()) ?? [])),
  };
}
