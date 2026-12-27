import { expect, test } from "bun:test";
import { serverKeySet } from "./server-key";

const asking = async (answer: () => Promise<Response>) => {
  const asked: string[] = [];
  const logged: unknown[] = [];
  const fake = (async (url: string, init: RequestInit) => {
    asked.push(`${init.method} ${url}`);
    return answer();
  }) as unknown as typeof fetch;
  const set = await serverKeySet({ proxyUrl: "http://127.0.0.1:3000/api/llm", fetch: fake, log: (_msg, fields) => void logged.push(fields) });
  return { set, asked, logged: logged.length };
};

test("the model proxy's answer says whether there is a server key", async () => {
  expect(await asking(async () => new Response(null, { status: 200 }))).toEqual({ set: true, asked: ["HEAD http://127.0.0.1:3000/api/llm/api/hello"], logged: 0 });
  expect(await asking(async () => new Response(null, { status: 403 }))).toMatchObject({ set: false, logged: 0 });
});

test("a dashboard that is down or restarting does not fail a job that may well have a key", async () => {
  expect(await asking(async () => Promise.reject(new Error("connection refused")))).toMatchObject({ set: true, logged: 1 });
  expect(await asking(async () => new Response(null, { status: 502 }))).toMatchObject({ set: true, logged: 1 });
});
