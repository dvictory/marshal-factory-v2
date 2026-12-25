import { createDatabase, type Database, saveGitHubApp, schema, sealingKeysFrom, webhookRunResult, webhookSecret } from "@factory/db";
import { migrate } from "@factory/db/migrate";
import { describeDb, FakeGitHub, freshDatabase, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import { configureWebhook } from "./configure-webhook";

const keys = sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: randomBytes(32).toString("base64") });

describeDb("configureWebhook", () => {
  let database: TestDatabase;
  let pg: Database;

  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 4);
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  test("seals a new secret, points the App's hook at the factory with it, and reports the URL GitHub stored", async () => {
    const github = new FakeGitHub();
    const deps = { db: pg.db, keys, webhookOrigin: "https://factory.example/ignored/path", fetch: github.fetch };
    await expect(configureWebhook(deps)).rejects.toThrow(/no GitHub App/);
    expect(github.writes(), "nothing reaches GitHub without an App").toEqual([]);

    await saveGitHubApp(pg.db, keys, { appId: Number(github.appId), slug: github.slug, htmlUrl: "https://github.com/apps/x", ownerLogin: "ski043", clientId: "Iv1.x" }, { clientSecret: "c", webhookSecret: null, privateKey: github.privateKey });
    github.hookConfig = { url: "https://factory.example/api/github/webhook", content_type: "form", secret: null, insecure_ssl: "0" };
    const first = await configureWebhook(deps);
    expect(first).toEqual({ kind: "configured", hook: { url: "https://factory.example/api/github/webhook", content_type: "json" } });
    const stored = await webhookSecret(pg.db, keys);
    expect(stored).toMatch(/^[0-9a-f]{64}$/);
    expect(github.hookConfig).toEqual({ url: "https://factory.example/api/github/webhook", content_type: "json", secret: stored, insecure_ssl: "0" });

    await configureWebhook(deps);
    expect(await webhookSecret(pg.db, keys), "each press rotates the secret").not.toBe(stored);
    expect(github.hookConfig?.secret).toBe(await webhookSecret(pg.db, keys));
  });

  test("two overlapping rotations leave GitHub and the factory on the same secret", async () => {
    const github = new FakeGitHub();
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const firstPatch = new Promise<void>((resolve) => (entered = resolve));
    let patches = 0;
    const slowFirst = async (url: string, init: RequestInit) => {
      if (init.method === "PATCH" && patches++ === 0) {
        entered();
        await gate;
      }
      return github.fetch(url, init);
    };
    await pg.db.delete(schema.githubApp);
    await saveGitHubApp(pg.db, keys, { appId: Number(github.appId), slug: github.slug, htmlUrl: "https://github.com/apps/x", ownerLogin: "ski043", clientId: "Iv1.x" }, { clientSecret: "c", webhookSecret: null, privateKey: github.privateKey });
    github.hookConfig = { url: "https://factory.example/api/github/webhook", content_type: "json", secret: null, insecure_ssl: "0" };
    const deps = { db: pg.db, keys, webhookOrigin: "https://factory.example", fetch: slowFirst };

    const first = configureWebhook(deps);
    await firstPatch;
    const second = configureWebhook(deps);
    await Bun.sleep(100);
    release();
    await Promise.all([first, second]);
    expect(github.hookConfig?.secret).toBe((await webhookSecret(pg.db, keys))!);
  });

  test("an App with no webhook yet is a typed refusal naming the operator's step, and a refused or failed PATCH keeps the stored secret", async () => {
    const github = new FakeGitHub();
    await pg.db.delete(schema.githubApp);
    await saveGitHubApp(pg.db, keys, { appId: Number(github.appId), slug: github.slug, htmlUrl: "https://github.com/apps/x", ownerLogin: "ski043", clientId: "Iv1.x" }, { clientSecret: "c", webhookSecret: null, privateKey: github.privateKey });
    const deps = { db: pg.db, keys, webhookOrigin: "https://factory.example", fetch: github.fetch };

    expect(await configureWebhook(deps)).toEqual({
      kind: "no_hook",
      step: `The App has no webhook yet. In the App's settings (https://github.com/settings/apps/${github.slug}) set the Webhook URL to https://factory.example/api/github/webhook, tick Active, save, then press Reset webhook on the GitHub App setup page.`,
    });
    expect(await webhookSecret(pg.db, keys), "a 404 leaves no secret, so the receiver still answers 503").toBeNull();

    github.hookConfig = { url: "https://factory.example/api/github/webhook", content_type: "json", secret: null, insecure_ssl: "0" };
    await configureWebhook(deps);
    const working = await webhookSecret(pg.db, keys);
    github.hookFailures.push(502);
    await expect(configureWebhook(deps)).rejects.toThrow(/502/);
    expect(await webhookSecret(pg.db, keys), "a 502 keeps the secret GitHub still signs with").toBe(working);
    github.hookConfig = null;
    expect(await configureWebhook(deps)).toMatchObject({ kind: "no_hook" });
    expect(await webhookSecret(pg.db, keys)).toBe(working);
  });

  test("each press records how its own run ended, under its request id: configured, no hook, or failed with the reason", async () => {
    const github = new FakeGitHub();
    await pg.db.delete(schema.githubApp);
    await saveGitHubApp(pg.db, keys, { appId: Number(github.appId), slug: github.slug, htmlUrl: "https://github.com/apps/x", ownerLogin: "ski043", clientId: "Iv1.x" }, { clientSecret: "c", webhookSecret: null, privateKey: github.privateKey });
    const deps = { db: pg.db, keys, webhookOrigin: "https://factory.example", fetch: github.fetch };
    const [missing, configured, failed, unseen] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];

    await configureWebhook(deps, { requestId: missing });
    expect(await webhookRunResult(pg.db, missing)).toEqual({ outcome: "no_hook", detail: expect.stringContaining("The App has no webhook yet") as string });

    github.hookConfig = { url: "https://factory.example/api/github/webhook", content_type: "json", secret: null, insecure_ssl: "0" };
    await configureWebhook(deps, { requestId: configured });
    expect(await webhookRunResult(pg.db, configured)).toEqual({ outcome: "configured" });

    github.hookFailures.push(502);
    await expect(configureWebhook(deps, { requestId: failed })).rejects.toThrow(/502/);
    expect(await webhookRunResult(pg.db, failed)).toEqual({ outcome: "failed", detail: expect.stringContaining("502") as string });
    expect(await webhookRunResult(pg.db, configured), "a later press leaves an earlier one's result alone").toEqual({ outcome: "configured" });
    expect(await webhookRunResult(pg.db, unseen), "a press with no result yet reads as none").toBeNull();
  });
});
