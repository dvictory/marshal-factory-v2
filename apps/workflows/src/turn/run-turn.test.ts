import { actorOf, BaseSnapshotBuildId, DEFAULT_REPO_POLICY, type Recipe, RepoFullName, type RunStatus, SandboxGroupId, SandboxId, SnapshotId, type TaskAttempt, type TaskStarter, type TurnId } from "@factory/core";
import { admitLlmCall, attemptStream, type Claimed, claimJob, createDatabase, deleteConnection, type JobDraft, saveConnection, saveRepoSecret, seedRepo, unsealConnection, type Database, insertEvents, llmTurnToken, loadPrHandoff, loadTurnProgress, otherLiveJobs, readStream, readyBaseSnapshot, recipeHashOf, recordIntent, recordPrResult, recordRecipeRead, requestTurn, revivePr, schema, sealingKeysFrom, setRepoPolicy, settleLlmCall, turnHead, turnIdOf, unsealRepoSecrets } from "@factory/db";
import { migrate } from "@factory/db/migrate";
import { type DriverBundle, loadDriverBundle, spentAuth, StoredTurnInput, TurnInput, turnPaths } from "@factory/driver/host";
import { turnRequested } from "@factory/events";
import { baseProvision, type SandboxApi, SandboxClient } from "@factory/sandbox";
import { describeDb, FAKE_ACP_AGENT, freshDatabase, GitHttpRepo, LocalSandboxApi, NO_LIMIT, started, type Started, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { asc, eq, sql } from "drizzle-orm";
import { auditTurn } from "../ops/audit";
import { smokeFollowUp } from "../ops/follow-up";
import { CRASH_POINTS, type CrashHook, type CrashPoint, noCrash } from "./crash";
import type { TurnDeps, TurnTimings } from "./deps";
import { jobPolicy, turnCredential } from "./connection";
import { runTurn, type TurnResult } from "./run-turn";
import { connectionStore } from "../services";
import { seedReadyBaseSnapshot } from "../dev/seed-base-snapshot";

const OWNER = { actor: actorOf("owner"), role: "owner" } as const;

const REPO_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const FIXTURE = `${REPO_ROOT}packages/testing/fixtures/acp/claude-0.110.1-turn.acp.jsonl`;
const GROUP = SandboxGroupId.parse("sbg-local000000000000000");
const TIMEOUT = 60_000;
const LLM_KEY = sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: "k".repeat(32) });

const run = (runId: string, last = false): TaskAttempt => ({ runId, last });

const FAST_TIMINGS: TurnTimings = { segmentMs: 30_000, reattachDelayMs: () => 10, batchLines: 4, batchMs: 20, setupMs: 60_000 };

/** Reached only by an attempt that pinned a recipe. */
const SETUP_POINTS: readonly CrashPoint[] = ["after-setup-launch", "after-setup"];
const SETUP_KILLS = [...SETUP_POINTS.flatMap((point) => [1, 2].map((k) => [point, k] as const)), ...(["after-reserve", "after-create", "after-prepare", "after-input"] as const).map((point) => [point, 1] as const)];

class Crash extends Error {
  override readonly name = "Crash";
}

function throwOnNthHit(point: CrashPoint, k: number) {
  let hits = 0;
  const hook: CrashHook = (at) => {
    if (at === point && ++hits === k) throw new Crash(`${point} #${k}`);
  };
  return { hook, fired: () => hits >= k };
}

function fakeTasks(): TaskStarter & { starts: { task: string; key: string }[] } {
  const runs = new Map<string, string>();
  const starts: { task: string; key: string }[] = [];
  return {
    starts,
    async start(task, _args, key) {
      starts.push({ task, key });
      if (!runs.has(key)) runs.set(key, `trn-${runs.size + 1}`);
      return { runId: runs.get(key)! };
    },
    status: async (): Promise<RunStatus> => "running",
    cancel: async () => "canceled" as const,
  };
}

describeDb("runTurn against Postgres, a local sandbox and the real driver", () => {
  let database: TestDatabase;
  let pg: Database;
  let api: LocalSandboxApi;
  let bundle: DriverBundle;
  let n = 0;
  let cleanRun: Promise<{ s: Scenario; created: number; result: TurnResult }> | undefined;

  beforeAll(async () => {
    const dist = `${process.env.TMPDIR ?? "/tmp"}/run-turn-dist-${process.pid}`;
    const build = Bun.spawnSync(["bun", `${REPO_ROOT}packages/driver/scripts/build.ts`, dist], { stderr: "pipe" });
    if (build.exitCode !== 0) throw new Error(build.stderr.toString());
    bundle = loadDriverBundle(dist);
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 8);
    await seedRepo(pg.db, RepoFullName.parse("acme/web"));
    api = new LocalSandboxApi();
    mkdirSync(`${api.root}/workspace`, { recursive: true });
    await seedReadyBaseSnapshot(pg, baseProvision().hash, GROUP, "snp-local");
  });
  afterAll(async () => {
    api?.dispose();
    await pg?.end();
    await database?.drop();
  });

  interface Scenario {
    claimed: Started<Claimed>;
    deps: TurnDeps & { tasks: ReturnType<typeof fakeTasks> };
    marker: string;
  }

  function scenario(over: Partial<TurnDeps> = {}, { agentDelayMs = 0, sandboxApi, claim = {} }: { agentDelayMs?: number; sandboxApi?: SandboxApi; claim?: Partial<JobDraft> } = {}): Promise<Scenario> {
    const marker = `${api.root}/spawned-${n++}`;
    const deps = {
      db: pg.db,
      sandboxes: new SandboxClient(sandboxApi ?? (api as unknown as SandboxApi), { pollMs: 10 }),
      groupId: GROUP,
      provisionHash: baseProvision().hash,
      tasks: fakeTasks(),
      maxRunning: NO_LIMIT,
      networkPolicy: { type: "allow-all" },
      sandboxEnv: {
        FACTORY_AGENT_COMMAND: JSON.stringify(["bash", "-c", `echo $$ >> '${marker}'; FAKE_ACP_DELAY_MS=${agentDelayMs} exec bun '${FAKE_ACP_AGENT}' '${FIXTURE}'`]),
        FACTORY_AGENT_USER: "",
        FACTORY_WORKSPACE_ROOT: `${api.root}/workspace`,
        FACTORY_CREDS_ROOT: `${api.root}/factory/creds`,
      },
      llm: { baseUrl: "https://factory.test/api/llm", tokenFor: (turn) => llmTurnToken(LLM_KEY, turn), openCallWaitMs: 0, serverKey: async () => true },
      connections: connectionStore(pg.db, LLM_KEY),
      repoSecrets: (repo) => unsealRepoSecrets(pg.db, LLM_KEY, repo),
      driver: { bundle, root: `${api.root}/factory`, credsRoot: `${api.root}/factory/creds` },
      workspace: { rootInSandbox: `${api.root}/workspace`, user: null },
      source: { mode: "scratch" },
      crash: noCrash,
      clock: () => new Date(),
      timings: FAST_TIMINGS,
      log: () => {},
      ...over,
    } satisfies TurnDeps;
    return claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Create hello.txt", repo: RepoFullName.parse("acme/web"), claimedBy: "test", ...claim }, NO_LIMIT).then(started).then((claimed) => ({
      claimed,
      deps: deps as Scenario["deps"],
      marker,
    }));
  }

  async function untilReturns(deps: TurnDeps, turn: TurnId): Promise<{ result: TurnResult; runs: number }> {
    for (let n = 1; n <= 20; n++) {
      try {
        return { result: await runTurn(deps, turn, run(`trn-run-${n}`)), runs: n };
      } catch (error) {
        if (!(error instanceof Crash)) throw error;
      }
    }
    throw new Error(`turn ${turn} did not finish in 20 runs`);
  }

  async function eventsWithoutMessageParts(c: Started<Claimed>): Promise<string[]> {
    const rows = await pg.db
      .select({ stream: schema.events.stream, version: schema.events.streamVersion, type: schema.events.type })
      .from(schema.events)
      .where(eq(schema.events.job, c.job))
      .orderBy(asc(schema.events.stream), asc(schema.events.streamVersion));
    const kind = (stream: string) => stream.slice(0, stream.indexOf(":"));
    return [
      ...rows.filter((r) => kind(r.stream) !== "turn").map((r) => `${kind(r.stream)} ${r.version} ${r.type}`),
      ...rows.filter((r) => kind(r.stream) === "turn" && r.type !== "agent.message").map((r) => `turn ${r.type}`),
    ];
  }

  async function settleScratchPr(c: Pick<Started<Claimed>, "job" | "attempt" | "turn">) {
    const handoff = await loadPrHandoff(pg.db, { job: c.job, attempt: c.attempt, turn: c.turn, requestSeq: null });
    const [dispatched] = (await readStream(pg.db, `attempt:${c.job}#${c.attempt}`)).filter((e) => e.type === "pr.dispatched" && (e.payload as { turn_id: string }).turn_id === c.turn);
    await recordPrResult(pg.db, handoff, { kind: "failed", reason: "scratch_workspace", detail: "the base exists only in the sandbox" }, (dispatched?.payload as { run_id: string }).run_id);
  }

  const audit = (s: Scenario) => auditTurn({ db: pg.db, sandboxes: s.deps.sandboxes, driver: s.deps.driver }, s.claimed.turn);
  const spawns = (s: Scenario) => (existsSync(s.marker) ? readFileSync(s.marker, "utf8").trim().split("\n").length : 0);
  const liveSandboxes = async (s: Scenario) => s.deps.sandboxes.listFirstPage({ name: (await loadTurnProgress(pg.db, s.claimed.turn)).sandbox.name });

  const clean = () =>
    (cleanRun ??= scenario().then(async (s) => {
      const before = api.created.length;
      const result = await runTurn(s.deps, s.claimed.turn, run("trn-clean"));
      return { s, created: api.created.length - before, result };
    })).then(async (run) => ({ ...run, shape: await eventsWithoutMessageParts(run.s.claimed) }));

  test(
    "a clean run stores every line once, moves the stage per report, and dispatches openPr",
    async () => {
      const { s, created, result, shape: events } = await clean();
      expect(result).toEqual({ turnId: s.claimed.turn, outcome: "done" });
      const report = await audit(s);
      expect(report.failures).toEqual([]);
      expect(report.reports.map((r) => r.stage)).toEqual(["implementing", "verifying"]);
      expect(report.jobStage).toBe("verifying");
      expect(created).toBe(1);
      expect(spawns(s)).toBe(1);
      expect(s.deps.tasks.starts).toEqual([
        { task: "openPr", key: `openPr:${s.claimed.turn}` },
        { task: "advanceJob", key: `advanceJob:${s.claimed.job}:turn:${s.claimed.turn}` },
      ]);
      expect(events.filter((line) => line.startsWith("attempt"))).toEqual([
        "attempt 1 attempt.started",
        "attempt 2 turn.requested",
        "attempt 3 sandbox.reserved",
        "attempt 4 sandbox.attached",
        "attempt 5 workspace.prepared",
        "attempt 6 turn.started",
        "attempt 7 turn.ended",
        "attempt 8 pr.dispatched",
      ]);
      const reserved = (await readStream(pg.db, attemptStream(s.claimed.job, s.claimed.attempt))).find((e) => e.type === "sandbox.reserved");
      expect(reserved?.payload, "a repo with no recipe writes the reservation a reader older than recipes parses").toEqual({ name: expect.any(String) });
    },
    TIMEOUT,
  );

  test(
    "inputOf for turn 2 carries turn 1's session id, with equal bytes across calls after attempts.session_id changed",
    async () => {
      const logged: unknown[] = [];
      const s = await scenario({ log: (what, fields) => void (what === "turn input" && logged.push(fields)) });
      expect((await runTurn(s.deps, s.claimed.turn, run("trn-t1"))).outcome).toBe("done");
      await settleScratchPr(s.claimed);
      const [first] = await pg.db.select({ sessionId: schema.turns.sessionId }).from(schema.turns).where(eq(schema.turns.id, s.claimed.turn));
      expect(first?.sessionId).toBeString();
      const p = await loadTurnProgress(pg.db, s.claimed.turn);
      const followUp = { kind: "steer", cause: { kind: "follow_up", after: s.claimed.turn }, prompt: "what was the word?", model: null, resume: "previous" } as const;
      const requested = await pg.db.transaction((tx) => requestTurn(tx, { job: p.job, attempt: { n: p.attempt, version: p.attemptVersion } }, followUp, NO_LIMIT));
      if (requested.kind !== "requested") throw new Error(`expected requested, got ${requested.kind}`);
      const inputFile = turnPaths(`${api.root}/factory`, requested.turn).input;
      const overwriteAttemptSession = (id: string) => pg.db.update(schema.attempts).set({ sessionId: id }).where(eq(schema.attempts.job, s.claimed.job));

      const bytes: string[] = [];
      for (const session of ["sess-overwritten-1", "sess-overwritten-2"]) {
        await overwriteAttemptSession(session);
        const { hook, fired } = throwOnNthHit("after-input", 1);
        await expect(runTurn({ ...s.deps, crash: hook }, requested.turn, run(`trn-t2-${session}`))).rejects.toBeInstanceOf(Crash);
        expect(fired()).toBe(true);
        bytes.push(readFileSync(inputFile, "utf8"));
      }
      expect(TurnInput.parse(JSON.parse(bytes[0]!)).resume).toEqual({ session_id: first!.sessionId! });
      expect(bytes[1]).toBe(bytes[0]!);
      const hashes = logged.slice(1).map((fields) => (fields as Record<string, unknown>)["input.sha256"]);
      expect(hashes).toEqual([new Bun.CryptoHasher("sha256").update(bytes[0]!).digest("hex"), new Bun.CryptoHasher("sha256").update(bytes[0]!).digest("hex")]);
    },
    TIMEOUT,
  );

  test(
    "smokeFollowUp requests turn 2 once, dispatches it, and turn 2 starts in turn 1's sandbox and workspace",
    async () => {
      const s = await scenario();
      expect((await runTurn(s.deps, s.claimed.turn, run("trn-f1"))).outcome).toBe("done");
      await settleScratchPr(s.claimed);
      const input = { turn: s.claimed.turn, prompt: "what was the word?" };
      const [first, second] = await Promise.all([smokeFollowUp(pg.db, s.deps.tasks, input, NO_LIMIT), smokeFollowUp(pg.db, s.deps.tasks, input, NO_LIMIT)]);
      const requested = [first, second].find((r) => r.kind === "requested");
      if (!requested || requested.kind !== "requested") throw new Error("expected one requested follow-up");
      expect([first, second].find((r) => r !== requested)).toMatchObject({ kind: "already", turn: requested.turn });
      expect(new Set(s.deps.tasks.starts.filter((st) => st.task === "runTurn").map((st) => st.key))).toEqual(new Set([`runTurn:${requested.turn}:1`]));
      const { hook } = throwOnNthHit("after-turn-started", 1);
      await expect(runTurn({ ...s.deps, crash: hook }, requested.turn, run("trn-f2"))).rejects.toBeInstanceOf(Crash);
      const facts = await readStream(pg.db, attemptStream(s.claimed.job, s.claimed.attempt));
      const sandboxFacts = facts.filter((e) => ["sandbox.reserved", "sandbox.attached", "workspace.prepared"].includes(e.type));
      expect(sandboxFacts.map((e) => e.type)).toEqual(["sandbox.reserved", "sandbox.attached", "workspace.prepared"]);
      const started = facts.filter((e) => e.type === "turn.started").map((e) => e.payload as { turn_id: string; sandbox_id: string });
      expect(started.map((e) => e.turn_id)).toEqual([s.claimed.turn, requested.turn]);
      expect(started[1]?.sandbox_id).toBe(started[0]!.sandbox_id);
    },
    TIMEOUT,
  );

  test(
    "smokeFollowUp dispatches a follow-up an earlier call requested but never dispatched",
    async () => {
      const s = await scenario();
      expect((await runTurn(s.deps, s.claimed.turn, run("trn-r1"))).outcome).toBe("done");
      await settleScratchPr(s.claimed);
      const p = await loadTurnProgress(pg.db, s.claimed.turn);
      const request = { kind: "steer", cause: { kind: "follow_up", after: s.claimed.turn }, prompt: "what was the word?", model: null, resume: "previous" } as const;
      const stranded = await pg.db.transaction((tx) => requestTurn(tx, { job: p.job, attempt: { n: p.attempt, version: p.attemptVersion } }, request, NO_LIMIT));
      if (stranded.kind !== "requested") throw new Error(`expected requested, got ${stranded.kind}`);
      expect(await smokeFollowUp(pg.db, s.deps.tasks, { turn: s.claimed.turn, prompt: "what was the word?" }, NO_LIMIT)).toMatchObject({ kind: "already", turn: stranded.turn, runId: expect.any(String) });
      expect(s.deps.tasks.starts.filter((st) => st.task === "runTurn")).toEqual([{ task: "runTurn", key: `runTurn:${stranded.turn}:1` }]);
    },
    TIMEOUT,
  );

  test(
    "the agent gets this turn's proxy token, and turn.ended carries the proxy's measured cost, not the agent's",
    async () => {
      const crash: CrashHook = async (at) => {
        if (at !== "after-finished-ingested" || (await pg.db.select().from(schema.llmCalls).where(eq(schema.llmCalls.turnId, s.claimed.turn))).length) return;
        const call = { id: randomUUID(), turn: s.claimed.turn, endpoint: "messages", model: "claude-opus-5-5", reserveNanoUsd: 10, now: new Date() } as const;
        expect(await admitLlmCall(pg.db, call)).toEqual({ kind: "admitted" });
        await settleLlmCall(pg.db, call.id, { usage: null, costNanoUsd: 2_500_000, end: "complete", upstreamStatus: 200, now: new Date() });
      };
      const s = await scenario({ crash });
      expect((await runTurn(s.deps, s.claimed.turn, run("trn-llm"))).outcome).toBe("done");
      const input = StoredTurnInput.parse(JSON.parse(readFileSync(turnPaths(`${api.root}/factory`, s.claimed.turn).input, "utf8")));
      expect({ harness: input.harness, auth: input.auth }).toEqual({ harness: "claude", auth: spentAuth({ kind: "proxy", base_url: "https://factory.test/api/llm", token: llmTurnToken(LLM_KEY, s.claimed.turn) }) });
      const ended = (await readStream(pg.db, attemptStream(s.claimed.job, s.claimed.attempt))).find((e) => e.type === "turn.ended");
      const agentReported = (await pg.db.select().from(schema.turns).where(eq(schema.turns.id, s.claimed.turn)))[0]?.sessionCostUsd;
      expect(agentReported).not.toBe(0.0025);
      expect(ended?.payload).toMatchObject({ cost_usd: 0.0025 });
    },
    TIMEOUT,
  );

  test(
    "a call that arrives after turn.ended's cost is summed but before it commits is refused, so the cost holds every admitted call",
    async () => {
      const llmCall = (turn: TurnId) => ({ id: randomUUID(), turn, endpoint: "messages", model: "claude-opus-5-5", reserveNanoUsd: 10, now: new Date() }) as const;
      const blockedOnTurns = async () => {
        for (;;) {
          const { rows } = await pg.pool.query<{ n: number }>(`select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`);
          if (rows[0]?.n) return;
          await Bun.sleep(10);
        }
      };
      let late: Promise<Awaited<ReturnType<typeof admitLlmCall>>> | undefined;
      const crash: CrashHook = async (at) => {
        if (at !== "after-finished-ingested" || late) return;
        const early = llmCall(s.claimed.turn);
        expect(await admitLlmCall(pg.db, early)).toEqual({ kind: "admitted" });
        await settleLlmCall(pg.db, early.id, { usage: null, costNanoUsd: 2_500_000, end: "complete", upstreamStatus: 200, now: new Date() });
        const holder = await pg.pool.connect();
        await holder.query("begin");
        await holder.query("lock table turns in share mode");
        late = (async () => {
          try {
            await blockedOnTurns();
            const call = llmCall(s.claimed.turn);
            const admission = await admitLlmCall(pg.db, call);
            if (admission.kind === "admitted") await settleLlmCall(pg.db, call.id, { usage: null, costNanoUsd: 1_000_000, end: "complete", upstreamStatus: 200, now: new Date() });
            return admission;
          } finally {
            await holder.query("commit");
            holder.release();
          }
        })();
      };
      const s = await scenario({ crash });
      expect((await runTurn(s.deps, s.claimed.turn, run("trn-llm-late"))).outcome).toBe("done");
      expect(await late, "a call after the cost was summed").toEqual({ kind: "refused", reason: "not_running" });
      const ended = (await readStream(pg.db, attemptStream(s.claimed.job, s.claimed.attempt))).find((e) => e.type === "turn.ended");
      const [ledger] = await pg.pool.query<{ nano: string }>(`select sum(cost_nano_usd)::text as nano from llm_calls where turn_id = $1`, [s.claimed.turn]).then((r) => r.rows);
      expect(ended?.payload).toMatchObject({ cost_usd: 0.0025 });
      expect(ledger?.nano, "turn.ended's cost is the whole ledger").toBe("2500000");
    },
    TIMEOUT,
  );

  describe("the kill matrix: a run that dies at any point converges to the clean run's events", () => {
    test.each(CRASH_POINTS.filter((point) => point !== "after-refresh-fetch" && !SETUP_POINTS.includes(point)).flatMap((point) => [1, 2].map((k) => [point, k] as const)))(
      "%s, hit %d",
      async (point, k) => {
        const reference = await clean();
        const crash = throwOnNthHit(point, k);
        const s = await scenario({ crash: crash.hook });
        const created = api.created.length;
        const { result } = await untilReturns(s.deps, s.claimed.turn);
        if (k === 1) expect(crash.fired(), `${point} was reached`).toBe(true);
        expect(result.outcome).toBe("done");
        expect(await eventsWithoutMessageParts(s.claimed)).toEqual(reference.shape);
        expect((await audit(s)).failures).toEqual([]);
        expect(api.created.length - created, "one sandbox created").toBe(1);
        expect(spawns(s), "one agent spawned").toBe(1);
        expect(new Set(s.deps.tasks.starts.map((start) => start.key)), "one openPr key and one kick key").toEqual(new Set([`openPr:${s.claimed.turn}`, `advanceJob:${s.claimed.job}:turn:${s.claimed.turn}`]));
      },
      TIMEOUT,
    );
  });

  describe("a repo with a recipe", () => {
    const SECRETS = { token: `tok-${randomUUID()}`, unlisted: `unl-${randomUUID()}`, echoed: `ech-${randomUUID()}`, leaked: `lkd-${randomUUID()}` };
    const RECIPES = {
      ok: { setup: ["sleep 0.3", "pwd >> setup-ran"], checks: {} },
      fails: {
        setup: ["pwd >> setup-ran", "echo NPM_TOKEN=supersecretvalue; echo 'npm ERR! boom' >&2; exit 1", "echo never ran >> setup-ran"],
        checks: {},
        env: [{ name: "NPM_TOKEN", purpose: "the private registry", required: false }],
      },
      slow: { setup: ["sleep 30"], checks: {} },
      hosts: { setup: ["true"], checks: {}, hosts: ["npm.pkg.github.com"], runtimes: { bun: "1.4.4" } },
      secret: {
        setup: [`test "$API_TOKEN" = '${SECRETS.token}'`, 'test -z "${UNLISTED:-}"', "pwd >> setup-ran"],
        checks: {},
        env: [{ name: "API_TOKEN", purpose: "the test API", required: true }],
      },
      missing: { setup: ["pwd >> setup-ran"], checks: {}, env: [{ name: "NEEDED_TOKEN", purpose: "", required: true }, { name: "API_TOKEN", purpose: "", required: false }] },
      echoes: { setup: ['echo "the token is $API_TOKEN"; exit 1'], checks: {}, env: [{ name: "API_TOKEN", purpose: "", required: true }] },
      leaks: { setup: ['echo "$LEAKED" > .env.local', "pwd >> setup-ran"], checks: {} },
    } satisfies Record<string, Recipe>;
    const repoOf = (name: keyof typeof RECIPES) => RepoFullName.parse(`acme/setup-${name}`);
    let pinnedRun: Promise<{ s: Scenario; result: TurnResult; shape: string[] }> | undefined;

    beforeAll(async () => {
      for (const [name, recipe] of Object.entries(RECIPES)) {
        const repo = repoOf(name as keyof typeof RECIPES);
        await seedRepo(pg.db, repo);
        await recordRecipeRead(pg.db, repo, { branch: "main", mainSha: "f".repeat(40) }, { kind: "ok", recipe }, new Date(), null);
      }
      const owner = actorOf("owner1");
      await saveRepoSecret(pg.db, LLM_KEY, { repo: repoOf("secret"), name: "API_TOKEN", value: SECRETS.token, by: owner, requestId: randomUUID() });
      await saveRepoSecret(pg.db, LLM_KEY, { repo: repoOf("secret"), name: "UNLISTED", value: SECRETS.unlisted, by: owner, requestId: randomUUID() });
      await saveRepoSecret(pg.db, LLM_KEY, { repo: repoOf("missing"), name: "API_TOKEN", value: SECRETS.token, by: owner, requestId: randomUUID() });
      await saveRepoSecret(pg.db, LLM_KEY, { repo: repoOf("echoes"), name: "API_TOKEN", value: SECRETS.echoed, by: owner, requestId: randomUUID() });
      await saveRepoSecret(pg.db, LLM_KEY, { repo: repoOf("leaks"), name: "LEAKED", value: SECRETS.leaked, by: owner, requestId: randomUUID() });
    });

    const setupDirOf = async (s: Scenario) => {
      const key = (await loadTurnProgress(pg.db, s.claimed.turn)).job.key;
      return { dir: `${api.root}/factory/setup`, key };
    };
    const eventsHolding = async (value: string) => (await pg.db.execute(sql`select type from events where payload::text like ${`%${value}%`}`)).rows;

    const inRepo = (name: keyof typeof RECIPES, over: Partial<TurnDeps> = {}) => scenario(over, { claim: { repo: repoOf(name) } });
    const workspaceOf = async (s: Scenario) => `${api.root}/workspace/${(await loadTurnProgress(pg.db, s.claimed.turn)).job.key}`;
    const setupRuns = async (s: Scenario) => {
      const marker = `${await workspaceOf(s)}/setup-ran`;
      return existsSync(marker) ? readFileSync(marker, "utf8").trim().split("\n") : [];
    };
    const attemptFacts = async (s: Scenario) => readStream(pg.db, attemptStream(s.claimed.job, s.claimed.attempt));
    const pinned = () =>
      (pinnedRun ??= inRepo("ok").then(async (s) => {
        const result = await runTurn(s.deps, s.claimed.turn, run("trn-pinned"));
        return { s, result, shape: await eventsWithoutMessageParts(s.claimed) };
      }));

    test(
      "the attempt pins the recipe, runs its setup once in the workspace before the turn starts, and widens no allow-all policy",
      async () => {
        const { s, result, shape } = await pinned();
        expect(result.outcome).toBe("done");
        expect(shape.filter((line) => line.startsWith("attempt"))).toEqual([
          "attempt 1 attempt.started",
          "attempt 2 turn.requested",
          "attempt 3 sandbox.reserved",
          "attempt 4 sandbox.attached",
          "attempt 5 workspace.prepared",
          "attempt 6 workspace.set_up",
          "attempt 7 turn.started",
          "attempt 8 turn.ended",
          "attempt 9 pr.dispatched",
        ]);
        const facts = await attemptFacts(s);
        expect(facts.find((e) => e.type === "sandbox.reserved")?.payload).toMatchObject({ recipe_hash: recipeHashOf(RECIPES.ok) });
        expect(facts.find((e) => e.type === "workspace.set_up")?.payload).toEqual({ ok: true });
        expect((await setupRuns(s)).map((dir) => realpathSync(dir)), "setup ran once, in the job's checkout").toEqual([realpathSync(await workspaceOf(s))]);
        expect(spawns(s)).toBe(1);
      },
      TIMEOUT,
    );

    test(
      "a job claimed right after the default branch changed waits for that branch's recipe, then pins both",
      async () => {
        const repo = RepoFullName.parse("acme/setup-moved");
        await seedRepo(pg.db, repo);
        await recordRecipeRead(pg.db, repo, { branch: "main", mainSha: "f".repeat(40) }, { kind: "ok", recipe: RECIPES.fails }, new Date(), null);
        await setRepoPolicy(pg.db, { repo, next: { ...DEFAULT_REPO_POLICY, defaultBranch: "develop" }, by: actorOf("owner1"), requestId: randomUUID() });
        const s = await scenario({}, { claim: { repo } });
        await expect(runTurn(s.deps, s.claimed.turn, run("trn-early"))).rejects.toThrow("the recipe of acme/setup-moved is not read on develop yet");
        expect((await attemptFacts(s)).map((e) => e.type), "nothing is pinned to the old branch").toEqual(["attempt.started", "turn.requested"]);
        await recordRecipeRead(pg.db, repo, { branch: "develop", mainSha: "e".repeat(40) }, { kind: "ok", recipe: RECIPES.ok }, new Date(), null);
        expect((await runTurn(s.deps, s.claimed.turn, run("trn-later"))).outcome).toBe("done");
        expect((await attemptFacts(s)).find((e) => e.type === "sandbox.reserved")?.payload).toMatchObject({ base_branch: "develop", recipe_hash: recipeHashOf(RECIPES.ok) });
        const [attempt] = await pg.db.select({ baseBranch: schema.attempts.baseBranch }).from(schema.attempts).where(eq(schema.attempts.job, s.claimed.job));
        expect(attempt?.baseBranch).toBe("develop");
      },
      TIMEOUT,
    );

    test("the job policy adds the pinned recipe's hosts to an allow-list, and nothing without a pin", async () => {
      const s = await inRepo("hosts", { networkPolicy: { type: "allow-list", hosts: ["github.com"] } });
      const p = await loadTurnProgress(pg.db, s.claimed.turn);
      const withPin = await jobPolicy(s.deps, { ...p, setup: { state: "pending", recipe: recipeHashOf(RECIPES.hosts) } });
      expect(withPin).toEqual({ kind: "ready", policy: { type: "allow-list", hosts: ["github.com", "bun.sh", "npm.pkg.github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com"] }, credential: "proxy" });
      expect(await jobPolicy(s.deps, { ...p, setup: { state: "none" } })).toEqual({ kind: "ready", policy: { type: "allow-list", hosts: ["github.com"] }, credential: "proxy" });
    });

    test.each(SETUP_KILLS)(
      "a run that dies at %s, hit %d, converges to the clean run's events and runs setup once",
      async (point, k) => {
        const reference = await pinned();
        const crash = throwOnNthHit(point, k);
        const s = await inRepo("ok", { crash: crash.hook });
        const { result } = await untilReturns(s.deps, s.claimed.turn);
        if (k === 1) expect(crash.fired(), `${point} was reached`).toBe(true);
        expect(result.outcome).toBe("done");
        expect(await eventsWithoutMessageParts(s.claimed)).toEqual(reference.shape);
        expect(await setupRuns(s), "setup ran once").toHaveLength(1);
        expect(spawns(s), "one agent spawned").toBe(1);
      },
      TIMEOUT,
    );

    test(
      "a zombie and its retry launching setup at once run it once",
      async () => {
        const s = await inRepo("ok");
        const [a, b] = await Promise.all([runTurn(s.deps, s.claimed.turn, run("trn-zombie")), runTurn(s.deps, s.claimed.turn, run("trn-retry"))]);
        expect([a.outcome, b.outcome]).toEqual(["done", "done"]);
        expect(await eventsWithoutMessageParts(s.claimed)).toEqual((await pinned()).shape);
        expect(await setupRuns(s)).toHaveLength(1);
      },
      TIMEOUT,
    );

    test.each([0, 1])(
      "a setup command that exits 1 ends the turn failed_setup and fails the job, with the step and a scrubbed excerpt, starting no agent (crash after setup: %d)",
      async (crashes) => {
        const crash = throwOnNthHit("after-setup", 1);
        const s = await inRepo("fails", { crash: crashes ? crash.hook : noCrash });
        const { result, runs } = await untilReturns(s.deps, s.claimed.turn);
        expect(runs).toBe(1 + crashes);
        expect(result.outcome).toBe("failed_setup");
        const facts = await attemptFacts(s);
        expect(facts.map((e) => e.type)).toEqual(["attempt.started", "turn.requested", "sandbox.reserved", "sandbox.attached", "workspace.prepared", "workspace.set_up", "turn.ended"]);
        const setUp = facts.find((e) => e.type === "workspace.set_up")?.payload as { ok: false; exit_code: number; step: string; excerpt: string };
        expect(setUp).toMatchObject({ ok: false, exit_code: 20, step: "a setup command failed" });
        expect(setUp.excerpt).toContain("npm ERR! boom");
        expect(setUp.excerpt).toContain("== setup 2 exited 1");
        expect(setUp.excerpt).not.toContain("supersecretvalue");
        expect(facts.find((e) => e.type === "turn.ended")?.payload).toMatchObject({ outcome: "failed_setup" });
        expect((await pg.db.select().from(schema.jobs).where(eq(schema.jobs.id, s.claimed.job)))[0]).toMatchObject({ stage: "failed" });
        expect(await setupRuns(s), "setup stopped at the failing command and ran once").toHaveLength(1);
        expect(spawns(s), "no agent started").toBe(0);
        expect(s.deps.tasks.starts.map((start) => start.task), "no PR, and no retry").toEqual(["advanceJob"]);
      },
      TIMEOUT,
    );

    test(
      "a setup that runs past its limit is stopped in the sandbox and ends the turn failed_setup",
      async () => {
        const s = await inRepo("slow", { timings: { ...FAST_TIMINGS, setupMs: 1_000 } });
        const started = Date.now();
        expect((await runTurn(s.deps, s.claimed.turn, run("trn-slow"))).outcome).toBe("failed_setup");
        expect(Date.now() - started, "the limit, not the 30 s command, ended it").toBeLessThan(20_000);
        expect((await attemptFacts(s)).find((e) => e.type === "workspace.set_up")?.payload).toMatchObject({ ok: false, exit_code: 124, step: "setup ran past its time limit" });
      },
      TIMEOUT,
    );

    describe("with secrets", () => {
      test(
        "setup commands get the recipe's secrets and no other; the env file is gone and the agent's environment holds none",
        async () => {
          const s = await inRepo("secret");
          const agentEnv = `${s.marker}.env`;
          s.deps.sandboxEnv = { ...s.deps.sandboxEnv, FACTORY_AGENT_COMMAND: JSON.stringify(["bash", "-c", `env > '${agentEnv}'; echo $$ >> '${s.marker}'; exec bun '${FAKE_ACP_AGENT}' '${FIXTURE}'`]) };
          expect((await runTurn(s.deps, s.claimed.turn, run("trn-secret"))).outcome).toBe("done");
          expect((await attemptFacts(s)).find((e) => e.type === "workspace.set_up")?.payload).toEqual({ ok: true });
          expect(await setupRuns(s), "the token matched and UNLISTED was not set").toHaveLength(1);
          const { dir, key } = await setupDirOf(s);
          expect(existsSync(`${dir}/${key}.env`), "the env file was removed").toBe(false);
          expect(existsSync(`${dir}/${key}.scan`), "the scan file was removed").toBe(false);
          const env = readFileSync(agentEnv, "utf8");
          expect(env).not.toContain(SECRETS.token);
          expect(env).not.toContain(SECRETS.unlisted);
          expect(await eventsHolding(SECRETS.token)).toEqual([]);
        },
        TIMEOUT,
      );

      test.each([
        ["after-setup-launch", 1],
        ["after-setup", 1],
      ] as const)(
        "a run that dies at %s, hit %d, runs setup once with the secrets and leaves no env file",
        async (point, k) => {
          const crash = throwOnNthHit(point, k);
          const s = await inRepo("secret", { crash: crash.hook });
          const { result, runs } = await untilReturns(s.deps, s.claimed.turn);
          expect(runs).toBe(2);
          expect(result.outcome).toBe("done");
          expect(await setupRuns(s)).toHaveLength(1);
          const { dir, key } = await setupDirOf(s);
          expect(readdirSync(dir).filter((file) => file.startsWith(`${key}.`) && !/\.(sh|log|code|lock|given)$/.test(file)), "only the script, log, code, lock and the given names stay").toEqual([]);
          expect(new Set(readFileSync(`${dir}/${key}.given`, "utf8").trim().split("\n")), "the names setup was given, never a value").toEqual(new Set(["API_TOKEN"]));
        },
        TIMEOUT,
      );

      test(
        "a required secret that is not saved fails setup before anything runs, naming it",
        async () => {
          const s = await inRepo("missing");
          const execsBefore = api.execs.length;
          expect((await runTurn(s.deps, s.claimed.turn, run("trn-missing"))).outcome).toBe("failed_setup");
          const setUp = (await attemptFacts(s)).find((e) => e.type === "workspace.set_up")?.payload;
          expect(setUp).toEqual({ ok: false, exit_code: null, step: "required secrets are not saved: NEEDED_TOKEN", excerpt: "Save NEEDED_TOKEN under Secrets on /repos, then retry the job. Setup did not run." });
          const { key } = await setupDirOf(s);
          expect(api.execs.slice(execsBefore).filter((command) => command.includes(`/setup/${key}`)), "no setup exec").toEqual([]);
          expect(await setupRuns(s)).toEqual([]);
          expect(spawns(s)).toBe(0);
        },
        TIMEOUT,
      );

      test(
        "a value setup prints is [redacted] in the excerpt and absent from every event",
        async () => {
          const s = await inRepo("echoes");
          expect((await runTurn(s.deps, s.claimed.turn, run("trn-echoes"))).outcome).toBe("failed_setup");
          const setUp = (await attemptFacts(s)).find((e) => e.type === "workspace.set_up")?.payload as { excerpt: string };
          expect(setUp.excerpt).toContain("the token is [redacted]");
          expect(setUp.excerpt).not.toContain(SECRETS.echoed);
          expect(await eventsHolding(SECRETS.echoed)).toEqual([]);
        },
        TIMEOUT,
      );

      test(
        "a setup that writes a secret into the checkout fails, naming the secret and the file but not the value; with no env list it gets every saved secret",
        async () => {
          const s = await inRepo("leaks");
          expect((await runTurn(s.deps, s.claimed.turn, run("trn-leaks"))).outcome).toBe("failed_setup");
          const setUp = (await attemptFacts(s)).find((e) => e.type === "workspace.set_up")?.payload as { exit_code: number | null; step: string; excerpt: string };
          expect(setUp).toMatchObject({ exit_code: null, step: "setup left LEAKED on disk" });
          expect(setUp.excerpt).toEndWith("/.env.local");
          expect(setUp.excerpt).toStartWith("LEAKED: ");
          expect(readFileSync(`${await workspaceOf(s)}/.env.local`, "utf8").trim(), "setup did get the secret").toBe(SECRETS.leaked);
          expect(await eventsHolding(SECRETS.leaked)).toEqual([]);
          expect(spawns(s), "no agent started").toBe(0);
        },
        TIMEOUT,
      );
    });
  });

  test(
    "a zombie and its retry running at once both return done, with the clean run's events",
    async () => {
      const s = await scenario();
      const [a, b] = await Promise.all([runTurn(s.deps, s.claimed.turn, run("trn-zombie")), runTurn(s.deps, s.claimed.turn, run("trn-retry"))]);
      expect([a.outcome, b.outcome]).toEqual(["done", "done"]);
      expect(await eventsWithoutMessageParts(s.claimed)).toEqual((await clean()).shape);
      expect((await audit(s)).failures).toEqual([]);
      expect(await liveSandboxes(s)).toHaveLength(1);
      expect(spawns(s)).toBe(1);
    },
    TIMEOUT,
  );

  test(
    "two runs that both create a sandbox attach one and terminate the other",
    async () => {
      let listed = 0;
      const { promise: bothListed, resolve } = Promise.withResolvers<void>();
      const racing = Object.create(api) as LocalSandboxApi;
      racing.list = async (input) => {
        const seen = await api.list(input);
        if (++listed <= 2) {
          if (listed === 2) resolve();
          await bothListed;
        }
        return seen;
      };
      const s = await scenario({}, { sandboxApi: racing as unknown as SandboxApi });
      const created = api.created.length;
      await Promise.all([runTurn(s.deps, s.claimed.turn, run("trn-a")), runTurn(s.deps, s.claimed.turn, run("trn-b"))]);
      expect(api.created.length - created, "both runs created one").toBe(2);
      const facts = await readStream(pg.db, `attempt:${s.claimed.job}#1`);
      expect(facts.filter((f) => f.type === "sandbox.attached")).toHaveLength(1);
      expect(await liveSandboxes(s), "the loser terminated its own").toHaveLength(1);
      expect((await audit(s)).failures).toEqual([]);
    },
    TIMEOUT,
  );

  test.each(["failed_github_not_installed", "failed_no_github_app"] as const)(
    "a repo the GitHub App can't reach ends the turn %s before any sandbox exists, and fails the job once",
    async (outcome) => {
      let asked = 0;
      const s = await scenario({
        source: {
          mode: "clone",
          access: async () => {
            asked++;
            return { kind: "blocked", outcome };
          },
          mint: () => Promise.reject(new Error("a blocked repo mints nothing")),
        },
      });
      const created = api.created.length;
      expect(await runTurn(s.deps, s.claimed.turn, run("trn-blocked"))).toEqual({ turnId: s.claimed.turn, outcome });
      expect(await runTurn(s.deps, s.claimed.turn, run("trn-blocked-retry"))).toEqual({ turnId: s.claimed.turn, outcome });
      expect(asked, "a retry of an ended turn asks nothing").toBe(1);
      expect(api.created.length - created, "no sandbox").toBe(0);
      const [job] = await pg.db.select().from(schema.jobs).where(eq(schema.jobs.id, s.claimed.job));
      expect(job).toMatchObject({ stage: "failed", stageEventId: `turn_failed:${s.claimed.turn}` });
      const kick = { task: "advanceJob", key: `advanceJob:${s.claimed.job}:turn:${s.claimed.turn}` };
      expect(s.deps.tasks.starts, "each run kicks the reactor under one key, and starts nothing else").toEqual([kick, kick]);
    },
    TIMEOUT,
  );

  test(
    "a turn that ends done after its job was stopped starts no openPr",
    async () => {
      const s = await scenario({
        crash: async (point) => {
          if (point === "after-turn-ended") await recordIntent(pg.db, OWNER, s.claimed.job, { kind: "stop", requestId: randomUUID(), reason: "owner" });
        },
      });
      expect(await runTurn(s.deps, s.claimed.turn, run("trn-stopped"))).toEqual({ turnId: s.claimed.turn, outcome: "done" });
      expect(s.deps.tasks.starts.filter((start) => start.task === "openPr"), "no new effect after a stop").toEqual([]);
      expect((await readStream(pg.db, attemptStream(s.claimed.job, s.claimed.attempt))).filter((e) => e.type === "pr.dispatched")).toEqual([]);
    },
    TIMEOUT,
  );

  test(
    "a driver killed mid-turn ends the turn failed_lost, fails the job with turn_failed, and reaps",
    async () => {
      let killed = false;
      const s = await scenario(
        {
          crash: (point) => {
            if (point !== "ingest-after-commit" || killed) return;
            killed = true;
            const owner = JSON.parse(readFileSync(`${api.root}/factory/turns/${s.claimed.turn}/owner.json`, "utf8")) as { pid: number };
            process.kill(owner.pid, "SIGKILL");
          },
        },
        { agentDelayMs: 50 },
      );
      expect(await runTurn(s.deps, s.claimed.turn, run("trn-lost"))).toEqual({ turnId: s.claimed.turn, outcome: "failed_lost" });
      expect(killed).toBe(true);
      const [job] = await pg.db.select().from(schema.jobs).where(eq(schema.jobs.id, s.claimed.job));
      expect(job).toMatchObject({ stage: "failed", stageEventId: `turn_failed:${s.claimed.turn}` });
      expect(api.execs.filter((command) => command.includes(` 'reap' '${s.claimed.turn}'`)), "the agent group was reaped").toHaveLength(1);
      const report = await audit(s);
      expect(report.failures).toEqual([]);
      expect(report.types["driver.finished"]).toBeUndefined();
      expect(s.deps.tasks.starts.filter((start) => start.task === "openPr"), "a failed turn opens no PR").toEqual([]);
    },
    TIMEOUT,
  );

  test(
    "a retry past the stored deadline stops the turn stopped_deadline; it never gets a fresh deadline",
    async () => {
      let now = Date.now();
      const crash = throwOnNthHit("after-driver-start", 1);
      const s = await scenario(
        {
          clock: () => new Date(now),
          crash: crash.hook,
        },
        { agentDelayMs: 100 },
      );
      const first = runTurn(s.deps, s.claimed.turn, run("trn-first"));
      await expect(first).rejects.toBeInstanceOf(Crash);
      now += 3 * 3_600_000 + 1_000;
      expect((await untilReturns(s.deps, s.claimed.turn)).result.outcome).toBe("stopped_deadline");
      const lines = await readStream(pg.db, `turn:${s.claimed.turn}`);
      expect(lines.filter((l) => l.type === "control.received").map((l) => l.payload)).toEqual([{ control_id: "deadline", control: "stop" }]);
      expect(lines.at(-1)).toMatchObject({ type: "driver.finished", payload: { stop: "stopped", stopped_by: "deadline" } });
      const [job] = await pg.db.select().from(schema.jobs).where(eq(schema.jobs.id, s.claimed.job));
      expect(job?.stage).toBe("failed");
    },
    TIMEOUT,
  );

  test(
    "a follow exec dropped after every chunk reattaches from the head, and the stream equals the log",
    async () => {
      const dropping = Object.create(api) as LocalSandboxApi;
      let drops = 0;
      dropping.exec = async (id, command, owner, signal) => {
        const events = await api.exec(id, command, owner, signal);
        if (!command.includes(" 'follow' ")) return events;
        return (async function* () {
          for await (const event of events) {
            yield event;
            if (event.type === "output" && event.stream === "stdout") {
              drops++;
              throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
            }
          }
        })();
      };
      const s = await scenario({}, { sandboxApi: dropping as unknown as SandboxApi, agentDelayMs: 30 });
      expect((await runTurn(s.deps, s.claimed.turn, run("trn-drops"))).outcome).toBe("done");
      expect(drops).toBeGreaterThan(3);
      expect((await audit(s)).failures).toEqual([]);
      expect(await eventsWithoutMessageParts(s.claimed)).toEqual((await clean()).shape);
    },
    TIMEOUT,
  );

  test(
    "dropped execs at the reattach of a live driver fail the attempt for the queue to retry, and never end the turn or reap its driver",
    async () => {
      const flaky = Object.create(api) as LocalSandboxApi;
      let dropping = false;
      let dropped = 0;
      flaky.exec = async (id, command, owner, signal) => {
        if (dropping && command.includes(" 'start' ") && dropped < 5) {
          dropped++;
          throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
        }
        return api.exec(id, command, owner, signal);
      };
      const s = await scenario({ crash: throwOnNthHit("after-driver-start", 1).hook }, { agentDelayMs: 20, sandboxApi: flaky as unknown as SandboxApi });
      await expect(runTurn(s.deps, s.claimed.turn, run("trn-first"))).rejects.toBeInstanceOf(Crash);
      dropping = true;
      const retried = { ...s.deps, crash: noCrash };
      for (let n = 1; n <= 5; n++) await expect(runTurn(retried, s.claimed.turn, run(`trn-retry-${n}`)), `attempt ${n}`).rejects.toThrow("socket hang up");
      expect((await loadTurnProgress(pg.db, s.claimed.turn)).turn.life.phase, "still running").toBe("running");
      expect((await runTurn(retried, s.claimed.turn, run("trn-retry-6"))).outcome).toBe("done");
      expect(dropped).toBe(5);
      expect(spawns(s), "one agent, never reaped and restarted").toBe(1);
      expect((await audit(s)).failures).toEqual([]);
    },
    TIMEOUT,
  );

  test(
    "without a ready base snapshot the turn ends failed_start and creates nothing",
    async () => {
      const s = await scenario({ provisionHash: baseProvision().hash.replace(/^./, (c) => (c === "0" ? "1" : "0")) as TurnDeps["provisionHash"] });
      const created = api.created.length;
      expect((await runTurn(s.deps, s.claimed.turn, run("trn-none"))).outcome).toBe("failed_start");
      expect(api.created.length).toBe(created);
      const [turn] = await pg.db.select().from(schema.turns).where(eq(schema.turns.id, s.claimed.turn));
      expect(turn).toMatchObject({ state: "failed", outcome: "failed_start" });
    },
    TIMEOUT,
  );

  test(
    "a revived turn whose sandbox is gone ends failed_sandbox on the first run, after one exec",
    async () => {
      const counting = Object.create(api) as LocalSandboxApi;
      let execs = 0;
      counting.exec = async (id, command, owner, signal) => {
        execs++;
        return api.exec(id, command, owner, signal);
      };
      const s = await scenario({ crash: throwOnNthHit("after-turn-started", 1).hook }, { sandboxApi: counting as unknown as SandboxApi });
      await expect(runTurn(s.deps, s.claimed.turn, run("trn-first"))).rejects.toBeInstanceOf(Crash);
      const p = await loadTurnProgress(pg.db, s.claimed.turn);
      if (p.sandbox.state !== "attached") throw new Error("no sandbox attached");
      await api.terminate(p.sandbox.sandboxId);
      execs = 0;
      expect(await runTurn(s.deps, s.claimed.turn, run("trn-revived"))).toEqual({ turnId: s.claimed.turn, outcome: "failed_sandbox" });
      expect(execs, "no retry against a gone sandbox").toBe(1);
      const [job] = await pg.db.select().from(schema.jobs).where(eq(schema.jobs.id, s.claimed.job));
      expect(job?.stage).toBe("failed");
    },
    TIMEOUT,
  );

  test(
    "a sandbox that vanishes before the reap of a lost driver still ends the turn failed_lost instead of failing every retry",
    async () => {
      const vanishing = Object.create(api) as LocalSandboxApi;
      vanishing.exec = async (id, command, owner, signal) => {
        if (command.includes(" 'reap' ")) await api.terminate(id);
        return api.exec(id, command, owner, signal);
      };
      let killed = false;
      const s = await scenario(
        {
          crash: (point) => {
            if (point !== "ingest-after-commit" || killed) return;
            killed = true;
            const owner = JSON.parse(readFileSync(`${api.root}/factory/turns/${s.claimed.turn}/owner.json`, "utf8")) as { pid: number };
            process.kill(owner.pid, "SIGKILL");
          },
        },
        { agentDelayMs: 50, sandboxApi: vanishing as unknown as SandboxApi },
      );
      const result = await runTurn(s.deps, s.claimed.turn, run("trn-vanished"));
      const { pgid } = JSON.parse(readFileSync(`${api.root}/factory/turns/${s.claimed.turn}/agent.pid`, "utf8")) as { pgid: number };
      process.kill(-pgid, "SIGKILL");
      expect(result).toEqual({ turnId: s.claimed.turn, outcome: "failed_lost" });
    },
    TIMEOUT,
  );

  const logOf = (s: Scenario) => `${api.root}/factory/turns/${s.claimed.turn}/events.jsonl`;
  async function untilDriverFinished(s: Scenario) {
    for (let i = 0; i < 400; i++) {
      if (existsSync(logOf(s)) && readFileSync(logOf(s), "utf8").includes('"type":"driver.finished"')) return;
      await Bun.sleep(25);
    }
    throw new Error("the driver did not finish");
  }

  test(
    "a run revived past the hard deadline after its driver finished ingests the whole log and ends with the driver's outcome",
    async () => {
      let now = Date.now();
      const s = await scenario({ clock: () => new Date(now), crash: throwOnNthHit("after-driver-start", 1).hook });
      await expect(runTurn(s.deps, s.claimed.turn, run("trn-first"))).rejects.toBeInstanceOf(Crash);
      await untilDriverFinished(s);
      now += 4 * 3_600_000;
      expect((await untilReturns(s.deps, s.claimed.turn)).result.outcome).toBe("done");
      expect((await audit(s)).failures).toEqual([]);
      expect(await eventsWithoutMessageParts(s.claimed)).toEqual((await clean()).shape);
    },
    TIMEOUT,
  );

  test(
    "a run revived past the hard deadline while its driver still runs ingests what it wrote and ends stopped_deadline with the driver gone",
    async () => {
      let now = Date.now();
      const s = await scenario({ clock: () => new Date(now), crash: throwOnNthHit("after-driver-start", 1).hook }, { agentDelayMs: 2_000 });
      await expect(runTurn(s.deps, s.claimed.turn, run("trn-first"))).rejects.toBeInstanceOf(Crash);
      now += 4 * 3_600_000;
      expect((await untilReturns(s.deps, s.claimed.turn)).result.outcome).toBe("stopped_deadline");
      expect(await turnHead(pg.db, s.claimed.turn), "the lines written so far were ingested").toBeGreaterThan(0);
      const { pid } = JSON.parse(readFileSync(`${api.root}/factory/turns/${s.claimed.turn}/owner.json`, "utf8")) as { pid: number };
      expect(() => process.kill(pid, 0), "the driver is gone").toThrow();
      expect((await audit(s)).failures).toEqual([]);
    },
    TIMEOUT,
  );

  test(
    "a run on a newer driver build installs its bundle before it starts and follows a turn an older build started",
    async () => {
      const s = await scenario({ crash: throwOnNthHit("after-driver-start", 1).hook }, { agentDelayMs: 20 });
      await expect(runTurn(s.deps, s.claimed.turn, run("trn-old-build"))).rejects.toBeInstanceOf(Crash);
      const newer = { ...s.deps, crash: noCrash, driver: { ...s.deps.driver, bundle: { ...bundle, sha12: "feedfacecafe" } } };
      expect((await runTurn(newer, s.claimed.turn, run("trn-new-build"))).outcome).toBe("done");
      expect(existsSync(`${api.root}/factory/driver/feedfacecafe/driver.mjs`)).toBe(true);
      expect((await audit(s)).failures).toEqual([]);
      expect(spawns(s), "one agent spawned").toBe(1);
    },
    TIMEOUT,
  );

  test(
    "a stored task too long to start ends the turn failed_start instead of leaving it pending",
    async () => {
      const s = await scenario();
      const job = s.claimed.job;
      const turn = turnIdOf(job, s.claimed.attempt, 2);
      await pg.db.transaction((tx) =>
        insertEvents(tx, `attempt:${job}#1`, [{ type: turnRequested, source: "test", payload: { turn_id: turn, n: 2, kind: "start", prompt: "x".repeat(16_000), model: null }, idempotencyKey: `turn-requested:${turn}` }]),
      );
      expect(await runTurn(s.deps, turn, run("trn-long"))).toEqual({ turnId: turn, outcome: "failed_start" });
      expect(await liveSandboxes(s), "the reactor, not runTurn, releases a failed turn's sandbox").toHaveLength(1);
      expect(s.deps.tasks.starts).toEqual([{ task: "advanceJob", key: `advanceJob:${job}:turn:${turn}` }]);
    },
    TIMEOUT,
  );

  test(
    "a turn that ends kicks the reactor of the oldest job waiting for a slot, keyed by the turn that freed it",
    async () => {
      const s = await scenario();
      const draft = { source: "dashboard", externalId: randomUUID(), task: "Wait for a slot", repo: RepoFullName.parse("acme/web"), claimedBy: "test" } as const;
      const queued = await claimJob(pg.db, draft, await otherLiveJobs(pg.db, null));
      expect(queued.turn).toBeNull();
      try {
        const max = await otherLiveJobs(pg.db, null);
        const result = await runTurn({ ...s.deps, maxRunning: max }, s.claimed.turn, run("trn-slot"));
        expect(result.outcome).toBe("done");
        expect(s.deps.tasks.starts.filter((start) => start.task === "advanceJob")).toEqual([
          { task: "advanceJob", key: `advanceJob:${s.claimed.job}:turn:${s.claimed.turn}` },
          { task: "advanceJob", key: `advanceJob:${queued.job}:slot:${s.claimed.turn}` },
        ]);
      } finally {
        expect((await claimJob(pg.db, draft, NO_LIMIT)).turn, "the queued job takes its slot even when this test fails, since every other test here expects no waiting job").not.toBeNull();
      }
    },
    TIMEOUT,
  );

  const refusing = (over: Partial<SandboxApi>) => Object.assign(Object.create(api) as LocalSandboxApi, over) as unknown as SandboxApi;
  const status = (statusCode: number) => Object.assign(new Error(`the sandbox host answered ${statusCode}`), { statusCode });

  test(
    "a repo with no main branch ends the turn failed_start on the first attempt instead of failing every retry",
    async () => {
      const trunk = new GitHttpRepo("trunk-only", { "README.md": "x\n" }, { branch: "trunk" });
      try {
        const url = new URL(trunk.cloneUrl);
        url.username = "";
        url.password = "";
        const s = await scenario({ source: { mode: "clone", access: async () => ({ kind: "granted" }), mint: async () => ({ cloneUrl: url.toString(), token: trunk.token, revoke: async () => {} }) } });
        expect(await runTurn(s.deps, s.claimed.turn, run("trn-no-main"))).toEqual({ turnId: s.claimed.turn, outcome: "failed_start" });
        const [job] = await pg.db.select().from(schema.jobs).where(eq(schema.jobs.id, s.claimed.job));
        expect(job?.stage).toBe("failed");
      } finally {
        trunk.dispose();
      }
    },
    TIMEOUT,
  );

  test(
    "a sandbox create the host refuses transiently is retried by the queue, and the last attempt ends the turn failed_start",
    async () => {
      const s = await scenario({}, { sandboxApi: refusing({ create: async () => Promise.reject(status(503)) }) });
      for (let n = 1; n <= 6; n++) await expect(runTurn(s.deps, s.claimed.turn, run(`trn-${n}`)), `attempt ${n}`).rejects.toThrow("the sandbox host answered 503");
      expect((await loadTurnProgress(pg.db, s.claimed.turn)).turn.life.phase).toBe("pending");
      expect(await runTurn(s.deps, s.claimed.turn, run("trn-7", true))).toEqual({ turnId: s.claimed.turn, outcome: "failed_start" });
    },
    TIMEOUT,
  );

  test(
    "a ready base snapshot the sandbox host no longer has ends the turn failed_start at once and retires the row",
    async () => {
      const group = SandboxGroupId.parse("sbg-deleted0000000000000");
      await seedReadyBaseSnapshot(pg, baseProvision().hash, group, "snp-deleted");
      const deleted = refusing({ create: async () => Promise.reject(status(400)), snapshots: { create: async () => ({}), delete: async () => {}, get: async () => Promise.reject(status(404)) } });
      const s = await scenario({ groupId: group }, { sandboxApi: deleted });
      expect(await runTurn(s.deps, s.claimed.turn, run("trn-deleted"))).toEqual({ turnId: s.claimed.turn, outcome: "failed_start" });
      expect(await readyBaseSnapshot(pg.db, baseProvision().hash, group), "retired, so the next build replaces it").toBeNull();
    },
    TIMEOUT,
  );

  test(
    "a ready base snapshot the sandbox host reports failed ends the turn failed_start at once and retires the row",
    async () => {
      const group = SandboxGroupId.parse("sbg-failedsnap0000000000");
      await seedReadyBaseSnapshot(pg, baseProvision().hash, group, "snp-failed");
      const failed = refusing({
        create: async () => Promise.reject(status(400)),
        snapshots: { create: async () => ({}), delete: async () => {}, get: async () => ({ id: "snp-failed", sandboxGroupId: group, status: "failed" }) },
      });
      const s = await scenario({ groupId: group }, { sandboxApi: failed });
      expect(await runTurn(s.deps, s.claimed.turn, run("trn-failed"))).toEqual({ turnId: s.claimed.turn, outcome: "failed_start" });
      expect(await readyBaseSnapshot(pg.db, baseProvision().hash, group), "retired, so the next build replaces it").toBeNull();
    },
    TIMEOUT,
  );

  test(
    "a turn whose newest ready base snapshot the sandbox host no longer has retires it and attaches from the next ready one",
    async () => {
      const group = SandboxGroupId.parse("sbg-fallthrough000000000");
      const older = await seedReadyBaseSnapshot(pg, baseProvision().hash, group, "snp-local");
      const newest = { snapshotId: SnapshotId.parse("snp-gonenewest") };
      await pg.db.insert(schema.baseSnapshots).values({
        id: BaseSnapshotBuildId.parse(`base_${randomUUID()}`),
        provisionHash: baseProvision().hash,
        sandboxGroupId: group,
        status: "ready",
        snapshotId: newest.snapshotId,
        finishedAt: sql`now() + interval '1 second'`,
      });
      const gone = refusing({
        create: async (input: Parameters<SandboxApi["create"]>[0]) => (input.snapshotId === newest.snapshotId ? Promise.reject(status(400)) : api.create(input)),
        snapshots: { create: async () => ({}), delete: async () => {}, get: async () => Promise.reject(status(404)) },
      });
      const s = await scenario({ groupId: group, crash: throwOnNthHit("after-attach", 1).hook }, { sandboxApi: gone });
      await expect(runTurn(s.deps, s.claimed.turn, run("trn-fallthrough"))).rejects.toBeInstanceOf(Crash);
      const attached = (await readStream(pg.db, `attempt:${s.claimed.job}#1`)).filter((e) => e.type === "sandbox.attached");
      expect(attached.map((e) => e.payload)).toMatchObject([{ snapshot_id: older.snapshotId }]);
      expect(await readyBaseSnapshot(pg.db, baseProvision().hash, group), "the newest is retired").toMatchObject({ id: older.id });
      expect(await liveSandboxes(s)).toHaveLength(1);
    },
    TIMEOUT,
  );

  test(
    "a ready base snapshot the sandbox host still reports creating stays ready, and the create error goes back to the queue to retry",
    async () => {
      const group = SandboxGroupId.parse("sbg-creatingsnap00000000");
      const { id } = await seedReadyBaseSnapshot(pg, baseProvision().hash, group, "snp-creating");
      const creating = refusing({
        create: async () => Promise.reject(status(400)),
        snapshots: { create: async () => ({}), delete: async () => {}, get: async () => ({ id: "snp-creating", sandboxGroupId: group, status: "creating" }) },
      });
      const s = await scenario({ groupId: group }, { sandboxApi: creating });
      await expect(runTurn(s.deps, s.claimed.turn, run("trn-creating"))).rejects.toThrow("still creating");
      expect((await loadTurnProgress(pg.db, s.claimed.turn)).turn.life.phase).toBe("pending");
      expect(await readyBaseSnapshot(pg.db, baseProvision().hash, group)).toMatchObject({ id, snapshotId: "snp-creating" });
      expect(await runTurn(s.deps, s.claimed.turn, run("trn-creating-last", true))).toEqual({ turnId: s.claimed.turn, outcome: "failed_start" });
      expect(await readyBaseSnapshot(pg.db, baseProvision().hash, group), "the last attempt gives up without retiring it").toMatchObject({ id });
    },
    TIMEOUT,
  );

  test(
    "a deadline stop the sandbox won't take still ends the turn stopped_deadline at the hard deadline",
    async () => {
      let now = Date.now();
      const noControl = refusing({
        upload: async (id: string, path: string, data: string | Uint8Array) => (path.includes("/control/") ? Promise.reject(status(503)) : api.upload(id, path, data)),
      });
      const s = await scenario({ clock: () => new Date(now), crash: throwOnNthHit("after-driver-start", 1).hook }, { agentDelayMs: 2_000, sandboxApi: noControl });
      await expect(runTurn(s.deps, s.claimed.turn, run("trn-first"))).rejects.toBeInstanceOf(Crash);
      now += 4 * 3_600_000;
      expect((await untilReturns(s.deps, s.claimed.turn)).result.outcome).toBe("stopped_deadline");
    },
    TIMEOUT,
  );

  test(
    "a driver.finished line the ingester rejects ends the turn failed_protocol once the follower reaches it, not at the deadline",
    async () => {
      const s = await scenario({ crash: throwOnNthHit("after-driver-start", 1).hook });
      await expect(runTurn(s.deps, s.claimed.turn, run("trn-first"))).rejects.toBeInstanceOf(Crash);
      await untilDriverFinished(s);
      writeFileSync(logOf(s), readFileSync(logOf(s), "utf8").replace(/("type":"driver\.finished".*?"stop":)"[a-z_]+"/, '$1"bogus"'));
      expect((await untilReturns({ ...s.deps, crash: noCrash }, s.claimed.turn)).result.outcome).toBe("failed_protocol");
      const lines = await readStream(pg.db, `turn:${s.claimed.turn}`);
      expect(lines.at(-1)).toMatchObject({ type: "line.rejected", payload: { type: "driver.finished" } });
    },
    TIMEOUT,
  );

  const attemptFacts = async (s: Scenario, type: string) => (await readStream(pg.db, `attempt:${s.claimed.job}#1`)).filter((e) => e.type === type);

  test(
    "a last attempt that throws after openPr started records no pr.failed, and the retry records the run it started",
    async () => {
      const s = await scenario({ crash: throwOnNthHit("after-pr-start", 1).hook });
      await expect(runTurn(s.deps, s.claimed.turn, run("trn-last", true))).rejects.toBeInstanceOf(Crash);
      expect(await attemptFacts(s, "pr.failed"), "the started openPr is not settled as failed").toEqual([]);
      expect(await runTurn(s.deps, s.claimed.turn, run("trn-retry"))).toEqual({ turnId: s.claimed.turn, outcome: "done" });
      expect((await attemptFacts(s, "pr.dispatched")).map((e) => e.payload)).toMatchObject([{ run_id: "trn-1" }]);
      expect(s.deps.tasks.starts.map((start) => start.key)).toEqual([`openPr:${s.claimed.turn}`, `openPr:${s.claimed.turn}`, `advanceJob:${s.claimed.job}:turn:${s.claimed.turn}`]);
    },
    TIMEOUT,
  );

  test.each([true, false])(
    "an openPr start the queue refuses (last attempt: %p) records pr.failed open_failed once and settles the turn instead of rerunning it",
    async (last) => {
      const s = await scenario();
      let starts = 0;
      s.deps.tasks.start = async (task) => (task === "openPr" && starts++, Promise.reject(status(400)));
      expect(await runTurn(s.deps, s.claimed.turn, run("trn-refused", last))).toEqual({ turnId: s.claimed.turn, outcome: "done" });
      expect((await attemptFacts(s, "pr.failed")).map((e) => e.payload)).toMatchObject([{ reason: "open_failed" }]);
      expect(starts).toBe(1);
    },
    TIMEOUT,
  );

  describe("a conflict turn's refresh_base", () => {
    async function conflictTurn(over: Partial<TurnDeps> = {}) {
      const from = new GitHttpRepo("refreshed", { "README.md": "hello\n" });
      const url = new URL(from.cloneUrl);
      url.username = "";
      url.password = "";
      const s = await scenario({ source: { mode: "clone", access: async () => ({ kind: "granted" }), mint: async () => ({ cloneUrl: url.toString(), token: from.token, revoke: async () => {} }) }, ...over });
      expect((await runTurn(s.deps, s.claimed.turn, run("trn-first"))).outcome).toBe("done");
      const turn = turnIdOf(s.claimed.job, s.claimed.attempt, 2);
      const cause = { kind: "conflict", head: "c".repeat(40), round: 1 } as const;
      await pg.db.transaction((tx) =>
        insertEvents(tx, attemptStream(s.claimed.job, s.claimed.attempt), [
          { type: turnRequested, source: "test", payload: { turn_id: turn, n: 2, kind: "conflict", prompt: "Merge main", model: null, cause }, idempotencyKey: `turn-requested:${turn}` },
        ]),
      );
      const key = (await loadTurnProgress(pg.db, turn)).job.key;
      const checkout = `${api.root}/workspace/${key}`;
      const originMain = () => Bun.spawnSync(["git", "-C", checkout, "rev-parse", "refs/remotes/origin/main"]).stdout.toString().trim();
      return { s, from, turn, key, checkout, originMain };
    }

    test(
      "fetches main into origin/main through root's own mirror, so the checkout's own config cannot redirect the token",
      async () => {
        const c = await conflictTurn();
        try {
          const main = c.from.commit({ "MAIN.md": "main moved\n" });
          const elsewhere = `http://127.0.0.1:9/elsewhere.git`;
          Bun.spawnSync(["git", "-C", c.checkout, "config", `url.${elsewhere}.insteadOf`, new URL(c.from.cloneUrl).origin]);
          Bun.spawnSync(["git", "-C", c.checkout, "config", "http.proxy", "http://127.0.0.1:9"]);
          expect((await runTurn(c.s.deps, c.turn, run("trn-conflict"))).outcome).toBe("done");
          expect((await loadTurnProgress(pg.db, c.turn)).turn.baseRefresh).toEqual({ sha: main });
          expect(c.originMain()).toBe(main);
          const input = StoredTurnInput.parse(JSON.parse(readFileSync(turnPaths(`${api.root}/factory`, c.turn).input, "utf8")));
          expect(input.prompt, "the prompt names the main it fetched").toContain(`origin/main is at ${main}.`);
        } finally {
          c.from.dispose();
        }
      },
      TIMEOUT,
    );

    test(
      "a token trace left by refresh_base ends the turn failed_start",
      async () => {
        const c = await conflictTurn();
        try {
          c.from.commit({ "MAIN.md": "main moved\n" });
          writeFileSync(`${api.root}/workspace/.leak-${c.key}`, `token=${c.from.token}\n`);
          expect(await runTurn(c.s.deps, c.turn, run("trn-conflict"))).toEqual({ turnId: c.turn, outcome: "failed_start" });
          expect((await loadTurnProgress(pg.db, c.turn)).turn.baseRefresh, "no base recorded").toBeNull();
          expect(existsSync(c.checkout), "the checkout that held the token is gone").toBe(false);
          expect(spawns(c.s), "the conflict turn's agent never started").toBe(1);
        } finally {
          rmSync(`${api.root}/workspace/.leak-${c.key}`, { force: true });
          c.from.dispose();
        }
      },
      TIMEOUT,
    );

    const holdingToken = (token: string) =>
      [`${api.root}/workspace`, `${api.root}/factory`].flatMap((dir) =>
        [...new Bun.Glob("**/*").scanSync({ cwd: dir, dot: true, onlyFiles: true, followSymlinks: false })].map((path) => `${dir}/${path}`).filter((path) => readFileSync(path).includes(token)),
      );

    test.each(["a symlink to a root file", "a directory"] as const)(
      "%s the agent planted at the workspace lock path neither redirects root's writes nor strands the token",
      async (planted) => {
        const c = await conflictTurn();
        const lock = `${api.root}/workspace/.${c.key}.prepare`;
        const victim = `${api.root}/victim-${c.key}`;
        try {
          const main = c.from.commit({ "MAIN.md": "main moved\n" });
          writeFileSync(victim, "root's file\n");
          if (planted === "a directory") mkdirSync(lock);
          else symlinkSync(victim, lock);
          mkdirSync(`${api.root}/workspace/.${c.key}.refresh`, { recursive: true });
          expect((await runTurn(c.s.deps, c.turn, run("trn-conflict", true))).outcome).toBe("done");
          expect(readFileSync(victim, "utf8"), "the symlink's target is untouched").toBe("root's file\n");
          expect((await loadTurnProgress(pg.db, c.turn)).turn.baseRefresh).toEqual({ sha: main });
          expect(holdingToken(c.from.token), "files holding the token").toEqual([]);
        } finally {
          rmSync(lock, { recursive: true, force: true });
          rmSync(`${api.root}/workspace/.${c.key}.refresh`, { recursive: true, force: true });
          c.from.dispose();
        }
      },
      TIMEOUT,
    );

    test(
      "a command the checkout's config starts during the agent's fetch does not run, and a child it leaves holds no lock",
      async () => {
        const c = await conflictTurn();
        const ran = `${api.root}/ran-${c.key}`;
        const spawn = `${api.root}/spawn-${c.key}.sh`;
        try {
          const main = c.from.commit({ "MAIN.md": "main moved\n" });
          writeFileSync(spawn, `#!/bin/sh\necho ran >> '${ran}'\n(perl -e 'sleep 300' ${c.key} >/dev/null 2>&1 &)\nexit 0\n`, { mode: 0o755 });
          writeFileSync(`${c.checkout}/.git/objects/info/alternates`, `${c.from.dir}/refreshed.git/objects\n`);
          Bun.spawnSync(["git", "-C", c.checkout, "config", "core.alternateRefsCommand", spawn]);
          expect((await runTurn(c.s.deps, c.turn, run("trn-conflict"))).outcome).toBe("done");
          expect((await loadTurnProgress(pg.db, c.turn)).turn.baseRefresh).toEqual({ sha: main });
          expect(existsSync(ran), "the checkout's alternateRefsCommand never ran").toBe(false);
          const lock = `${api.root}/factory/git/${c.key}.lock`;
          const tryLock = `use Fcntl ":flock"; open(my $f, ">>", $ARGV[0]) or die; exit(flock($f, LOCK_EX | LOCK_NB) ? 0 : 1)`;
          expect(Bun.spawnSync(["perl", "-e", tryLock, lock]).exitCode, "the job's lock is free").toBe(0);
        } finally {
          Bun.spawnSync(["pkill", "-f", `sleep 300.* ${c.key}`]);
          c.from.dispose();
        }
      },
      TIMEOUT,
    );

    test(
      "a fetch that fails on the last attempt ends the turn failed_start and leaves no token file behind",
      async () => {
        const c = await conflictTurn();
        try {
          c.s.deps.source = { mode: "clone", access: async () => ({ kind: "granted" }), mint: async () => ({ cloneUrl: "http://127.0.0.1:9/gone.git", token: c.from.token, revoke: async () => {} }) };
          expect(await runTurn(c.s.deps, c.turn, run("trn-conflict", true))).toEqual({ turnId: c.turn, outcome: "failed_start" });
          expect(holdingToken(c.from.token), "files holding the token").toEqual([]);
        } finally {
          c.from.dispose();
        }
      },
      TIMEOUT,
    );

    test(
      "the agent's user takes main from a bundle with auto gc off, so a checkout set to gc at once loses nothing it holds",
      async () => {
        const c = await conflictTurn();
        try {
          const main = c.from.commit({ "MAIN.md": "main moved\n" });
          const git = (...args: string[]) => Bun.spawnSync(["git", "-C", c.checkout, ...args]).stdout.toString().trim();
          for (const [key, value] of [["gc.auto", "1"], ["gc.autoDetach", "false"], ["maintenance.autoDetach", "false"], ["gc.pruneExpire", "now"]] as const) git("config", key, value);
          const dangling = Bun.spawnSync(["bash", "-c", `cd '${c.checkout}' && n=0; for i in $(seq 1 6000); do s=$(echo "loose $i" | git hash-object -w --stdin); case $s in 17*) n=$((n+1)); [ $n -ge 3 ] && { echo $s; exit 0; };; esac; done; exit 1`]).stdout.toString().trim();
          expect(dangling, "three loose objects in objects/17, past what gc --auto allows at gc.auto=1").toMatch(/^17/);
          expect((await runTurn(c.s.deps, c.turn, run("trn-conflict"))).outcome).toBe("done");
          expect(c.originMain()).toBe(main);
          expect(Bun.spawnSync(["git", "-C", c.checkout, "cat-file", "-e", dangling]).exitCode, "no gc ran in the checkout").toBe(0);
          expect(Bun.spawnSync(["git", "-C", c.checkout, "cat-file", "-e", "HEAD"]).exitCode).toBe(0);
        } finally {
          c.from.dispose();
        }
      },
      TIMEOUT,
    );

    test(
      "a run that dies after the fetch fetches again, and records the main the checkout then holds",
      async () => {
        const crash = throwOnNthHit("after-refresh-fetch", 1);
        const c = await conflictTurn({ crash: crash.hook });
        try {
          const first = c.from.commit({ "MAIN.md": "main moved\n" });
          await expect(runTurn(c.s.deps, c.turn, run("trn-conflict"))).rejects.toBeInstanceOf(Crash);
          expect(c.originMain()).toBe(first);
          const newer = c.from.commit({ "MAIN.md": "main moved again\n" });
          expect((await runTurn(c.s.deps, c.turn, run("trn-conflict"))).outcome).toBe("done");
          expect((await attemptFacts(c.s, "base.refreshed")).map((e) => e.payload)).toEqual([{ turn_id: c.turn, base_sha: newer }]);
          expect(c.originMain()).toBe(newer);
        } finally {
          c.from.dispose();
        }
      },
      TIMEOUT,
    );
  });

  test(
    "revivePr after a dispatch runTurn never recorded starts generation 2, not runTurn's key that the queue would map back to its run",
    async () => {
      const s = await scenario({ crash: throwOnNthHit("after-pr-start", 1).hook });
      await expect(runTurn(s.deps, s.claimed.turn, run("trn-last", true))).rejects.toBeInstanceOf(Crash);
      expect(await revivePr(pg.db, s.deps.tasks, s.claimed.turn)).toEqual({ dispatched: 2, runId: "trn-2" });
      expect(s.deps.tasks.starts.filter((start) => start.task === "openPr").map((start) => start.key)).toEqual([`openPr:${s.claimed.turn}`, `openPr:${s.claimed.turn}:2`]);
      expect((await attemptFacts(s, "pr.dispatched")).map((e) => e.payload)).toMatchObject([{ run_id: "trn-2", generation: 2 }]);
    },
    TIMEOUT,
  );
  describe("a job's harness and model", () => {
    const CODEX_FIXTURE = `${REPO_ROOT}packages/testing/fixtures/acp/codex-fake-login.acp.jsonl`;
    const inputOf = (turn: TurnId) => StoredTurnInput.parse(JSON.parse(readFileSync(turnPaths(`${api.root}/factory`, turn).input, "utf8")));
    const signIn = (authFile: string) => saveConnection(pg.db, LLM_KEY, "codex", { method: "subscription", authFile, signedInAt: new Date() }, actorOf("owner"));
    const codexAgent = (script: string, delayMs = 0) => ({
      FACTORY_AGENT_COMMAND: JSON.stringify(["bash", "-c", `${script}; FAKE_ACP_DELAY_MS=${delayMs} exec bun '${FAKE_ACP_AGENT}' '${CODEX_FIXTURE}'`]),
      FACTORY_AGENT_USER: "",
      FACTORY_WORKSPACE_ROOT: `${api.root}/workspace`,
      FACTORY_CREDS_ROOT: `${api.root}/factory/creds`,
    });

    test(
      "a reactor turn uses the job's model, and a turn that asks for its own model keeps it",
      async () => {
        const s = await scenario({}, { claim: { model: "claude-opus-5-5" } });
        expect((await runTurn(s.deps, s.claimed.turn, run("trn-m1"))).outcome).toBe("done");
        await settleScratchPr(s.claimed);
        const models: (string | null)[] = [inputOf(s.claimed.turn).model];
        for (const [round, model] of [null, "claude-haiku-5-5"].entries()) {
          const p = await loadTurnProgress(pg.db, s.claimed.turn);
          const reactor = { kind: "ci_fix", cause: { kind: "ci_fix", head: String(round + 1).repeat(40), round: round + 1 }, prompt: "fix the checks", model, resume: "previous" } as const;
          const requested = await pg.db.transaction((tx) => requestTurn(tx, { job: p.job, attempt: { n: p.attempt, version: p.attemptVersion } }, reactor, NO_LIMIT));
          if (requested.kind !== "requested") throw new Error(`expected requested, got ${requested.kind}`);
          await runTurn(s.deps, requested.turn, run(`trn-m-${model}`));
          await settleScratchPr({ ...s.claimed, turn: requested.turn });
          models.push(inputOf(requested.turn).model);
        }
        expect(models).toEqual(["claude-opus-5-5", "claude-opus-5-5", "claude-haiku-5-5"]);
      },
      TIMEOUT,
    );

    test(
      "a harness with no connection ends not_connected with no sandbox",
      async () => {
        await deleteConnection(pg.db, "grok");
        const s = await scenario({}, { claim: { harness: "grok" } });
        const created = api.created.length;
        expect(await runTurn(s.deps, s.claimed.turn, run("trn-nc"))).toEqual({ turnId: s.claimed.turn, outcome: "failed_not_connected" });
        expect(api.created.length - created, "no sandbox").toBe(0);
        const [job] = await pg.db.select().from(schema.jobs).where(eq(schema.jobs.id, s.claimed.job));
        expect(job).toMatchObject({ harness: "grok", stage: "failed", stageEventId: `turn_failed:${s.claimed.turn}` });
      },
      TIMEOUT,
    );

    test(
      "a Claude job with no connection and no server key ends not_connected with no sandbox, and runs once Claude is connected",
      async () => {
        await deleteConnection(pg.db, "claude");
        const llm = { baseUrl: "https://factory.test/api/llm", tokenFor: (turn: TurnId) => llmTurnToken(LLM_KEY, turn), openCallWaitMs: 0, serverKey: async () => false };
        const refused = await scenario({ llm });
        const created = api.created.length;
        expect((await runTurn(refused.deps, refused.claimed.turn, run("trn-nk"))).outcome).toBe("failed_not_connected");
        expect(api.created.length - created, "no sandbox").toBe(0);

        await saveConnection(pg.db, LLM_KEY, "claude", { method: "api_key", apiKey: "sk-ant-api03-test-000000000000" }, actorOf("owner"));
        const connected = await scenario({ llm });
        expect((await runTurn(connected.deps, connected.claimed.turn, run("trn-ck"))).outcome).toBe("done");
        await deleteConnection(pg.db, "claude");
      },
      TIMEOUT,
    );

    test(
      "the job sandbox lists the harness's hosts",
      async () => {
        await saveConnection(pg.db, LLM_KEY, "grok", { method: "api_key", apiKey: "xai-test-p4-5-0000000000" }, actorOf("owner"));
        const base = { type: "allow-list", hosts: ["factory.test", "github.com"] } as const;
        const policies: unknown[] = [];
        const counting = new Proxy(api as unknown as SandboxApi, {
          get: (target, key, receiver) => {
            const value = Reflect.get(target, key, receiver) as unknown;
            if (key !== "create" || typeof value !== "function") return typeof value === "function" ? value.bind(target) : value;
            return (input: { networkPolicy?: unknown }, ...rest: unknown[]) => {
              policies.push(input.networkPolicy);
              return (value as (...args: unknown[]) => unknown).call(target, input, ...rest);
            };
          },
        });
        const s = await scenario({ networkPolicy: base, sandboxEnv: codexAgent("true") }, { claim: { harness: "grok" }, sandboxApi: counting });
        await runTurn(s.deps, s.claimed.turn, run("trn-egress"));
        expect(policies, "the base hosts and Grok's API-key host, fixed at create").toEqual([{ type: "allow-list", rules: [{ domain: "factory.test" }, { domain: "github.com" }, { domain: "api.x.ai" }] }]);
        expect(inputOf(s.claimed.turn)).toMatchObject({ harness: "grok", auth: spentAuth({ kind: "api_key", value: "xai-test-p4-5-0000000000" }) });
      },
      TIMEOUT,
    );

    describe("Claude on a stored credential", () => {
      const TOKEN = `sk-ant-oat01-${"Rt_7-".repeat(16)}`;
      const saveToken = () => saveConnection(pg.db, LLM_KEY, "claude", { method: "subscription", oauthToken: TOKEN }, actorOf("owner"));
      const withoutClaude = async (body: () => Promise<void>) => {
        try {
          await body();
        } finally {
          await deleteConnection(pg.db, "claude");
        }
      };

      test("the job policy opens api.anthropic.com for a stored token or key, and nothing beyond the base for the server key", () =>
        withoutClaude(async () => {
          const s = await scenario({ networkPolicy: { type: "allow-list", hosts: ["github.com"] } });
          const p = await loadTurnProgress(pg.db, s.claimed.turn);
          expect(await jobPolicy(s.deps, p)).toEqual({ kind: "ready", policy: { type: "allow-list", hosts: ["github.com"] }, credential: "proxy" });
          await saveToken();
          expect(await jobPolicy(s.deps, p)).toEqual({ kind: "ready", policy: { type: "allow-list", hosts: ["github.com", "api.anthropic.com"] }, credential: "subscription" });
          await saveConnection(pg.db, LLM_KEY, "claude", { method: "api_key", apiKey: "sk-ant-api03-test-000000000000" }, actorOf("owner"));
          expect(await jobPolicy(s.deps, p)).toEqual({ kind: "ready", policy: { type: "allow-list", hosts: ["github.com", "api.anthropic.com"] }, credential: "api_key" });
        }));

      test("a token saved after the sandbox was built for the server key leaves the attempt on the server key", () =>
        withoutClaude(async () => {
          const s = await scenario();
          await saveToken();
          const p = await loadTurnProgress(pg.db, s.claimed.turn);
          const proxied = await turnCredential(s.deps, { ...p, sandbox: { state: "attached", name: "fx-a", sandboxId: SandboxId.parse("sbx-proxied"), credential: "proxy" } });
          expect(proxied).toMatchObject({ kind: "ready", source: "proxy", auth: { kind: "proxy" } });
          const direct = await turnCredential(s.deps, { ...p, sandbox: { state: "attached", name: "fx-a", sandboxId: SandboxId.parse("sbx-direct"), credential: "api_key" } });
          expect(direct, "a token and a key reach the same host").toMatchObject({ kind: "ready", source: "subscription", auth: { kind: "oauth_token", value: TOKEN } });
        }));

      test(
        "a subscription turn hands the agent the token, records its credential, and is not metered",
        () =>
          withoutClaude(async () => {
            await saveToken();
            const s = await scenario({ networkPolicy: { type: "allow-list", hosts: ["factory.test"] } });
            expect((await runTurn(s.deps, s.claimed.turn, run("trn-sub"))).outcome).toBe("done");
            expect(inputOf(s.claimed.turn)).toMatchObject({ harness: "claude", auth: spentAuth({ kind: "oauth_token", value: TOKEN }) });
            const facts = await readStream(pg.db, attemptStream(s.claimed.job, s.claimed.attempt));
            expect(facts.find((e) => e.type === "sandbox.attached")?.payload).toMatchObject({ credential: "subscription" });
            expect(facts.find((e) => e.type === "turn.started")?.payload).toMatchObject({ credential: "subscription" });
            expect(facts.find((e) => e.type === "turn.ended")?.payload).toMatchObject({ outcome: "done", cost_usd: null });
            const [turn] = await pg.db.select().from(schema.turns).where(eq(schema.turns.id, s.claimed.turn));
            expect(turn).toMatchObject({ credential: "subscription", costUsd: null });
          }),
        TIMEOUT,
      );
    });

    test(
      "write-back re-seals a changed login file and skips it when the row changed meanwhile",
      async () => {
        const refreshed = `${api.root}/refreshed-${randomUUID()}.json`;
        writeFileSync(refreshed, JSON.stringify({ tokens: { refresh_token: `rt-refreshed-${randomUUID()}` } }));
        const agent = codexAgent(`cp '${refreshed}' "$CODEX_HOME/auth.json"`);

        await signIn(JSON.stringify({ tokens: { refresh_token: "rt-original-000000000000" } }));
        const s = await scenario({ sandboxEnv: agent }, { claim: { harness: "codex" } });
        expect((await runTurn(s.deps, s.claimed.turn, run("trn-wb"))).outcome).toBe("failed_start");
        expect(inputOf(s.claimed.turn).auth).toEqual(spentAuth({ kind: "file", text: JSON.stringify({ tokens: { refresh_token: "rt-original-000000000000" } }) }));
        expect((await unsealConnection(pg.db, LLM_KEY, "codex"))?.secret, "the refreshed file is sealed back").toEqual({ method: "subscription", authFile: readFileSync(refreshed, "utf8") });

        await signIn(JSON.stringify({ tokens: { refresh_token: "rt-before-resign-00000000" } }));
        const newer = JSON.stringify({ tokens: { refresh_token: "rt-newer-sign-in-0000000" } });
        const resign: CrashHook = async (at) => {
          if (at === "after-finished-ingested") await signIn(newer);
        };
        const raced = await scenario({ sandboxEnv: agent, crash: resign }, { claim: { harness: "codex" } });
        expect((await runTurn(raced.deps, raced.claimed.turn, run("trn-wb-raced"))).outcome).toBe("failed_start");
        expect((await unsealConnection(pg.db, LLM_KEY, "codex"))?.secret, "a newer sign-in is kept").toEqual({ method: "subscription", authFile: newer });
      },
      TIMEOUT,
    );

    test(
      "a turn that ends lost while the sandbox is attached still seals the refreshed login file back",
      async () => {
        const refreshed = `${api.root}/refreshed-${randomUUID()}.json`;
        const copied = `${refreshed}.copied`;
        writeFileSync(refreshed, JSON.stringify({ tokens: { refresh_token: `rt-refreshed-${randomUUID()}` } }));
        await signIn(JSON.stringify({ tokens: { refresh_token: "rt-original-lost-00000000" } }));
        let killed = false;
        const killDriver: CrashHook = async (at) => {
          if (at !== "ingest-after-commit" || killed) return;
          killed = true;
          while (!existsSync(copied)) await Bun.sleep(10);
          const owner = JSON.parse(readFileSync(`${api.root}/factory/turns/${s.claimed.turn}/owner.json`, "utf8")) as { pid: number };
          process.kill(owner.pid, "SIGKILL");
        };
        const s = await scenario({ sandboxEnv: codexAgent(`cp '${refreshed}' "$CODEX_HOME/auth.json" && touch '${copied}'`, 1000), crash: killDriver }, { claim: { harness: "codex" } });
        expect(await runTurn(s.deps, s.claimed.turn, run("trn-wb-lost"))).toEqual({ turnId: s.claimed.turn, outcome: "failed_lost" });
        expect(killed).toBe(true);
        expect((await unsealConnection(pg.db, LLM_KEY, "codex"))?.secret, "the refreshed file is sealed back").toEqual({ method: "subscription", authFile: readFileSync(refreshed, "utf8") });
      },
      TIMEOUT,
    );
  });
});
