import { actorOf, BaseSnapshotBuildId, LOGIN_SPECS, LOGIN_TIMINGS, type LoginProviderId, SandboxGroupId, SandboxId, SnapshotId } from "@factory/core";
import { cancelLogin, createDatabase, type Database, getBaseSnapshotBuild, getLogin, listConnections, openLogin, readyBaseSnapshot, schema, sealingKeysFrom, unsealConnection } from "@factory/db";
import { migrate } from "@factory/db/migrate";
import { baseProvision, type CreateSandbox, type ExecStreamOptions, type SandboxInfo } from "@factory/sandbox";
import { describeDb, freshDatabase, type TestDatabase } from "@factory/testing";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import { seedReadyBaseSnapshot } from "../dev/seed-base-snapshot";
import { connectLogin, type LoginDeps } from "./login";

const keys = sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: randomBytes(32).toString("base64") });
const group = SandboxGroupId.parse("sbg-logintests000000000");
const GROK_PROMPT = "To sign in, open this URL in your browser:\n  https://accounts.x.ai/oauth2/device?user_code=KQ7M-W2PD\nConfirm this code in your browser:\n  KQ7M-W2PD\nWaiting for authorization...\n";
const AUTH_FILE = '{"https://auth.x.ai::b1a00492-073a-47ea-816f-4c329264a828":{"key":"grok-session-token-for-the-fake-sandbox"}}';

function fakeSandboxes(opts: { stderr?: string; files?: Record<string, string>; failRunning?: boolean; goneSnapshots?: string[] } = {}) {
  let exit: (code: number) => void = () => {};
  let drop: (error: Error) => void = () => {};
  const exitWith = new Promise<number>((resolve, reject) => {
    exit = resolve;
    drop = reject;
  });
  const files = { ...opts.files };
  let cliRunning = true;
  let sandboxDown = false;
  let renderFlaky = false;
  const created: CreateSandbox[] = [];
  const terminated: string[] = [];
  let aborted = false;
  const sandboxes: LoginDeps["sandboxes"] = {
    async create(spec) {
      created.push(spec);
      if (spec.source.kind === "snapshot" && opts.goneSnapshots?.includes(spec.source.snapshotId)) throw Object.assign(new Error("the sandbox host answered 400"), { statusCode: 400 });
      const info: SandboxInfo = { id: SandboxId.parse("sbx-login"), name: spec.name, groupId: group, status: "creating", networkPolicy: spec.networkPolicy, createdAt: new Date() };
      return info;
    },
    async waitUntilRunning(id) {
      if (opts.failRunning) throw new Error(`sandbox ${id} is errored`);
      return { id, name: null, groupId: group, status: "running", networkPolicy: { type: "deny-all" }, createdAt: new Date() };
    },
    async execStream(_id, _command, { onData, signal }: ExecStreamOptions) {
      onData("stderr", opts.stderr ?? GROK_PROMPT);
      return new Promise<number>((resolve, reject) => {
        signal?.addEventListener("abort", () => {
          aborted = true;
          reject(new Error("aborted"));
        });
        void exitWith.then(resolve, reject);
      });
    },
    async readFile(_id, path) {
      const text = files[path];
      if (text === undefined) throw new Error(`${path}: no such file`);
      return new TextEncoder().encode(text);
    },
    async terminate(id) {
      terminated.push(id);
    },
    async getSnapshot() {
      return null;
    },
    async exec() {
      if (sandboxDown || renderFlaky) throw Object.assign(new Error("the sandbox host answered 409"), { statusCode: 409 });
      return { exitCode: cliRunning ? 0 : 1, stdout: "", stderr: "" };
    },
    async get(id) {
      if (renderFlaky) throw Object.assign(new Error("the sandbox host answered 502"), { statusCode: 502 });
      return { id, name: null, groupId: group, status: sandboxDown ? "terminated" : "running", networkPolicy: { type: "deny-all" }, createdAt: new Date() };
    },
  };
  const sandboxDies = () => {
    sandboxDown = true;
  };
  const renderFlakes = (flaky: boolean) => {
    renderFlaky = flaky;
  };
  const cliExits = () => {
    cliRunning = false;
  };
  return { sandboxes, created, terminated, exit, drop, files, cliExits, sandboxDies, renderFlakes, aborted: () => aborted };
}

const until = async (check: () => Promise<boolean>) => {
  for (let i = 0; i < 200; i++) {
    if (await check()) return;
    await Bun.sleep(5);
  }
  throw new Error("timed out waiting");
};

describeDb("connectLogin", () => {
  let pg: TestDatabase;
  let database: Database;

  beforeAll(async () => {
    pg = await freshDatabase({ setup: migrate });
    database = createDatabase(pg.url, 2);
    await seedReadyBaseSnapshot(database, baseProvision().hash, group, "snp-login");
  });
  beforeEach(async () => {
    await database.db.delete(schema.connectionLogins);
    await database.db.delete(schema.connections);
  });
  afterAll(async () => {
    await database?.end();
    await pg?.drop();
  });

  const start = async (fake: ReturnType<typeof fakeSandboxes>, provider: LoginProviderId = "grok", clock = () => new Date()) => {
    const { login } = await openLogin(database.db, provider, randomUUID(), new Date());
    const deps: LoginDeps = { db: database.db, keys, sandboxes: fake.sandboxes, groupId: group, provisionHash: baseProvision().hash, clock, pollMs: 5, log: () => {} };
    return { id: login.id, run: connectLogin(deps, { login: login.id, provider, actor: actorOf("owner") }) };
  };

  const waiting = (id: string) => until(async () => (await getLogin(database.db, id))?.state === "waiting");

  test("the sandbox is terminated on approve, fail, cancel and a thrown error", async () => {
    const approve = fakeSandboxes({ files: { [LOGIN_SPECS.grok.loginFile]: AUTH_FILE } });
    const approving = await start(approve);
    await waiting(approving.id);
    expect(await getLogin(database.db, approving.id)).toMatchObject({ url: "https://accounts.x.ai/oauth2/device?user_code=KQ7M-W2PD", userCode: "KQ7M-W2PD", sandboxId: "sbx-login" });
    approve.exit(0);
    expect(await approving.run).toBe("approved");
    expect(approve.terminated, "approve").toEqual(["sbx-login"]);
    expect(approve.created[0]).toMatchObject({ name: `login_grok_${approving.id}`, networkPolicy: { type: "allow-list", hosts: ["auth.x.ai"] } });
    expect(await listConnections(database.db)).toMatchObject([{ provider: "grok", method: "subscription", hint: expect.stringMatching(/^signed in \d{4}-\d{2}-\d{2}$/) }]);
    expect((await unsealConnection(database.db, keys, "grok"))?.secret).toEqual({ method: "subscription", authFile: AUTH_FILE });

    const fail = fakeSandboxes({ stderr: `${GROK_PROMPT}Error: device authorization denied\n` });
    const failing = await start(fail);
    await waiting(failing.id);
    fail.exit(1);
    expect(await failing.run).toBe("failed");
    expect(fail.terminated, "fail").toEqual(["sbx-login"]);
    expect(await getLogin(database.db, failing.id)).toMatchObject({ state: "failed", error: "Error: device authorization denied" });

    const cancel = fakeSandboxes();
    const cancelling = await start(cancel);
    await waiting(cancelling.id);
    expect(await cancelLogin(database.db, cancelling.id)).toBe(true);
    expect(await cancelling.run).toBe("cancelled");
    expect(cancel.terminated, "cancel").toEqual(["sbx-login"]);
    expect(cancel.aborted(), "the held exec is stopped").toBe(true);
    expect(await getLogin(database.db, cancelling.id)).toMatchObject({ state: "cancelled" });

    const thrown = fakeSandboxes({ failRunning: true });
    const throwing = await start(thrown);
    await expect(throwing.run).rejects.toThrow("is errored");
    expect(thrown.terminated, "thrown").toEqual(["sbx-login"]);
    expect(await getLogin(database.db, throwing.id)).toMatchObject({ state: "failed" });
  });

  test("an exit 0 that left no login file fails and saves nothing", async () => {
    const fake = fakeSandboxes();
    const login = await start(fake, "grok");
    await waiting(login.id);
    fake.exit(0);
    expect(await login.run).toBe("failed");
    expect(await listConnections(database.db)).toEqual([]);
  });

  test("a second press while a login is open returns the open one", async () => {
    const first = await openLogin(database.db, "codex", randomUUID(), new Date());
    const second = await openLogin(database.db, "codex", randomUUID(), new Date());
    expect(first.created).toBe(true);
    expect(second).toEqual({ login: first.login, created: false });
    const stale = await openLogin(database.db, "codex", randomUUID(), new Date(Date.now() + 41 * 60_000));
    expect(stale.created, "a login older than its sandbox's 40 minutes is over").toBe(true);
    expect(await getLogin(database.db, first.login.id)).toMatchObject({ state: "failed" });
  });

  test("a ready base snapshot the sandbox host no longer has is retired, and the login starts from the next ready one", async () => {
    const fallthrough = SandboxGroupId.parse("sbg-logingone00000000000");
    const older = await seedReadyBaseSnapshot(database, baseProvision().hash, fallthrough, "snp-loginolder");
    const newest = await database.db
      .insert(schema.baseSnapshots)
      .values({ id: BaseSnapshotBuildId.parse(`base_${randomUUID()}`), provisionHash: baseProvision().hash, sandboxGroupId: fallthrough, status: "ready", snapshotId: SnapshotId.parse("snp-logingone"), finishedAt: sql`now() + interval '1 second'` })
      .returning();
    const fake = fakeSandboxes({ files: { [LOGIN_SPECS.grok.loginFile]: AUTH_FILE }, goneSnapshots: ["snp-logingone"] });
    const { login } = await openLogin(database.db, "grok", randomUUID(), new Date());
    const deps: LoginDeps = { db: database.db, keys, sandboxes: fake.sandboxes, groupId: fallthrough, provisionHash: baseProvision().hash, clock: () => new Date(), pollMs: 5, log: () => {} };
    const run = connectLogin(deps, { login: login.id, provider: "grok", actor: actorOf("owner") });
    await waiting(login.id);
    fake.exit(0);
    expect(await run).toBe("approved");
    expect(fake.created.map((spec) => spec.source)).toMatchObject([
      { kind: "snapshot", snapshotId: "snp-logingone" },
      { kind: "snapshot", snapshotId: "snp-loginolder" },
    ]);
    expect(await getBaseSnapshotBuild(database.db, newest[0]!.id), "the gone snapshot is retired").toMatchObject({ status: "gone" });
    expect(await readyBaseSnapshot(database.db, baseProvision().hash, fallthrough)).toMatchObject({ id: older.id });
  });

  test("after the exec stream drops, a login file written later is approved, a CLI that exits without one fails, and the link deadline expires it", async () => {
    const late = fakeSandboxes();
    const approving = await start(late);
    await waiting(approving.id);
    late.drop(new Error("read ECONNRESET"));
    await Bun.sleep(50);
    expect(await getLogin(database.db, approving.id), "the CLI may still be polling").toMatchObject({ state: "waiting" });
    expect(late.terminated).toEqual([]);
    late.files[LOGIN_SPECS.grok.loginFile] = AUTH_FILE;
    expect(await approving.run).toBe("approved");
    expect((await unsealConnection(database.db, keys, "grok"))?.secret).toEqual({ method: "subscription", authFile: AUTH_FILE });
    expect(late.terminated).toEqual(["sbx-login"]);

    const gone = fakeSandboxes();
    const failing = await start(gone);
    await waiting(failing.id);
    gone.drop(new Error("read ECONNRESET"));
    await Bun.sleep(50);
    gone.cliExits();
    expect(await failing.run).toBe("failed");
    expect(await getLogin(database.db, failing.id)).toMatchObject({ state: "failed", error: expect.stringContaining("ECONNRESET") });

    let now = Date.now();
    const silent = fakeSandboxes();
    const expiring = await start(silent, "grok", () => new Date(now));
    await waiting(expiring.id);
    silent.drop(new Error("read ECONNRESET"));
    await Bun.sleep(50);
    expect(await getLogin(database.db, expiring.id)).toMatchObject({ state: "waiting" });
    now += LOGIN_SPECS.grok.linkLifetimeMs + LOGIN_TIMINGS.exitGraceMs;
    expect(await expiring.run).toBe("expired");
    expect(await getLogin(database.db, expiring.id)).toMatchObject({ state: "expired" });
  });

  test("after the exec stream drops, a sandbox the host reports terminated ends the login failed instead of waiting out the link", async () => {
    const fake = fakeSandboxes();
    const login = await start(fake);
    await waiting(login.id);
    fake.drop(new Error("read ECONNRESET"));
    await Bun.sleep(50);
    fake.sandboxDies();
    expect(await login.run).toBe("failed");
    expect(await getLogin(database.db, login.id)).toMatchObject({ state: "failed" });
  });

  test("after the exec stream drops, a host error that says nothing about the sandbox keeps the login waiting", async () => {
    const fake = fakeSandboxes();
    const login = await start(fake);
    await waiting(login.id);
    fake.renderFlakes(true);
    fake.drop(new Error("read ECONNRESET"));
    await Bun.sleep(100);
    expect(await getLogin(database.db, login.id)).toMatchObject({ state: "waiting" });
    fake.renderFlakes(false);
    fake.files[LOGIN_SPECS.grok.loginFile] = AUTH_FILE;
    expect(await login.run).toBe("approved");
  });

  test("a login that is no longer open starts no sandbox", async () => {
    const fake = fakeSandboxes();
    const { login } = await openLogin(database.db, "cursor", randomUUID(), new Date());
    await cancelLogin(database.db, login.id);
    const deps: LoginDeps = { db: database.db, keys, sandboxes: fake.sandboxes, groupId: group, provisionHash: baseProvision().hash, clock: () => new Date(), pollMs: 5, log: () => {} };
    expect(await connectLogin(deps, { login: login.id, provider: "cursor", actor: actorOf("owner") })).toBe("not_open");
    expect(fake.created).toEqual([]);
  });
});
