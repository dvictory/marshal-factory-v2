import { createHash, randomBytes } from "node:crypto";
import type { Duplex } from "node:stream";

/** RFC 6455 §1.3. */
const ACCEPT_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const HANDSHAKE_MAX_BYTES = 16 * 1024;
const FRAME_MAX_BYTES = 16 * 1024 * 1024;
const HANDSHAKE_TIMEOUT_MS = 10_000;
/** Incus pings every 10 s, so this much silence means the peer is gone. */
const SILENCE_MAX_MS = 45_000;

const OPCODE = { continuation: 0x0, text: 0x1, binary: 0x2, close: 0x8, ping: 0x9, pong: 0xa } as const;

export interface WebSocketHandlers {
  onBinary(data: Buffer): void;
  /** The peer finished sending: a text frame (Incus's end-of-stream marker), a close frame, or a closed socket. */
  onEnd(): void;
  onError(error: Error): void;
}

export interface WebSocketClient {
  /** An empty text frame, which Incus reads as the end of stdin. */
  sendEnd(): void;
  pause(): void;
  resume(): void;
  destroy(): void;
}

export const acceptFor = (key: string): string => createHash("sha1").update(key + ACCEPT_GUID).digest("base64");

/** A client frame, which RFC 6455 §5.3 requires to be masked. Control frames and end markers all fit a 7-bit length. */
function clientFrame(opcode: number, payload: Buffer): Buffer {
  if (payload.length > 125) throw new Error("this client sends only short frames");
  const mask = randomBytes(4);
  const masked = Buffer.from(payload.map((byte, i) => byte ^ mask[i % 4]!));
  return Buffer.concat([Buffer.from([0x80 | opcode, 0x80 | payload.length]), mask, masked]);
}

interface Frame {
  opcode: number;
  payload: Buffer;
  size: number;
}

function readFrame(buffer: Buffer): Frame | null {
  if (buffer.length < 2) return null;
  const opcode = buffer[0]! & 0x0f;
  if (buffer[1]! & 0x80) throw new Error("the server sent a masked websocket frame");
  let length = buffer[1]! & 0x7f;
  let head = 2;
  if (length === 126) {
    if (buffer.length < 4) return null;
    length = buffer.readUInt16BE(2);
    head = 4;
  } else if (length === 127) {
    if (buffer.length < 10) return null;
    const long = buffer.readBigUInt64BE(2);
    if (long > BigInt(FRAME_MAX_BYTES)) throw new Error(`the server sent a websocket frame of ${long} bytes`);
    length = Number(long);
    head = 10;
  }
  if (length > FRAME_MAX_BYTES) throw new Error(`the server sent a websocket frame of ${length} bytes`);
  if (buffer.length < head + length) return null;
  return { opcode, payload: buffer.subarray(head, head + length), size: head + length };
}

/**
 * Upgrades a connected socket. Incus speaks plain RFC 6455 without extensions, and the WHATWG WebSocket in Node reaches
 * neither a unix socket nor a server that asks for a client certificate, so the framing is done here.
 */
export function openWebSocket(socket: Duplex, target: { path: string; host: string }, handlers: WebSocketHandlers): Promise<WebSocketClient> {
  const key = randomBytes(16).toString("base64");
  let buffered: Buffer = Buffer.alloc(0);
  let open = false;
  let over = false;
  let silence: ReturnType<typeof setTimeout> | undefined;
  let continued: number = OPCODE.binary;

  const finish = (error?: Error) => {
    if (over) return;
    over = true;
    clearTimeout(silence);
    if (error) handlers.onError(error);
    else handlers.onEnd();
  };
  const heard = () => {
    clearTimeout(silence);
    if (over) return;
    silence = setTimeout(() => {
      finish(new Error(`the websocket heard nothing for ${SILENCE_MAX_MS} ms`));
      socket.destroy();
    }, SILENCE_MAX_MS);
  };
  const client: WebSocketClient = {
    sendEnd: () => void socket.write(clientFrame(OPCODE.text, Buffer.alloc(0))),
    pause: () => {
      clearTimeout(silence);
      socket.pause();
    },
    resume: () => {
      heard();
      socket.resume();
    },
    destroy: () => {
      over = true;
      clearTimeout(silence);
      socket.destroy();
    },
  };

  function drainFrames(): void {
    for (let frame = readFrame(buffered); frame && !over; frame = readFrame(buffered)) {
      buffered = buffered.subarray(frame.size);
      const kind = frame.opcode === OPCODE.continuation ? continued : frame.opcode;
      if (kind === OPCODE.binary || kind === OPCODE.text) continued = kind;
      if (kind === OPCODE.binary) handlers.onBinary(frame.payload);
      else if (kind === OPCODE.ping) socket.write(clientFrame(OPCODE.pong, frame.payload.subarray(0, 125)));
      else if (kind === OPCODE.text || kind === OPCODE.close) finish();
    }
  }

  return new Promise((resolve, reject) => {
    const handshake = setTimeout(() => refuse(new Error(`no websocket handshake in ${HANDSHAKE_TIMEOUT_MS} ms`)), HANDSHAKE_TIMEOUT_MS);
    const refuse = (error: Error) => {
      clearTimeout(handshake);
      over = true;
      socket.destroy();
      reject(error);
    };
    const failed = (error: Error) => (open ? finish(error) : refuse(error));

    socket.on("error", failed);
    socket.on("close", () => (open ? finish() : refuse(new Error("the connection closed during the websocket handshake"))));
    socket.on("data", (chunk: Buffer) => {
      buffered = buffered.length === 0 ? chunk : Buffer.concat([buffered, chunk]);
      try {
        if (!open) {
          const end = buffered.indexOf("\r\n\r\n");
          if (end === -1) {
            if (buffered.length > HANDSHAKE_MAX_BYTES) refuse(new Error("the websocket handshake answer is too long"));
            return;
          }
          const [status = "", ...lines] = buffered.subarray(0, end).toString("latin1").split("\r\n");
          const accept = lines.find((line) => /^sec-websocket-accept:/i.test(line))?.split(":")[1]?.trim();
          if (!/^HTTP\/1\.1 101 /.test(status) || accept !== acceptFor(key)) return refuse(new Error(`the websocket was refused: ${status.slice(0, 200)}`));
          buffered = buffered.subarray(end + 4);
          open = true;
          clearTimeout(handshake);
          resolve(client);
        }
        heard();
        drainFrames();
      } catch (error) {
        failed(error as Error);
        socket.destroy();
      }
    });
    socket.write(
      [`GET ${target.path} HTTP/1.1`, `Host: ${target.host}`, "Connection: Upgrade", "Upgrade: websocket", "Sec-WebSocket-Version: 13", `Sec-WebSocket-Key: ${key}`, "", ""].join("\r\n"),
    );
  });
}
