import { createDatabase, type Database, listConnections, schema, sealingKeysFrom } from "@factory/db";
import { migrate } from "@factory/db/migrate";
import { describeDb, freshDatabase, type TestDatabase } from "@factory/testing";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, mock, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { redirect } from "next/navigation";
import * as services from "../../../../services";

const keys = sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: randomBytes(32).toString("base64") });
let signedIn: { id: string } | null = null;
let database: Database | undefined;
const started: { task: string; args: unknown[]; key: string }[] = [];
let startFails = false;

mock.module("../../../../principal", () => ({
  requireCan: async () => signedIn ?? redirect("/sign-in"),
}));
mock.module("../../../../services", () => ({
  ...services,
  db: () => {
    if (!database) throw new Error("the action reached the database");
    return database;
  },
  sealingKey: () => keys,
  tasks: async () => ({
    start: async (task: string, args: unknown[], key: string) => {
      if (startFails) throw new Error("the queue is down");
      started.push({ task, args, key });
      return { runId: `trn-${started.length}` };
    },
  }),
}));

const { cancelSignIn, saveApiKey, saveSetupToken, startLogin } = await import("./actions");

const keyForm = (apiKey: string, provider = "codex") => {
  const form = new FormData();
  form.set("provider", provider);
  form.set("apiKey", apiKey);
  return form;
};

const redirectOf = async (pending: Promise<unknown>): Promise<string> => {
  const error = (await pending.then(
    () => null,
    (thrown: unknown) => thrown,
  )) as { digest?: string } | null;
  expect(error?.digest).toStartWith("NEXT_REDIRECT");
  return error!.digest!.split(";")[2]!;
};

describeDb("the Connect screen's saveApiKey action", () => {
  let pg: TestDatabase;

  beforeAll(async () => {
    pg = await freshDatabase({ setup: migrate });
    database = createDatabase(pg.url, 1);
  });
  beforeEach(async () => {
    await database!.db.delete(schema.connections);
    await database!.db.delete(schema.connectionLogins);
    started.length = 0;
    startFails = false;
  });
  afterAll(async () => {
    await database?.end();
    await pg?.drop();
  });

  test("saveApiKey refuses a non-owner, an empty key and a 4 KB key", async () => {
    signedIn = null;
    expect(await redirectOf(saveApiKey({ error: null }, keyForm("sk-test-p4-nonowner00000")))).toBe("/sign-in");
    expect(await redirectOf(saveApiKey({ error: null }, keyForm(""))), "the owner check comes before the key is read").toBe("/sign-in");

    signedIn = { id: "owner-1" };
    expect(await saveApiKey({ error: null }, keyForm("   "))).toEqual({ error: "Paste a key first." });
    expect(await saveApiKey({ error: null }, keyForm("k".repeat(4096)))).toEqual({ error: "A key is at most 512 characters." });
    expect(await saveApiKey({ error: null }, keyForm("sk-test-p4-claude000000", "claude"))).toEqual({ error: "A Claude Code key starts with sk-ant-api" });
    expect(await saveApiKey({ error: null }, keyForm("sk-test-p4-other0000000", "gemini"))).toEqual({ error: "Unknown provider." });

    expect(await listConnections(database!.db)).toEqual([]);
  });

  test("an owner's key is saved under its hint and only the hint comes back", async () => {
    signedIn = { id: "owner-1" };
    const location = await redirectOf(saveApiKey({ error: null }, keyForm("  sk-test-p4-savedkey00004f2a\n")));

    expect(location).toBe("/settings/harnesses?result=saved&provider=codex");
    expect(await listConnections(database!.db)).toEqual([{ provider: "codex", method: "api_key", hint: "key ending 4f2a", updatedAt: expect.any(Date) }]);
    const [row] = await database!.db.select().from(schema.connections);
    expect<string | undefined>(row?.updatedBy).toBe("user:owner-1");
  });

  const TOKEN = `sk-ant-oat01-${"Ok_4-".repeat(16)}8b2e`;
  const tokenForm = (token: string, provider = "claude") => {
    const form = new FormData();
    form.set("provider", provider);
    form.set("token", token);
    return form;
  };

  test("saveSetupToken refuses a non-owner before reading the token, a provider without setup tokens, and a malformed token", async () => {
    signedIn = null;
    expect(await redirectOf(saveSetupToken({ error: null }, tokenForm(TOKEN)))).toBe("/sign-in");

    signedIn = { id: "owner-1" };
    expect(await saveSetupToken({ error: null }, tokenForm(TOKEN, "codex"))).toEqual({ error: "Unknown provider." });
    expect(await saveSetupToken({ error: null }, tokenForm("sk-ant-api03-abcdefghijklmnopqrstuvwxyz"))).toEqual({
      error: "That is an Anthropic API key. Save it as an API key, or run claude setup-token for a subscription token.",
    });
    expect(await listConnections(database!.db)).toEqual([]);
  });

  test("an owner's setup token is saved as Claude's subscription and only its hint comes back", async () => {
    signedIn = { id: "owner-1" };
    expect(await redirectOf(saveSetupToken({ error: null }, tokenForm(`  ${TOKEN}\n`)))).toBe("/settings/harnesses?result=token_saved&provider=claude");
    expect(await listConnections(database!.db)).toEqual([{ provider: "claude", method: "subscription", hint: "token ending 8b2e", updatedAt: expect.any(Date) }]);
  });

  test("startLogin starts no device sign-in for Claude", async () => {
    signedIn = { id: "owner-1" };
    expect(await redirectOf(startLogin(providerForm("claude")))).toBe("/settings/harnesses");
    expect(started).toEqual([]);
    expect(await database!.db.select().from(schema.connectionLogins)).toEqual([]);
  });

  const providerForm = (provider: string) => {
    const form = new FormData();
    form.set("provider", provider);
    return form;
  };

  test("startLogin refuses a non-owner, and a second press while a login is open neither starts nor ends it", async () => {
    signedIn = null;
    expect(await redirectOf(startLogin(providerForm("grok")))).toBe("/sign-in");
    expect(started).toEqual([]);

    signedIn = { id: "owner-1" };
    expect(await redirectOf(startLogin(providerForm("grok")))).toBe("/settings/harnesses");
    startFails = true;
    expect(await redirectOf(startLogin(providerForm("grok")))).toBe("/settings/harnesses");
    const logins = await database!.db.select().from(schema.connectionLogins);
    expect(logins).toHaveLength(1);
    const id = logins[0]!.id;
    expect(logins[0]?.state, "a failed start on the reused row leaves the live sign-in open").toBe("starting");
    expect(started).toEqual([{ task: "connectLogin", args: [{ login: id, provider: "grok", actor: "user:owner-1" }], key: `connectLogin:${id}` }]);

    startFails = false;
    const cancel = new FormData();
    cancel.set("login", id);
    expect(await redirectOf(cancelSignIn(cancel))).toBe("/settings/harnesses");
    expect((await database!.db.select().from(schema.connectionLogins))[0]?.state).toBe("cancelled");

    startFails = true;
    expect(await redirectOf(startLogin(providerForm("grok")))).toBe("/settings/harnesses");
    const [fresh] = await database!.db.select().from(schema.connectionLogins).where(eq(schema.connectionLogins.state, "failed"));
    expect(fresh, "the press that opened the row ends it when the task will not start").toMatchObject({ provider: "grok", error: "The factory could not start the sign-in sandbox. Try again." });
  });
});
