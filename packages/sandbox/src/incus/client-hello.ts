export type ServerName = { kind: "host"; host: string } | { kind: "incomplete" } | { kind: "none" };

const HANDSHAKE_RECORD = 22;
const CLIENT_HELLO = 1;
const SERVER_NAME = 0;
const HOST_NAME = 0;
export const CLIENT_HELLO_MAX_BYTES = 64 * 1024;

const HOST = /^(?=.{1,253}$)[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?(?:\.[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?)*$/;

/** The host a request names, lowercase and without a trailing dot, or null when it is no DNS name. */
export function hostName(value: string): string | null {
  const host = value.toLowerCase().replace(/\.$/, "");
  return HOST.test(host) ? host : null;
}

class Reader {
  private at = 0;
  constructor(private readonly bytes: Buffer) {}
  number(size: 1 | 2 | 3): number {
    const value = this.bytes.readUIntBE(this.at, size);
    this.at += size;
    return value;
  }
  take(size: number): Buffer {
    if (this.at + size > this.bytes.length) throw new RangeError("truncated");
    this.at += size;
    return this.bytes.subarray(this.at - size, this.at);
  }
  get left(): number {
    return this.bytes.length - this.at;
  }
}

/** Joins the handshake message, which a client may split over several TLS records. Null while bytes are missing. */
function clientHello(bytes: Buffer): Buffer | null | "none" {
  const parts: Buffer[] = [];
  let have = 0;
  for (let at = 0; ; ) {
    if (bytes.length > at && bytes[at] !== HANDSHAKE_RECORD) return "none";
    if (bytes.length < at + 5) return null;
    const length = bytes.readUInt16BE(at + 3);
    if (bytes.length < at + 5 + length) return null;
    parts.push(bytes.subarray(at + 5, at + 5 + length));
    have += length;
    at += 5 + length;
    if (have < 4) continue;
    const message = Buffer.concat(parts);
    if (message[0] !== CLIENT_HELLO) return "none";
    const size = message.readUIntBE(1, 3);
    if (size > CLIENT_HELLO_MAX_BYTES) return "none";
    if (message.length >= 4 + size) return message.subarray(4, 4 + size);
  }
}

/** Reads the server name a TLS client asks for (RFC 6066 §3) without ending its TLS session. */
export function serverNameOf(bytes: Buffer): ServerName {
  const hello = clientHello(bytes);
  if (hello === null) return bytes.length > CLIENT_HELLO_MAX_BYTES ? { kind: "none" } : { kind: "incomplete" };
  if (hello === "none") return { kind: "none" };
  try {
    const reader = new Reader(hello);
    reader.take(2 + 32);
    reader.take(reader.number(1));
    reader.take(reader.number(2));
    reader.take(reader.number(1));
    const extensions = new Reader(reader.take(reader.number(2)));
    while (extensions.left > 0) {
      const type = extensions.number(2);
      const body = new Reader(extensions.take(extensions.number(2)));
      if (type !== SERVER_NAME) continue;
      const names = new Reader(body.take(body.number(2)));
      while (names.left > 0) {
        const kind = names.number(1);
        const host = hostName(names.take(names.number(2)).toString("latin1"));
        if (kind === HOST_NAME) return host ? { kind: "host", host } : { kind: "none" };
      }
    }
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
  }
  return { kind: "none" };
}
