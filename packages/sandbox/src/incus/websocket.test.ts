import { expect, test } from "bun:test";
import { Duplex } from "node:stream";
import { acceptFor, openWebSocket } from "./websocket";

/** A peer whose every byte the test writes. */
function wire() {
  const sent: Buffer[] = [];
  const socket = new Duplex({ read() {}, write: (chunk: Buffer, _encoding, done) => (sent.push(Buffer.from(chunk)), done()) });
  return { socket, sent, say: (...bytes: (string | Buffer)[]) => void bytes.map((part) => socket.push(part)) };
}
const frame = (opcode: number, payload: Buffer, fin = true) => {
  const head = payload.length < 126 ? Buffer.from([0, payload.length]) : payload.length < 65_536 ? Buffer.from([0, 126, payload.length >> 8, payload.length & 255]) : Buffer.concat([Buffer.from([0, 127]), Buffer.from(BigInt(payload.length).toString(16).padStart(16, "0"), "hex")]);
  head[0] = (fin ? 0x80 : 0) | opcode;
  return Buffer.concat([head, payload]);
};
const tick = () => new Promise((resolve) => setImmediate(resolve));

function dial() {
  const peer = wire();
  const heard = { binary: [] as Buffer[], ends: 0, errors: [] as string[] };
  const opening = openWebSocket(peer.socket, { path: "/ws", host: "incus" }, { onBinary: (data) => void heard.binary.push(Buffer.from(data)), onEnd: () => void heard.ends++, onError: (error) => void heard.errors.push(error.message) });
  const key = /Sec-WebSocket-Key: (.+)\r\n/.exec(peer.sent[0]!.toString())![1]!;
  const accept = `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ${acceptFor(key)}\r\n\r\n`;
  return { ...peer, heard, opening, accept };
}

test("the accept key is the one RFC 6455 works out", () => {
  expect(acceptFor("dGhlIHNhbXBsZSBub25jZQ==")).toBe("s3pPLMBiTxaQ9kYGzzhZRbK+xOo=");
});

test("frames of every length survive any split, including one that rides on the handshake", async () => {
  const payloads = [0, 1, 125, 126, 65_535, 65_536, 200_000].map((size) => Buffer.alloc(size, size % 251));
  const { say, heard, opening, accept, socket } = dial();
  const bytes = Buffer.concat([Buffer.from(accept), ...payloads.map((payload) => frame(2, payload))]);
  for (let at = 0; at < bytes.length; at += 7_919) say(bytes.subarray(at, at + 7_919));
  const client = await opening;
  await tick();
  expect(heard.binary.map((data) => data.length)).toEqual(payloads.map((payload) => payload.length));
  expect(heard.binary.every((data, i) => data.equals(payloads[i]!))).toBe(true);
  client.destroy();
  expect(socket.destroyed).toBe(true);
});

test("a ping is answered with its own payload, masked, and a fragmented message is joined in order", async () => {
  const { say, heard, opening, accept, sent } = dial();
  say(accept);
  const client = await opening;
  say(frame(2, Buffer.from("he"), false), frame(9, Buffer.from("keepalive")), frame(0, Buffer.from("llo")));
  await tick();
  expect(Buffer.concat(heard.binary).toString()).toBe("hello");
  const pong = sent.at(-1)!;
  expect([pong[0], pong[1]]).toEqual([0x8a, 0x80 | 9]);
  expect(Buffer.from(pong.subarray(6).map((byte, i) => byte ^ pong[2 + (i % 4)]!)).toString()).toBe("keepalive");
  client.destroy();
});

test("a text frame, a close frame and a closed socket each end the stream once", async () => {
  for (const end of [frame(1, Buffer.alloc(0)), frame(8, Buffer.alloc(0)), null]) {
    const { say, heard, opening, accept, socket } = dial();
    say(accept);
    await opening;
    if (end) say(end);
    await tick();
    socket.destroy();
    await tick();
    expect(heard).toMatchObject({ ends: 1, errors: [] });
  }
});

test("a refused, forged or cut-off handshake rejects", async () => {
  const refused = dial();
  refused.say("HTTP/1.1 403 Forbidden\r\n\r\n");
  await expect(refused.opening).rejects.toThrow("403 Forbidden");
  const forged = dial();
  forged.say("HTTP/1.1 101 Switching Protocols\r\nSec-WebSocket-Accept: bm9wZQ==\r\n\r\n");
  await expect(forged.opening).rejects.toThrow("refused");
  const cut = dial();
  cut.socket.destroy();
  await expect(cut.opening).rejects.toThrow("closed during the websocket handshake");
});

test("a masked or an oversized server frame fails the stream", async () => {
  for (const bytes of [Buffer.from([0x82, 0x81, 0, 0, 0, 0, 1]), Buffer.concat([Buffer.from([0x82, 127]), Buffer.from("00000000ffffffff", "hex")])]) {
    const { say, heard, opening, accept } = dial();
    say(accept);
    await opening;
    say(bytes);
    await tick();
    expect(heard.errors).toHaveLength(1);
  }
});
