import { expect, test } from "bun:test";
import net from "node:net";
import tls from "node:tls";
import { hostName, serverNameOf } from "./client-hello";

/** What a real TLS client opens with. */
function helloOf(servername: string | undefined): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const server = net.createServer((socket) => {
      socket.once("data", (data: Buffer) => {
        resolve(data);
        socket.destroy();
        server.close();
      });
      socket.on("error", () => {});
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const client = tls.connect({ port: (server.address() as net.AddressInfo).port, host: "127.0.0.1", ...(servername ? { servername } : {}), rejectUnauthorized: false });
      client.on("error", () => {});
    });
  });
}

test("reads the name a real client asks for, however the bytes arrive", async () => {
  const hello = await helloOf("Registry.npmjs.org");
  expect(serverNameOf(hello)).toEqual({ kind: "host", host: "registry.npmjs.org" });
  for (let length = 0; length < hello.length; length++) expect(serverNameOf(hello.subarray(0, length)), `${length} bytes`).toEqual({ kind: "incomplete" });
});

test("joins a hello split over TLS records", async () => {
  const hello = await helloOf("github.com");
  const message = hello.subarray(5);
  const records = [message.subarray(0, 3), message.subarray(3, 60), message.subarray(60)].map((part) => Buffer.concat([Buffer.from([22, 3, 1, part.length >> 8, part.length & 255]), part]));
  expect(serverNameOf(Buffer.concat(records))).toEqual({ kind: "host", host: "github.com" });
});

test("a client that names nobody, or does not speak TLS, has no host", async () => {
  expect(serverNameOf(await helloOf(undefined))).toEqual({ kind: "none" });
  expect(serverNameOf(Buffer.from("SSH-2.0-OpenSSH_9.6\r\n"))).toEqual({ kind: "none" });
  const lying = Buffer.from(await helloOf("github.com"));
  lying.writeUInt16BE(0xffff, 5 + 4 + 2 + 32 + 1 + lying[5 + 4 + 34]!);
  expect(serverNameOf(lying)).toEqual({ kind: "none" });
});

test("a host is lowercased, loses its trailing dot, and must be a DNS name", () => {
  expect(hostName("API.Example.com.")).toBe("api.example.com");
  for (const bad of ["", "a b", "a..b", "-a.com", "a\r\nb", "[::1]", `${"a".repeat(64)}.com`]) expect(hostName(bad), bad).toBeNull();
});
