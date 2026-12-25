import { FakeIdentityProvider } from "@factory/testing";
import { expect, test } from "bun:test";
import { endpointsAt, linearProvider, ProviderError } from "./providers";

const LOCAL = { FACTORY_LOCAL_IDENTITY_URL: "http://127.0.0.1:4566", FACTORY_LOCAL_DEV: "true" };

test("the verify harness's fake provider is reached only off production, with a local factory, at a loopback address", () => {
  const real = "https://slack.com/openid/connect/authorize?team=T1";
  expect(endpointsAt(LOCAL)(real).href).toBe("http://127.0.0.1:4566/slack.com/openid/connect/authorize?team=T1");
  expect(endpointsAt({ ...LOCAL, FACTORY_ENV: "production" })(real).href).toBe(real);
  expect(endpointsAt({ ...LOCAL, FACTORY_LOCAL_DEV: undefined })(real).href).toBe(real);
  expect(endpointsAt({ ...LOCAL, FACTORY_LOCAL_IDENTITY_URL: "https://idp.example" })(real).href).toBe(real);
  expect(endpointsAt({})(real).href).toBe(real);
});

test("a Linear token is revoked even when the viewer query fails", async () => {
  const fake = new FakeIdentityProvider().addClient("linear-client", "secret").signInAs("linear", { userId: "lin-1", workspaceId: "org-1", name: "Octo" });
  const code = fake.authorize("https://linear.app/oauth/authorize?response_type=code&client_id=linear-client&redirect_uri=http%3A%2F%2Ffactory.test%2Fcb&state=s").searchParams.get("code")!;
  const logged: string[] = [];
  const failingViewer = (url: URL, init: RequestInit) => (url.pathname === "/graphql" ? Promise.resolve(Response.json({ data: null })) : fake.fetch(url, init));
  const provider = linearProvider({ fetch: failingViewer, at: (url) => new URL(url) }, (msg) => logged.push(msg));
  await expect(provider.exchange({ code, clientId: "linear-client", clientSecret: "secret", redirectUri: "http://factory.test/cb" })).rejects.toBeInstanceOf(ProviderError);
  expect([fake.revoked.length, fake.live.size, logged]).toEqual([1, 0, []]);
});
