import { readFileSync } from "node:fs";
import http, { type IncomingHttpHeaders } from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import type { IncusEndpoint } from "./config";
import { openWebSocket, type WebSocketClient, type WebSocketHandlers } from "./websocket";

export interface IncusRequest {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
  signal?: AbortSignal;
}

export interface IncusResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

/** The two things the backend needs from a daemon. Tests hand in a transport that points at a mock server. */
export interface IncusTransport {
  request(input: IncusRequest): Promise<IncusResponse>;
  websocket(path: string, handlers: WebSocketHandlers): Promise<WebSocketClient>;
}

interface Dialer {
  options: http.RequestOptions | https.RequestOptions;
  secure: boolean;
  host: string;
  connect(): net.Socket;
}

function dialerOf(endpoint: IncusEndpoint): Dialer {
  if (endpoint.kind === "unix") {
    return { options: { socketPath: endpoint.socketPath }, secure: false, host: "incus", connect: () => net.connect(endpoint.socketPath) };
  }
  const { hostname, port } = new URL(endpoint.url);
  /** Incus signs its own certificate, so the server is trusted because it presents exactly the pinned one, whatever name it carries. */
  const identity = {
    cert: readFileSync(endpoint.certFile),
    key: readFileSync(endpoint.keyFile),
    ca: readFileSync(endpoint.serverCertFile),
    checkServerIdentity: () => undefined,
  };
  const target = { host: hostname, port: Number(port || 443) };
  return { options: { ...target, ...identity }, secure: true, host: `${hostname}:${target.port}`, connect: () => tls.connect({ ...target, ...identity }) };
}

export function incusTransport(endpoint: IncusEndpoint): IncusTransport {
  let known: Dialer | undefined;
  const dialer = () => (known ??= dialerOf(endpoint));
  return {
    request({ method, path, headers = {}, body, signal }) {
      const { options, secure, host } = dialer();
      return new Promise((resolve, reject) => {
        const payload = body === undefined ? undefined : Buffer.from(body as Uint8Array);
        const request = (secure ? https : http).request(
          { ...options, method, path, agent: false, headers: { host, ...headers, ...(payload ? { "content-length": String(payload.length) } : {}) }, ...(signal ? { signal } : {}) },
          (response) => {
            const chunks: Buffer[] = [];
            response.on("data", (chunk: Buffer) => chunks.push(chunk));
            response.on("error", reject);
            response.on("end", () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks) }));
          },
        );
        request.on("error", reject);
        request.end(payload);
      });
    },
    async websocket(path, handlers) {
      const { connect, host } = dialer();
      return openWebSocket(connect(), { path, host }, handlers);
    },
  };
}
