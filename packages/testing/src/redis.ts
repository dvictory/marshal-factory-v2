import { createConnection } from "node:net";
import { publishedPort, runTestContainer } from "./containers";

const IMAGE = "redis:7.4-alpine";
const READY_TIMEOUT_MS = 30_000;

let server: Promise<string> | undefined;

/** A throwaway Redis per test process, standing in for a shared one. */
export function redisServer(): Promise<string> {
  server ??= startContainer();
  return server;
}

async function startContainer(): Promise<string> {
  const id = runTestContainer(["-p", "127.0.0.1::6379", IMAGE], `Redis tests need a running Docker with the ${IMAGE} image.`);
  const port = publishedPort(id, "6379/tcp");
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (!(await answersPing(port))) {
    if (Date.now() > deadline) throw new Error(`${IMAGE} did not answer PING within ${READY_TIMEOUT_MS / 1000} s`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return `redis://127.0.0.1:${port}`;
}

function answersPing(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: "127.0.0.1", port }, () => socket.write("PING\r\n"));
    socket.once("data", (data) => {
      socket.destroy();
      resolve(data.toString().startsWith("+PONG"));
    });
    socket.once("error", () => resolve(false));
  });
}
