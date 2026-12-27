import { expect, test } from "bun:test";
import { ingressOf, llmHostUrlOf, llmUrlOf, publicUrlOf, webhookOriginOf } from "./deployment";

test("a factory polls unless it is told it can be called", () => {
  expect(ingressOf({})).toBe("poll");
  expect(ingressOf({ FACTORY_INGRESS: "" })).toBe("poll");
  expect(ingressOf({ FACTORY_INGRESS: "webhook" })).toBe("webhook");
  expect(() => ingressOf({ FACTORY_INGRESS: "webhooks" })).toThrow('FACTORY_INGRESS must be poll or webhook, not "webhooks"');
});

test("the public URL is required, and the model proxy sits under it unless the gateway names another", () => {
  expect(() => publicUrlOf({})).toThrow("set FACTORY_PUBLIC_URL");
  expect(llmUrlOf({ FACTORY_PUBLIC_URL: "http://factory.lan:3000" })).toBe("http://factory.lan:3000/api/llm");
  expect(llmUrlOf({ FACTORY_PUBLIC_URL: "http://factory.lan:3000", FACTORY_LLM_URL: "http://llm.factory.internal/api/llm" })).toBe("http://llm.factory.internal/api/llm");
});

test("a service on the host reaches the model proxy where the gateway forwards it, since the name sandboxes use exists only for them", () => {
  const env = { FACTORY_PUBLIC_URL: "http://factory.lan:3000", FACTORY_LLM_URL: "http://llm.factory.internal/api/llm" };
  expect(llmHostUrlOf(env)).toBe("http://127.0.0.1:3000/api/llm");
  expect(llmHostUrlOf({ ...env, FACTORY_LLM_UPSTREAM: "http://127.0.0.1:4000" })).toBe("http://127.0.0.1:4000/api/llm");
  expect(llmHostUrlOf({ FACTORY_PUBLIC_URL: "http://factory.lan:3000" })).toBe("http://factory.lan:3000/api/llm");
});

test("webhooks go to their own address when it is set, and to the dashboard's otherwise", () => {
  const env = { FACTORY_PUBLIC_URL: "https://factory.lan:10443" };
  expect(webhookOriginOf(env)).toBe("https://factory.lan:10443");
  expect(webhookOriginOf({ ...env, FACTORY_WEBHOOK_URL: "" })).toBe("https://factory.lan:10443");
  expect(webhookOriginOf(env, "https://sign-in.lan/path")).toBe("https://sign-in.lan");
  expect(webhookOriginOf({ ...env, FACTORY_WEBHOOK_URL: "https://hooks.example/" }, "https://sign-in.lan")).toBe("https://hooks.example");
});
