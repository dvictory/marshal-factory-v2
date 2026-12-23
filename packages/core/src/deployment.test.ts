import { expect, test } from "bun:test";
import { ingressOf, llmUrlOf, publicUrlOf } from "./deployment";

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
