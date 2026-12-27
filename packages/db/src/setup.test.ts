import { actorOf, BaseSnapshotBuildId, ProvisionHash, RepoFullName, SandboxGroupId, SnapshotId } from "@factory/core";
import { describeDb, freshDatabase, NO_LIMIT, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { saveConnection } from "./connections";
import { saveGitHubApp, setWebhookSecret } from "./github-app";
import { claimJob } from "./jobs";
import { migrate } from "./migrate";
import { createDatabase, type Database } from "./pool";
import { seedRepo } from "./repos";
import { baseSnapshots, events, passkeys, repos, users } from "./schema";
import { sealingKeysFrom } from "./sealed";
import { confirmKeyBackup } from "./key-backup";
import { loadSetupFacts } from "./setup";

const keys = sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: randomBytes(32).toString("base64") });
const SECRET = "setup-test";
const REPO = RepoFullName.parse("acme/web");
const OWNER = "owner-without-passkey";

describeDb("the setup facts on Postgres", () => {
  let database: TestDatabase;
  let pg: Database;

  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 2);
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  test("the passkey fact is true only for the user who holds a passkey", async () => {
    await pg.db.insert(users).values([
      { id: "holder", name: "Octo Cat", email: "octocat@example.test", githubLogin: "octocat" },
      { id: "bare", name: "Mona", email: "mona@example.test", githubLogin: "monalisa" },
    ]);
    const passkeyFor = (id: string, userId: string) => ({ id, publicKey: "key", userId, credentialID: `cred-${id}`, counter: 0, deviceType: "singleDevice", backedUp: false });
    expect((await loadSetupFacts(pg.db, keys, false, "holder")).passkey).toBe(false);
    await pg.db.insert(passkeys).values(passkeyFor("pk-1", "holder"));
    expect((await loadSetupFacts(pg.db, keys, false, "holder")).passkey).toBe(true);
    expect((await loadSetupFacts(pg.db, keys, false, "bare")).passkey).toBe(false);
  });

  test("each fact turns true from the row the step's own page writes", async () => {
    expect(await loadSetupFacts(pg.db, keys, false, OWNER)).toEqual({
      passkey: false,
      keyBackedUp: false,
      gitHubApp: false,
      webhookReady: false,
      providerConnected: false,
      serverKey: false,
      baseSnapshot: "not_started",
      enabledRepo: false,
      anyJob: false,
      linear: "none",
      slack: "none",
    });

    await saveGitHubApp(pg.db, keys, { appId: 1, slug: "marshal-factory", htmlUrl: "https://github.com/apps/marshal-factory", ownerLogin: "octocat", clientId: "Iv1.1" }, { clientSecret: "c", webhookSecret: null, privateKey: "k" });
    expect(await loadSetupFacts(pg.db, keys, true, OWNER)).toMatchObject({ gitHubApp: true, webhookReady: false, serverKey: true });

    await setWebhookSecret(pg.db, keys, SECRET);
    expect((await loadSetupFacts(pg.db, keys, false, OWNER)).webhookReady).toBe(true);

    await saveConnection(pg.db, keys, "codex", { method: "api_key", apiKey: "sk-test-4f2a" }, actorOf("owner-1"));
    await pg.db.insert(baseSnapshots).values({
      id: BaseSnapshotBuildId.parse(`base_${randomUUID()}`),
      provisionHash: ProvisionHash.parse(randomBytes(32).toString("hex")),
      sandboxGroupId: SandboxGroupId.parse("sbg-dc2crkm7bikc73899050"),
      status: "ready",
      snapshotId: SnapshotId.parse("snp-dc2crkm7bikc73899050"),
      finishedAt: sql`now()`,
    });
    await seedRepo(pg.db, REPO);
    await pg.db.update(repos).set({ enabled: false });
    expect(await loadSetupFacts(pg.db, keys, false, OWNER)).toMatchObject({ providerConnected: true, baseSnapshot: "ready", enabledRepo: false, anyJob: false });

    await pg.db.update(repos).set({ enabled: true });
    await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "first job", repo: REPO, claimedBy: "test" }, NO_LIMIT);
    expect(await loadSetupFacts(pg.db, keys, false, OWNER)).toMatchObject({ enabledRepo: true, anyJob: true });
  });

  test("the key backup fact turns true once the owner confirms, and a second confirmation writes nothing", async () => {
    await pg.db.insert(users).values([
      { id: "keeper", name: "Key Keeper", email: "keeper@example.test", githubLogin: "keeper" },
      { id: "rebound", name: "Next Owner", email: "rebound@example.test", githubLogin: "rebound" },
    ]);
    const confirmations = () => pg.db.select({ stream: events.stream, payload: events.payload }).from(events).where(eq(events.type, "key_backup.confirmed"));
    expect((await loadSetupFacts(pg.db, keys, false, "keeper")).keyBackedUp).toBe(false);
    const requestId = randomUUID();
    expect(await confirmKeyBackup(pg.db, "keeper", requestId)).toBe("confirmed");
    expect((await loadSetupFacts(pg.db, keys, false, "keeper")).keyBackedUp).toBe(true);
    expect(await confirmKeyBackup(pg.db, "keeper", requestId)).toBe("already");
    expect(await confirmKeyBackup(pg.db, "keeper", randomUUID()), "any later press, whatever its request").toBe("already");
    expect(await confirmKeyBackup(pg.db, "rebound", randomUUID()), "a rebound owner finds the first confirmation").toBe("already");
    expect(await confirmations()).toEqual([{ stream: "account:keeper", payload: { by: "user:keeper", request_id: requestId } }]);
  });
});
