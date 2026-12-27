import { actorOf, AttemptNumber, attemptBranch, DEFAULT_REPO_POLICY, type HarnessId, type JobId, RECIPE_PATH, RepoFullName, reportMoveId, type RunStatus, SandboxGroupId, type ScreenshotClaim, ScreenshotName, type TaskName, type TaskStarter, type TurnId } from "@factory/core";
import { append, appendTurnLines, claimJob, saveConnection, seedRepo, unsealConnection, createDatabase, type Database, insertEvents, llmTurnToken, loadPrHandoff, moveStage, readStream, revivePr, schema, sealingKeysFrom, setRepoPolicy, turnHead, turnIdOf, unsealRepoSecrets } from "@factory/db";
import { PR_FAILURE_TEXT, type PrEvidence, type StageReport, turnDispatched, turnRequested } from "@factory/events";
import { migrate } from "@factory/db/migrate";
import { type DriverBundle, loadDriverBundle } from "@factory/driver/host";
import { gitHubApp, prReader, pullRequests, type ScreenshotEvidence } from "@factory/github";
import { baseProvision, type SandboxApi, SandboxClient } from "@factory/sandbox";
import { describeDb, FAKE_ACP_AGENT, pngWithIdat, FakeGitHub, freshDatabase, GitHttpRepo, LocalSandboxApi, type TestDatabase, NO_LIMIT, started } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import type { z } from "zod";
import { auditTurn } from "../ops/audit";
import type { TurnDeps } from "../turn/deps";
import { noCrash } from "../turn/crash";

const attempt = { runId: "trn-pr", last: false };
const credentialFree = (cloneUrl: string) => {
  const url = new URL(cloneUrl);
  url.username = "";
  url.password = "";
  return url.toString();
};
import { runTurn } from "../turn/run-turn";
import { connectionStore, jobPrSecrets, prSecrets } from "../services";
import { openPr, OpenPrInput, PR_CRASH_POINTS, type PrCrashPoint, type PrDeps } from "./open-pr";
import { seedReadyBaseSnapshot } from "../dev/seed-base-snapshot";

const _evidenceFitsPrOpened = (evidence: ScreenshotEvidence): z.input<typeof PrEvidence> => evidence;

const LLM_KEY = sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: "k".repeat(32) });

const REPO_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const FIXTURE = `${REPO_ROOT}packages/testing/fixtures/acp/claude-0.110.1-turn.acp.jsonl`;
const CODEX_FIXTURE = `${REPO_ROOT}packages/testing/fixtures/acp/codex-fake-login.acp.jsonl`;
const GROUP = SandboxGroupId.parse("sbg-local000000000000000");
const REPO = RepoFullName.parse("ski043/marshal-factory-demo");
const FILES = { "README.md": "hello\n", "src/app.ts": "export {};\n" };
const TIMEOUT = 60_000;

class Crash extends Error {
  override readonly name = "Crash";
}

describeDb("openPr against Postgres, a local sandbox, the real driver and a fake GitHub", () => {
  let database: TestDatabase;
  let pg: Database;
  let api: LocalSandboxApi;
  let bundle: DriverBundle;
  let origin: GitHttpRepo;

  beforeAll(async () => {
    const dist = `${process.env.TMPDIR ?? "/tmp"}/open-pr-dist-${process.pid}`;
    const build = Bun.spawnSync(["bun", `${REPO_ROOT}packages/driver/scripts/build.ts`, dist], { stderr: "pipe" });
    if (build.exitCode !== 0) throw new Error(build.stderr.toString());
    bundle = loadDriverBundle(dist);
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 8);
    await seedRepo(pg.db, RepoFullName.parse("ski043/marshal-factory-demo"));
    api = new LocalSandboxApi();
    mkdirSync(`${api.root}/workspace`, { recursive: true });
    origin = new GitHttpRepo("marshal-factory-demo", FILES);
    await seedReadyBaseSnapshot(pg, baseProvision().hash, GROUP, "snp-local");
  });
  afterAll(async () => {
    api?.dispose();
    origin?.dispose();
    await pg?.end();
    await database?.drop();
  });

  async function openPrInputAfterTurn(edit: string | readonly string[], github = seededGitHub(), task = "Say hello louder", from = origin, { harness = "claude", fixture = FIXTURE, source = "dashboard" }: { harness?: HarnessId; fixture?: string; source?: "dashboard" | "onboarding" } = {}) {
    const edits = typeof edit === "string" ? [edit] : edit;
    const counter = `${api.root}/turns-${randomUUID()}`;
    const byTurn = `n=$(cat '${counter}' 2>/dev/null || echo 0); echo $((n + 1)) > '${counter}'; case $n in ${edits.map((e, i) => `${i}) ${e};;`).join(" ")} esac`;
    const starts: unknown[][] = [];
    const tasks: TaskStarter = {
      async start(task, args) {
        if (task !== "openPr") return { runId: `trn-${task}` };
        starts.push(args);
        return { runId: `trn-pr-${starts.length}` };
      },
      status: async (): Promise<RunStatus> => "running",
      cancel: async () => "canceled" as const,
    };
    const sandboxes = new SandboxClient(api as unknown as SandboxApi, { pollMs: 10 });
    const deps: TurnDeps = {
      db: pg.db,
      sandboxes,
      groupId: GROUP,
      provisionHash: baseProvision().hash,
      tasks,
      maxRunning: NO_LIMIT,
      networkPolicy: { type: "allow-all" },
      sandboxEnv: {
        FACTORY_AGENT_COMMAND: JSON.stringify(["bash", "-c", `${byTurn}; exec bun '${FAKE_ACP_AGENT}' '${fixture}'`]),
        FACTORY_AGENT_USER: "",
        FACTORY_WORKSPACE_ROOT: `${api.root}/workspace`,
        FACTORY_CREDS_ROOT: `${api.root}/factory/creds`,
      },
      llm: { baseUrl: "https://factory.test/api/llm", tokenFor: (turn) => llmTurnToken(LLM_KEY, turn), openCallWaitMs: 0, serverKey: async () => true },
      connections: connectionStore(pg.db, LLM_KEY),
      repoSecrets: (repo) => unsealRepoSecrets(pg.db, LLM_KEY, repo),
      driver: { bundle, root: `${api.root}/factory`, credsRoot: `${api.root}/factory/creds` },
      workspace: { rootInSandbox: `${api.root}/workspace`, user: null },
      source: { mode: "clone", access: async () => ({ kind: "granted" }), mint: async () => ({ cloneUrl: credentialFree(from.cloneUrl), token: from.token, revoke: async () => {} }) },
      crash: noCrash,
      clock: () => new Date(),
      timings: { segmentMs: 30_000, reattachDelayMs: () => 10, batchLines: 50, batchMs: 20, setupMs: 60_000 },
      log: () => {},
    };
    const claimed = await claimJob(pg.db, { source, externalId: randomUUID(), task, repo: REPO, claimedBy: "test", harness }, NO_LIMIT).then(started);
    const { outcome } = await runTurn(deps, claimed.turn, { runId: "trn-turn", last: false });
    expect(outcome).toBe(harness === "claude" ? "done" : "failed_start");
    const input = harness === "claude" ? OpenPrInput.parse(starts[0]?.[0]) : { job: claimed.job, attempt: claimed.attempt, turn_id: claimed.turn, request_seq: null };
    const prDeps = (crash: PrDeps["crash"] = () => {}, fetchFn = github.fetch, sandboxClient = sandboxes): PrDeps => ({
      db: pg.db,
      tasks: deps.tasks,
      sandboxes: sandboxClient,
      driver: deps.driver,
      pullRequests: async () => pullRequests(gitHubApp({ appId: github.appId, privateKey: github.privateKey }, { fetch: fetchFn }), fetchFn),
      prReader: async () => prReader({ appId: github.appId, privateKey: github.privateKey }, fetchFn),
      crash,
      log: () => {},
    });
    const [row] = await pg.db.select({ key: schema.jobs.key }).from(schema.jobs).where(eq(schema.jobs.id, claimed.job));
    const nextTurn = async (n: number, conflictAt: string | null = null) => {
      const turn = turnIdOf(claimed.job, claimed.attempt, n);
      const request = conflictAt === null ? { kind: "answer" as const } : { kind: "conflict" as const, cause: { kind: "conflict" as const, head: conflictAt, round: 1 } };
      await pg.db.transaction((tx) =>
        insertEvents(tx, `attempt:${claimed.job}#1`, [{ type: turnRequested, source: "test", payload: { turn_id: turn, n, prompt: "Go on", model: null, ...request }, idempotencyKey: `turn-requested:${turn}` }]),
      );
      expect((await runTurn(deps, turn, { runId: `trn-turn-${n}`, last: false })).outcome).toBe("done");
      return OpenPrInput.parse(starts.at(-1)?.[0]);
    };
    return { claimed, key: row!.key, input, github, prDeps, nextTurn, tasks, starts };
  }

  async function requestPr(claimed: { job: JobId; turn: TurnId }, title: string, body: string, screenshots?: ScreenshotClaim[]) {
    const seq = (await turnHead(pg.db, claimed.turn)) + 1;
    const payload = screenshots ? { title, body, screenshots } : { title, body };
    await pg.db.transaction((tx) => appendTurnLines(tx, { job: claimed.job, turn: claimed.turn }, [{ kind: "event", seq, event: { type: "pr.requested", payload } }]));
    return seq;
  }

  const CLAIMS: ScreenshotClaim[] = [
    { file: ScreenshotName.parse("home.png"), caption: "Home page after the change" },
    { file: ScreenshotName.parse("gone.png"), caption: "Never saved" },
  ];

  async function saveHomePngAndRequestPr(claimed: { job: JobId; turn: TurnId }) {
    const dir = `${api.root}/workspace/.screenshots/${claimed.turn}`;
    expect(existsSync(dir), "the driver prepared the turn's screenshot directory").toBe(true);
    writeFileSync(`${dir}/home.png`, pngWithIdat());
    return requestPr(claimed, "Say hello louder", "Look at the page.", CLAIMS);
  }

  const evidenceRefs = (github: FakeGitHub, turn: TurnId) =>
    [...github.refs.keys()].filter((key) => key.startsWith(`${REPO}#refs/factory/evidence/${turn}/`)).map((key) => key.slice(`${REPO}#`.length));

  async function reportStage(claimed: { job: JobId; turn: TurnId }, key: string, report: StageReport) {
    const seq = (await turnHead(pg.db, claimed.turn)) + 1;
    await pg.db.transaction(async (tx) => {
      const [row] = await appendTurnLines(tx, { job: claimed.job, turn: claimed.turn }, [{ kind: "event", seq, event: { type: "stage.reported", payload: report } }]);
      await moveStage(tx, claimed.job, { stage: report.stage, at: row!.createdAt, eventId: reportMoveId(claimed.turn, seq), branch: attemptBranch(key, AttemptNumber.parse(1)) });
    });
  }

  function seededGitHub(installed = true, from = origin) {
    const github = new FakeGitHub();
    github.seedRepo(REPO, FILES, installed ? 1 : null, from.head);
    return github;
  }

  const facts = async (job: string, type: string) => (await readStream(pg.db, `attempt:${job}#1`)).filter((e) => e.type === type);
  const jobRow = async (job: string) => (await pg.db.select().from(schema.jobs).where(eq(schema.jobs.id, job)))[0];
  const commitsMade = (github: FakeGitHub) => github.writes().filter((call) => call.method === "POST" && call.path.endsWith("/git/commits")).length;

  test(
    "a done turn with changes opens one PR from factory/<key> against main with the agent's title, and moves the job to pr",
    async () => {
      const { claimed, key, input, github, prDeps } = await openPrInputAfterTurn("printf 'HELLO\\n' > README.md; rm src/app.ts; printf 'new\\n' > NOTES.md");
      const result = await openPr(prDeps(), input, attempt);
      expect(result).toMatchObject({ kind: "opened", number: 1, url: `https://github.com/${REPO}/pull/1` });
      if (result.kind !== "opened") throw new Error("expected a PR");
      const [pull] = github.pulls;
      expect(github.pulls).toHaveLength(1);
      expect(pull).toMatchObject({ head: `factory/${key}`, base: "main", title: 'Add hello.txt containing "hi"' });
      expect(github.commits.get(result.headSha)?.parents).toEqual([origin.head]);
      expect(github.filesAt(result.headSha)).toEqual({ "NOTES.md": { mode: "100644", content: "new\n" }, "README.md": { mode: "100644", content: "HELLO\n" } });
      expect(await facts(claimed.job, "pr.opened")).toHaveLength(1);
      expect((await jobRow(claimed.job))?.stage).toBe("pr");
      expect(await auditTurn(prDeps(), claimed.turn)).toMatchObject({ failures: [], jobStage: "pr", reports: [{ stage: "implementing" }, { stage: "verifying" }] });

      const writes = github.writes().length;
      expect(await openPr(prDeps(), input, attempt)).toEqual({ kind: "already", settled: { kind: "opened", number: 1, url: result.url, headSha: result.headSha } });
      expect(github.writes().length, "a repeat writes nothing to GitHub").toBe(writes);
    },
    TIMEOUT,
  );

  test.each([...PR_CRASH_POINTS])(
    "a run that dies %s converges to one commit, one PR and one pr.opened",
    async (point) => {
      const { claimed, input, github, prDeps } = await openPrInputAfterTurn("printf 'HELLO\\n' > README.md");
      let fired = false;
      const crash = (at: PrCrashPoint) => {
        if (at !== point || fired) return;
        fired = true;
        throw new Crash(point);
      };
      await expect(openPr(prDeps(crash), input, attempt)).rejects.toBeInstanceOf(Crash);
      expect((await openPr(prDeps(crash), input, attempt)).kind).toBe("opened");
      expect(await openPr(prDeps(crash), input, attempt)).toMatchObject({ kind: "already" });
      expect(commitsMade(github), "one commit").toBe(1);
      expect(github.pulls, "one PR").toHaveLength(1);
      expect(await facts(claimed.job, "pr.opened"), "one pr.opened").toHaveLength(1);
    },
    TIMEOUT,
  );

  test(
    "a request with screenshots stores them under the turn's evidence ref, shows them in the new PR's body and records them on pr.opened",
    async () => {
      const { claimed, input, github, prDeps } = await openPrInputAfterTurn("printf 'HELLO\\n' > README.md");
      const seq = await saveHomePngAndRequestPr(claimed);

      const result = await openPr(prDeps(), { ...input, request_seq: seq }, attempt);

      if (result.kind !== "opened") throw new Error(`expected a PR, got ${JSON.stringify(result)}`);
      const [ref, ...others] = evidenceRefs(github, claimed.turn);
      expect(others, "one evidence ref").toEqual([]);
      const commit = github.refs.get(`${REPO}#${ref}`) ?? "";
      expect(ref, "the ref names its commit").toBe(`refs/factory/evidence/${claimed.turn}/${commit}`);
      expect(Object.keys(github.filesAt(commit)), "the evidence commit holds the stored shot").toEqual(["1.png"]);
      expect(github.filesAt(result.headSha), "the PR branch holds no screenshot").not.toHaveProperty("1.png");
      expect(github.pulls[0]?.body).toStartWith(`### Screenshots\n\n![Home page after the change](https://github.com/${REPO}/blob/${commit}/1.png?raw=true)`);
      expect(github.pulls[0]?.body).toContain("Look at the page.");
      expect((await facts(claimed.job, "pr.opened")).map((e) => (e.payload as { evidence?: unknown }).evidence)).toEqual([
        {
          ref,
          commit_sha: commit,
          shots: [{ file: "home.png", caption: "Home page after the change", blob_sha: expect.any(String), sha256: expect.any(String), bytes: expect.any(Number), width: 1, height: 1 }],
          rejected: [{ file: "gone.png", reason: "missing" }],
        },
      ]);
    },
    TIMEOUT,
  );

  test.each(["after-screenshots", "after-push", "store-error"] as const)(
    "a run with screenshots that dies %s converges on the retry: one evidence ref, one PR with the body it opened with, one pr.opened",
    async (point) => {
      const { claimed, input, github, prDeps } = await openPrInputAfterTurn("printf 'HELLO\\n' > README.md");
      const seq = await saveHomePngAndRequestPr(claimed);
      let fired = false;
      const crash = (at: PrCrashPoint) => {
        if (at !== point || fired) return;
        fired = true;
        throw new Crash(point);
      };
      if (point === "store-error") github.nonBranchRefWriteFailures.push(500);
      const run = { ...input, request_seq: seq };
      const first = expect(openPr(prDeps(crash), run, attempt)).rejects;
      await (point === "store-error" ? first.toThrow("returned 500") : first.toBeInstanceOf(Crash));
      if (point !== "after-push") expect(github.pulls, "no PR before the screenshots are stored").toHaveLength(0);
      const storedBeforeRetry = evidenceRefs(github, claimed.turn);
      const bodyBeforeRetry = github.pulls[0]?.body;

      expect((await openPr(prDeps(crash), run, attempt)).kind).toBe("opened");

      const refs = evidenceRefs(github, claimed.turn);
      expect(refs, "one evidence ref").toHaveLength(1);
      if (point === "after-push") {
        expect(refs, "the retry rebuilt the same evidence commit").toEqual(storedBeforeRetry);
        expect(github.pulls[0]?.body, "the retry left the PR body alone").toBe(bodyBeforeRetry);
      }
      expect(github.pulls, "one PR").toHaveLength(1);
      expect(github.pulls[0]?.body.match(/### Screenshots/g), "one screenshot section").toHaveLength(1);
      expect((await facts(claimed.job, "pr.opened")).map((e) => (e.payload as { evidence?: { ref: string } }).evidence?.ref), "one pr.opened").toEqual(refs);
    },
    TIMEOUT,
  );

  test(
    "a request without screenshots reads none, stores none and records no evidence",
    async () => {
      const { claimed, input, github, prDeps } = await openPrInputAfterTurn("printf 'HELLO\\n' > README.md");

      expect(await openPr(prDeps(), input, attempt)).toMatchObject({ kind: "opened" });

      expect(existsSync(`${api.root}/factory/turns/${claimed.turn}/screenshots.json`), "driver.mjs screenshots never ran").toBe(false);
      expect([...github.refs.keys()].some((key) => key.includes("#refs/factory/"))).toBe(false);
      expect(github.pulls[0]?.body).not.toContain("### Screenshots");
      expect((await facts(claimed.job, "pr.opened")).map((e) => e.payload)).toEqual([expect.not.objectContaining({ evidence: expect.anything() })]);
    },
    TIMEOUT,
  );

  test(
    "a screenshot read that fails retries while attempts remain, and on the last attempt the PR opens with every claim unreadable",
    async () => {
      const { claimed, input, github, prDeps } = await openPrInputAfterTurn("printf 'HELLO\\n' > README.md");
      const seq = await saveHomePngAndRequestPr(claimed);
      const failing = new (class extends SandboxClient {
        override execOrThrow(...args: Parameters<SandboxClient["execOrThrow"]>) {
          return /\bscreenshots\b/.test(args[1]) ? Promise.reject(new Error("exec failed: connection reset")) : super.execOrThrow(...args);
        }
      })(api as unknown as SandboxApi, { pollMs: 10 });

      await expect(openPr(prDeps(undefined, github.fetch, failing), { ...input, request_seq: seq }, attempt)).rejects.toThrow("no screenshots");
      expect(github.pulls, "no PR before the last attempt").toHaveLength(0);

      expect(await openPr(prDeps(undefined, github.fetch, failing), { ...input, request_seq: seq }, { ...attempt, last: true })).toMatchObject({ kind: "opened" });

      expect([...github.refs.keys()].some((key) => key.includes("#refs/factory/"))).toBe(false);
      expect(github.pulls[0]?.body).not.toContain("### Screenshots");
      expect((await facts(claimed.job, "pr.opened")).map((e) => (e.payload as { evidence?: unknown }).evidence)).toEqual([
        { ref: null, commit_sha: null, shots: [], rejected: CLAIMS.map(({ file }) => ({ file, reason: "unreadable" })) },
      ]);
    },
    TIMEOUT,
  );

  test(
    "a run whose PR create fails after the push converges on the retry: the App's own head is adopted, one commit, one PR, one pr.opened",
    async () => {
      const { claimed, input, github, prDeps } = await openPrInputAfterTurn("printf 'HELLO\\n' > README.md");
      let refused = false;
      const refuseFirstPr: typeof github.fetch = async (url, init) => {
        if (init.method !== "POST" || !url.endsWith("/pulls") || refused) return github.fetch(url, init);
        refused = true;
        return Response.json({ message: "Validation Failed", errors: [{ resource: "PullRequest", code: "custom", message: "refused once" }] }, { status: 422 });
      };
      await expect(openPr(prDeps(undefined, refuseFirstPr), input, attempt)).rejects.toThrow("refused once");
      expect(commitsMade(github)).toBe(1);

      expect(await openPr(prDeps(undefined, refuseFirstPr), input, attempt)).toMatchObject({ kind: "opened", number: 1 });
      expect(commitsMade(github), "one commit").toBe(1);
      expect(github.pulls, "one PR").toHaveLength(1);
      expect(await facts(claimed.job, "pr.opened"), "one pr.opened").toHaveLength(1);
      expect(await facts(claimed.job, "pr.failed")).toEqual([]);
      expect((await jobRow(claimed.job))?.stage).toBe("pr");
    },
    TIMEOUT,
  );

  test.each(["merged", "closed"] as const)(
    "a follow-up turn whose PR was %s records pr_gone and pushes nothing",
    async (gone) => {
      const { claimed, input, github, prDeps, nextTurn } = await openPrInputAfterTurn(["printf 'HELLO\\n' > README.md", "printf 'more\\n' > NOTES.md"]);
      expect(await openPr(prDeps(), input, attempt)).toMatchObject({ kind: "opened", number: 1 });
      if (gone === "merged") github.mergePull(1, "jan");
      else github.closePull(1);
      const head = github.refs.get(`${REPO}#${github.pull(1).head}`);
      const writes = github.writes().length;

      const second = await nextTurn(2);
      const stage = (await jobRow(claimed.job))?.stage;
      expect(await openPr(prDeps(), second, attempt)).toEqual({ kind: "failed", reason: "pr_gone", detail: `PR #1 is ${gone} on GitHub` });
      expect(github.writes().length, "nothing pushed and no second PR").toBe(writes);
      expect(github.refs.get(`${REPO}#${github.pull(1).head}`)).toBe(head);
      expect(github.pulls).toHaveLength(1);
      expect((await facts(claimed.job, "pr.failed")).map((e) => e.payload)).toEqual([{ turn_id: second.turn_id, reason: "pr_gone", detail: `PR #1 is ${gone} on GitHub` }]);
      const row = await jobRow(claimed.job);
      expect([row?.stage, row?.question], "pr_gone moves no stage and asks nothing").toEqual([stage, null]);
    },
    TIMEOUT,
  );

  test(
    "a turn whose openPr died after its push leaves that head recorded, so the next turn's PR fast-forwards it instead of failing head_unknown",
    async () => {
      const { claimed, key, input, github, prDeps, nextTurn } = await openPrInputAfterTurn(["printf 'HELLO\\n' > README.md", "printf 'more\\n' > NOTES.md"]);
      const failPulls: typeof github.fetch = async (url, init) =>
        init.method === "POST" && url.endsWith("/pulls") ? Response.json({ message: "Server Error" }, { status: 500 }) : github.fetch(url, init);
      await expect(openPr(prDeps(undefined, failPulls), input, attempt)).rejects.toThrow("500");
      const pushed = github.refs.get(`${REPO}#factory/${key}`) ?? "";
      expect((await facts(claimed.job, "pr.pushing")).map((e) => e.payload)).toEqual([{ turn_id: claimed.turn, head_sha: pushed, base_sha: github.commits.get(pushed)?.parents[0] }]);

      const second = await nextTurn(2);
      const result = await openPr(prDeps(), second, attempt);
      expect(result).toMatchObject({ kind: "opened", number: 1 });
      if (result.kind !== "opened") throw new Error("expected a PR");
      expect(github.commits.get(result.headSha)?.parents).toEqual([pushed]);
      expect(await facts(claimed.job, "pr.failed")).toEqual([]);
    },
    TIMEOUT,
  );

  test(
    "a requested title with line breaks becomes one line, so it can't write the commit's trailers",
    async () => {
      const { claimed, input, github, prDeps } = await openPrInputAfterTurn("printf 'HELLO\\n' > README.md");
      const seq = await requestPr(claimed, "Say hello\n\nCo-authored-by: Someone <someone@example.com>", "body");
      expect(await openPr(prDeps(), { ...input, request_seq: seq }, attempt)).toMatchObject({ kind: "opened" });
      expect(github.pulls[0]?.title).toBe("Say hello Co-authored-by: Someone <someone@example.com>");
    },
    TIMEOUT,
  );

  test(
    "a done turn that changed nothing opens nothing, records pr.failed no_changes and moves the job to waiting",
    async () => {
      const { claimed, input, github, prDeps } = await openPrInputAfterTurn("true");
      expect(await openPr(prDeps(), input, attempt)).toEqual({ kind: "empty" });
      expect(github.calls).toEqual([]);
      expect(await facts(claimed.job, "pr.opened")).toEqual([]);
      expect((await facts(claimed.job, "pr.failed")).map((e) => (e.payload as { reason: string }).reason)).toEqual(["no_changes"]);
      expect(await jobRow(claimed.job)).toMatchObject({ stage: "waiting", stageEventId: `pr_result:waiting:${claimed.turn}` });
    },
    TIMEOUT,
  );

  test(
    "a turn that reported waiting and still left changes opens its PR and ends at pr",
    async () => {
      const { claimed, key, input, prDeps } = await openPrInputAfterTurn("printf 'HELLO\\n' > README.md");
      await reportStage(claimed, key, { stage: "waiting", summary: "asked", question: { text: "Loud or quiet?", options: ["loud", "quiet"] } });
      expect((await jobRow(claimed.job))?.stage).toBe("waiting");
      expect(await openPr(prDeps(), input, attempt)).toMatchObject({ kind: "opened" });
      expect(await jobRow(claimed.job)).toMatchObject({ stage: "pr", stageEventId: `pr_result:pr:${claimed.turn}` });
      expect(await facts(claimed.job, "job.stage_refused")).toEqual([]);
    },
    TIMEOUT,
  );

  test(
    "a job at pr whose later turn reverts every change and reports pr ends at waiting",
    async () => {
      const { claimed, key, input, github, prDeps, nextTurn } = await openPrInputAfterTurn(["printf 'HELLO\\n' > README.md", "git checkout -q -- README.md"]);
      expect(await openPr(prDeps(), input, attempt)).toMatchObject({ kind: "opened" });
      expect((await jobRow(claimed.job))?.stage).toBe("pr");

      const second = await nextTurn(2);
      await reportStage({ job: claimed.job, turn: second.turn_id }, key, { stage: "pr", summary: "reverted" });
      expect((await jobRow(claimed.job))?.stage).toBe("pr");
      expect(await openPr(prDeps(), second, attempt)).toEqual({ kind: "empty" });
      expect(await jobRow(claimed.job)).toMatchObject({ stage: "waiting", stageEventId: `pr_result:waiting:${second.turn_id}` });
      expect(github.pulls).toHaveLength(1);
      expect(await facts(claimed.job, "job.stage_refused")).toEqual([]);
    },
    TIMEOUT,
  );

  test(
    "a branch a human pushed to is refused: pr.failed head_unknown, nothing written, the job waits",
    async () => {
      const { claimed, key, input, github, prDeps } = await openPrInputAfterTurn("printf 'mine\\n' > README.md");
      const human = github.pushAsHuman(REPO, `factory/${key}`, { "README.md": "a reviewer's fix\n" });
      expect(await openPr(prDeps(), input, attempt)).toMatchObject({ kind: "failed", reason: "head_unknown" });
      expect(github.refs.get(`${REPO}#factory/${key}`)).toBe(human);
      expect(github.pulls).toEqual([]);
      expect((await facts(claimed.job, "pr.failed")).map((e) => (e.payload as { reason: string }).reason)).toEqual(["head_unknown"]);
      expect((await jobRow(claimed.job))?.stage).toBe("waiting");
    },
    TIMEOUT,
  );

  test(
    "a turn that writes its model token into the change set or the PR text is refused before GitHub is called, without the token in the detail",
    async () => {
      const { claimed, input, github, prDeps } = await openPrInputAfterTurn(`printf 'HELLO\\n' > README.md; printf 'token=%s\\n' "$ANTHROPIC_AUTH_TOKEN" > leak.txt`);
      const token = llmTurnToken(LLM_KEY, claimed.turn);
      const scanned: PrDeps = { ...prDeps(), pullRequests: async (turn) => pullRequests(gitHubApp({ appId: github.appId, privateKey: github.privateKey }, { fetch: github.fetch }), github.fetch, { secrets: prSecrets(LLM_KEY, turn) }) };
      const outcome = await openPr(scanned, input, attempt);
      expect(outcome).toEqual({ kind: "failed", reason: "secret_in_changes", detail: "ANTHROPIC_AUTH_TOKEN appears in leak.txt; a turn's model token appears in leak.txt" });
      expect(JSON.stringify(await facts(claimed.job, "pr.failed"))).not.toContain(token);
      expect(github.calls).toEqual([]);
    },
    TIMEOUT,
  );

  test(
    "a login file a turn held is scanned for after the write-back sealed a refreshed one",
    async () => {
      const held = JSON.stringify({ tokens: { access_token: `at-held-${randomUUID()}`, refresh_token: `rt-held-${randomUUID()}` } });
      const refreshed = `${api.root}/refreshed-${randomUUID()}.json`;
      writeFileSync(refreshed, JSON.stringify({ tokens: { access_token: `at-new-${randomUUID()}`, refresh_token: `rt-new-${randomUUID()}` } }));
      await saveConnection(pg.db, LLM_KEY, "codex", { method: "subscription", authFile: held, signedInAt: new Date() }, actorOf("owner"));
      const accessToken = (JSON.parse(held) as { tokens: { access_token: string } }).tokens.access_token;
      const edit = `printf 'HELLO\\n' > README.md; printf 'token=%s\\n' '${accessToken}' > leak.txt; cp '${refreshed}' "$CODEX_HOME/auth.json"`;
      const { claimed, input, github, prDeps } = await openPrInputAfterTurn(edit, seededGitHub(), "Say hello louder", origin, { harness: "codex", fixture: CODEX_FIXTURE });
      expect((await unsealConnection(pg.db, LLM_KEY, "codex"))?.secret, "the write-back replaced the row").toEqual({ method: "subscription", authFile: readFileSync(refreshed, "utf8") });
      const scanned: PrDeps = { ...prDeps(), pullRequests: async (turn, handed) => pullRequests(gitHubApp({ appId: github.appId, privateKey: github.privateKey }, { fetch: github.fetch }), github.fetch, { secrets: await jobPrSecrets(pg.db, LLM_KEY, turn, handed) }) };
      expect(await openPr(scanned, input, attempt)).toEqual({ kind: "failed", reason: "secret_in_changes", detail: "the Codex credential appears in leak.txt" });
      expect(JSON.stringify(await facts(claimed.job, "pr.failed"))).not.toContain(accessToken);
      expect(github.calls).toEqual([]);
    },
    TIMEOUT,
  );

  test(
    "a PR body carrying the turn's model token is refused",
    async () => {
      const { claimed, input, github, prDeps } = await openPrInputAfterTurn("printf 'HELLO\\n' > README.md");
      const seq = await requestPr(claimed, "Say hello louder", `debug: ${llmTurnToken(LLM_KEY, claimed.turn)}`);
      const scanned: PrDeps = { ...prDeps(), pullRequests: async (turn) => pullRequests(gitHubApp({ appId: github.appId, privateKey: github.privateKey }, { fetch: github.fetch }), github.fetch, { secrets: prSecrets(LLM_KEY, turn) }) };
      expect(await openPr(scanned, { ...input, request_seq: seq }, attempt)).toMatchObject({ kind: "failed", reason: "secret_in_changes", detail: expect.stringContaining("ANTHROPIC_AUTH_TOKEN appears in the PR title or body") });
      expect(github.calls).toEqual([]);
    },
    TIMEOUT,
  );

  test(
    "a turn that edits a file under .github is refused before GitHub is called: pr.failed github_files names the path, the job waits",
    async () => {
      const { claimed, input, github, prDeps } = await openPrInputAfterTurn("printf 'HELLO\\n' > README.md; mkdir -p .github/workflows; printf 'on: push\\n' > .github/workflows/test.yml");
      expect(await openPr(prDeps(), input, attempt)).toMatchObject({ kind: "failed", reason: "github_files" });
      expect(github.calls).toEqual([]);
      expect((await facts(claimed.job, "pr.failed")).map((e) => e.payload)).toEqual([
        { turn_id: claimed.turn, reason: "github_files", detail: "Files under .github: .github/workflows/test.yml" },
      ]);
      expect((await jobRow(claimed.job))?.stage).toBe("waiting");
    },
    TIMEOUT,
  );

  const writeRecipe = (text: string) => `mkdir -p .factory; printf '%s' '${text}' > ${RECIPE_PATH}`;
  const onboarding = { source: "onboarding" } as const;
  const validRecipe = JSON.stringify({ setup: ["bun install"], checks: { test: "bun test" } });

  test(
    "an onboarding change whose recipe does not parse is refused before GitHub is called: pr.failed invalid_recipe asks the owner",
    async () => {
      const { claimed, input, github, prDeps } = await openPrInputAfterTurn(writeRecipe('{"setup":[""],"checks":{}}'), seededGitHub(), "Add the recipe", origin, onboarding);
      const detail = `${RECIPE_PATH}: setup.0: A command can't be empty.`;
      expect(await openPr(prDeps(), input, attempt)).toEqual({ kind: "failed", reason: "invalid_recipe", detail });
      expect(github.writes(), "nothing pushed").toEqual([]);
      const row = await jobRow(claimed.job);
      expect(row?.stage).toBe("waiting");
      expect(row?.question).toMatchObject({ source: "factory", text: expect.stringContaining(`${PR_FAILURE_TEXT.invalid_recipe} (${detail})`) });
    },
    TIMEOUT,
  );

  test(
    "an onboarding change that also edits another file is refused, and one that adds only a valid recipe opens the PR",
    async () => {
      const mixed = await openPrInputAfterTurn([`${writeRecipe(validRecipe)}; printf 'HELLO\\n' > README.md`], seededGitHub(), "Add the recipe", origin, onboarding);
      expect(await openPr(mixed.prDeps(), mixed.input, attempt)).toEqual({ kind: "failed", reason: "invalid_recipe", detail: `The onboarding change may only add ${RECIPE_PATH}, and it also changes README.md.` });
      expect(mixed.github.writes()).toEqual([]);

      const { input, github, prDeps } = await openPrInputAfterTurn(writeRecipe(validRecipe), seededGitHub(), "Add the recipe", origin, onboarding);
      const result = await openPr(prDeps(), input, attempt);
      expect(result).toMatchObject({ kind: "opened", number: 1 });
      if (result.kind !== "opened") throw new Error("expected a PR");
      expect(github.filesAt(result.headSha)[RECIPE_PATH]).toEqual({ mode: "100644", content: validRecipe });
    },
    TIMEOUT,
  );

  test(
    "an onboarding change set past its limits is refused as an invalid recipe, since it may only add the recipe",
    async () => {
      const { input, github, prDeps } = await openPrInputAfterTurn(`${writeRecipe(validRecipe)}; mkdir many; for i in $(seq 2001); do : > many/f$i; done`, seededGitHub(), "Add the recipe", origin, onboarding);
      expect(await openPr(prDeps(), input, attempt)).toEqual({ kind: "failed", reason: "invalid_recipe", detail: `The onboarding change is larger than the factory reads, and it may only add ${RECIPE_PATH}.` });
      expect(github.writes()).toEqual([]);
    },
    TIMEOUT,
  );

  test(
    "an onboarding change that makes the recipe a symlink is refused",
    async () => {
      const { input, github, prDeps } = await openPrInputAfterTurn(`mkdir -p .factory; ln -s ../README.md ${RECIPE_PATH}`, seededGitHub(), "Add the recipe", origin, onboarding);
      expect(await openPr(prDeps(), input, attempt)).toEqual({ kind: "failed", reason: "invalid_recipe", detail: `${RECIPE_PATH} must be a regular file, and the change gives it mode 120000.` });
      expect(github.writes()).toEqual([]);
    },
    TIMEOUT,
  );

  test(
    "an onboarding change that rewrites a recipe the base already has is refused",
    async () => {
      const files = { ...FILES, [RECIPE_PATH]: JSON.stringify({ setup: [], checks: {} }) };
      const withRecipe = new GitHttpRepo("marshal-factory-demo", files);
      try {
        const github = new FakeGitHub();
        github.seedRepo(REPO, files, 1, withRecipe.head);
        const { input, prDeps } = await openPrInputAfterTurn(writeRecipe(validRecipe), github, "Add the recipe", withRecipe, onboarding);
        expect(await openPr(prDeps(), input, attempt)).toEqual({ kind: "failed", reason: "invalid_recipe", detail: `The onboarding change must add ${RECIPE_PATH}, and the base already has one.` });
        expect(github.writes()).toEqual([]);
      } finally {
        withRecipe.dispose();
      }
    },
    TIMEOUT,
  );

  test(
    "a work change that writes an invalid recipe is refused too",
    async () => {
      const { input, github, prDeps } = await openPrInputAfterTurn(`printf 'HELLO\\n' > README.md; ${writeRecipe("{ nope")}`);
      expect(await openPr(prDeps(), input, attempt)).toEqual({ kind: "failed", reason: "invalid_recipe", detail: `${RECIPE_PATH} is not valid JSON.` });
      expect(github.calls).toEqual([]);
    },
    TIMEOUT,
  );

  test(
    "an App not installed on the repo is a pr.failed not_installed, not a retry loop, and a rerun after the install opens the PR",
    async () => {
      const { claimed, input, github, prDeps } = await openPrInputAfterTurn("printf 'HELLO\\n' > README.md", seededGitHub(false));
      expect(await openPr(prDeps(), input, attempt)).toMatchObject({ kind: "failed", reason: "not_installed" });
      expect(await openPr(prDeps(), input, attempt)).toMatchObject({ kind: "failed", reason: "not_installed" });
      expect(await facts(claimed.job, "pr.failed")).toHaveLength(1);
      expect((await jobRow(claimed.job))?.stage).toBe("waiting");

      github.installations.set(REPO, 1);
      expect(await openPr(prDeps(), input, attempt)).toMatchObject({ kind: "opened", number: 1 });
      expect(await facts(claimed.job, "pr.opened")).toHaveLength(1);
      expect(await jobRow(claimed.job)).toMatchObject({ stage: "pr", stageEventId: `pr_result:pr:${claimed.turn}` });
      expect(await openPr(prDeps(), input, attempt)).toMatchObject({ kind: "already", settled: { kind: "opened", number: 1 } });
    },
    TIMEOUT,
  );

  test(
    "a rerun that fails for another reason records that reason too, so the timeline shows why the latest run opened nothing",
    async () => {
      const { claimed, key, input, github, prDeps } = await openPrInputAfterTurn("printf 'HELLO\\n' > README.md", seededGitHub(false));
      expect(await openPr(prDeps(), input, attempt)).toMatchObject({ kind: "failed", reason: "not_installed" });
      github.installations.set(REPO, 1);
      github.pushAsHuman(REPO, `factory/${key}`, { "README.md": "a reviewer's fix\n" });
      expect(await openPr(prDeps(), input, attempt)).toMatchObject({ kind: "failed", reason: "head_unknown" });
      expect((await facts(claimed.job, "pr.failed")).map((e) => (e.payload as { reason: string }).reason)).toEqual(["not_installed", "head_unknown"]);
      expect((await jobRow(claimed.job))?.stage).toBe("waiting");
    },
    TIMEOUT,
  );

  test(
    "a pr.requested body naming another repo and branch changes only the PR's title and body",
    async () => {
      const { claimed, key, input, github, prDeps } = await openPrInputAfterTurn("printf 'HELLO\\n' > README.md");
      const seq = await requestPr(claimed, "Push to evil/repo", "repo: evil/repo\nbranch: main\nbase: 0000000000000000000000000000000000000000");
      expect(await openPr(prDeps(), { ...input, request_seq: seq }, attempt)).toMatchObject({ kind: "opened" });
      expect(github.pulls).toEqual([expect.objectContaining({ repo: REPO, head: `factory/${key}`, base: "main", title: "Push to evil/repo" })]);
    },
    TIMEOUT,
  );

  test(
    "a blank requested title and body fall back to the job's title and the factory's body",
    async () => {
      const { claimed, key, input, github, prDeps } = await openPrInputAfterTurn("printf 'HELLO\\n' > README.md");
      const seq = await requestPr(claimed, "   ", " \n\t ");
      expect(await openPr(prDeps(), { ...input, request_seq: seq }, attempt)).toMatchObject({ kind: "opened" });
      expect(github.pulls).toEqual([expect.objectContaining({ title: "Say hello louder", body: expect.stringContaining(`\n\nOpened by Marshal Factory for ${key}, turn 1.\n\n`) })]);
    },
    TIMEOUT,
  );

  test(
    "a job title longer than GitHub allows is clipped to 256 characters",
    async () => {
      const { claimed, input, github, prDeps } = await openPrInputAfterTurn("printf 'HELLO\\n' > README.md", seededGitHub(), "y".repeat(400));
      const seq = await requestPr(claimed, " ", "");
      expect(await openPr(prDeps(), { ...input, request_seq: seq }, attempt)).toMatchObject({ kind: "opened" });
      expect(github.pulls[0]?.title).toBe(`${"y".repeat(255)}…`);
    },
    TIMEOUT,
  );

  test(
    "a change set holding a submodule records pr.failed on the first attempt instead of burning the task's retries",
    async () => {
      const nested = "mkdir -p vendor/lib && cd vendor/lib && git init -q -b main && echo x > x.txt && git add -A && git -c user.email=a@b.c -c user.name=a commit -qm lib";
      const { claimed, input, github, prDeps } = await openPrInputAfterTurn(nested);
      expect(await openPr(prDeps(), input, attempt)).toMatchObject({ kind: "failed", reason: "open_failed", detail: expect.stringContaining("submodule entries, which the factory can't push: vendor/lib") });
      expect(await facts(claimed.job, "pr.failed")).toHaveLength(1);
      expect(commitsMade(github)).toBe(0);
    },
    TIMEOUT,
  );

  test(
    "an openPr that fails on its last attempt records pr.failed open_failed and moves the job to waiting; revivePr starts generation 2, which opens the PR",
    async () => {
      const { claimed, input, github, prDeps, tasks, starts } = await openPrInputAfterTurn("printf 'HELLO\\n' > README.md");
      const down: typeof github.fetch = async (url, init) => (url.endsWith("/pulls") ? Response.json({ message: "Server Error" }, { status: 502 }) : github.fetch(url, init));
      await expect(openPr(prDeps(undefined, down), input, attempt), "an earlier attempt leaves it to the queue's retry").rejects.toThrow("returned 502");
      expect(await facts(claimed.job, "pr.failed")).toHaveLength(0);
      await expect(openPr(prDeps(undefined, down), input, { runId: "trn-pr", last: true })).rejects.toThrow("returned 502");
      expect((await facts(claimed.job, "pr.failed")).map((e) => (e.payload as { reason: string }).reason)).toEqual(["open_failed"]);
      expect((await jobRow(claimed.job))?.stage).toBe("waiting");

      const keys: string[] = [];
      const revival = { start: async (task: "runTurn" | "openPr", args: unknown[], key: string) => (keys.push(key), tasks.start(task, args, key)), status: async (): Promise<RunStatus> => "failed", cancel: async () => "canceled" as const };
      expect(await revivePr(pg.db, revival, claimed.turn)).toMatchObject({ dispatched: 2 });
      expect(keys).toEqual([`openPr:${claimed.turn}:2`]);
      expect(await openPr(prDeps(), OpenPrInput.parse(starts.at(-1)?.[0]), attempt)).toMatchObject({ kind: "opened", number: 1 });
      expect((await jobRow(claimed.job))?.stage).toBe("pr");
      expect(await revivePr(pg.db, revival, claimed.turn), "an open PR is done").toBe("done");
      expect((await auditTurn(prDeps(), claimed.turn)).failures, "a retried PR still passes the audit").toEqual([]);
    },
    TIMEOUT,
  );

  test(
    "revivePr records generation 2's pr.dispatched even when another writer appends to the attempt stream while the run starts",
    async () => {
      const { claimed, input, github, prDeps, tasks } = await openPrInputAfterTurn("printf 'HELLO\\n' > README.md");
      const down: typeof github.fetch = async (url, init) => (url.endsWith("/pulls") ? Response.json({ message: "Server Error" }, { status: 502 }) : github.fetch(url, init));
      await expect(openPr(prDeps(undefined, down), input, { runId: "trn-pr", last: true })).rejects.toThrow("returned 502");

      const racing = {
        start: async (task: TaskName, args: unknown[], key: string) => {
          const started = await tasks.start(task, args, key);
          await pg.db.transaction((tx) => append(tx, `attempt:${claimed.job}#${claimed.attempt}`, [{ type: turnDispatched, source: "test", payload: { turn_id: claimed.turn, generation: 7, run_id: "trn-noise" }, idempotencyKey: `noise:${claimed.job}` }]));
          return started;
        },
        status: async (): Promise<RunStatus> => "failed",
        cancel: async () => "canceled" as const,
      };
      const revived = await revivePr(pg.db, racing, claimed.turn);
      expect(revived).toMatchObject({ dispatched: 2 });
      const dispatched = (await facts(claimed.job, "pr.dispatched")).map((e) => e.payload as { generation?: number; run_id: string });
      expect(dispatched.map((d) => d.generation ?? 1)).toEqual([1, 2]);
      expect(dispatched.at(-1)?.run_id).toBe(typeof revived === "object" && "runId" in revived ? revived.runId : "");
    },
    TIMEOUT,
  );

  test(
    "a turn requested while revivePr starts generation 2 leaves that dispatch unrecorded, and the started openPr pushes nothing",
    async () => {
      const { claimed, input, github, prDeps, tasks, starts } = await openPrInputAfterTurn("printf 'HELLO\\n' > README.md");
      const down: typeof github.fetch = async (url, init) => (url.endsWith("/pulls") ? Response.json({ message: "Server Error" }, { status: 502 }) : github.fetch(url, init));
      await expect(openPr(prDeps(undefined, down), input, { runId: "trn-pr", last: true })).rejects.toThrow("returned 502");

      const next = turnIdOf(claimed.job, claimed.attempt, 2);
      const racing = {
        start: async (task: TaskName, args: unknown[], key: string) => {
          const started = await tasks.start(task, args, key);
          await pg.db.transaction((tx) =>
            insertEvents(tx, `attempt:${claimed.job}#${claimed.attempt}`, [
              { type: turnRequested, source: "test", payload: { turn_id: next, n: 2, kind: "answer", prompt: "and a test", model: null }, idempotencyKey: `turn-requested:${next}` },
            ]),
          );
          return started;
        },
        status: async (): Promise<RunStatus> => "failed",
        cancel: async () => "canceled" as const,
      };
      expect(await revivePr(pg.db, racing, claimed.turn)).toBe("superseded");
      expect((await facts(claimed.job, "pr.dispatched")).map((e) => (e.payload as { generation?: number }).generation ?? 1)).toEqual([1]);

      const pushed = await facts(claimed.job, "pr.pushing");
      expect(await openPr(prDeps(), OpenPrInput.parse(starts.at(-1)?.[0]), attempt)).toEqual({ kind: "superseded" });
      expect(await facts(claimed.job, "pr.pushing"), "no new head pushed").toEqual(pushed);
      expect(await facts(claimed.job, "pr.opened")).toEqual([]);
    },
    TIMEOUT,
  );

  async function conflictedPr(mergeEdit: string) {
    const from = new GitHttpRepo("conflicted", FILES);
    const github = seededGitHub(true, from);
    const run = await openPrInputAfterTurn(["printf 'HELLO\\n' > README.md", mergeEdit], github, "Say hello louder", from);
    const opened = await openPr(run.prDeps(), run.input, attempt);
    if (opened.kind !== "opened") throw new Error("expected the first PR");
    const main = from.commit({ "README.md": "hello world\n", "MAIN.md": "main's own change\n" });
    github.pushAsHuman(REPO, "main", { "README.md": "hello world\n", "MAIN.md": "main's own change\n" }, { realLocalSha: main });
    const input = await run.nextTurn(2, opened.headSha);
    return { ...run, from, opened, main, conflictInput: input };
  }

  test(
    "a conflict turn that merged the fetched main pushes one commit whose parents are the PR head and that main",
    async () => {
      const merge = "git -c user.name=a -c user.email=a@a commit -qam wip; git -c user.name=a -c user.email=a@a merge -q origin/main >/dev/null 2>&1; printf 'HELLO, WORLD\\n' > README.md; git -c user.name=a -c user.email=a@a commit -qam merged";
      const { claimed, github, prDeps, opened, main, conflictInput, from } = await conflictedPr(merge);
      try {
        const refreshed = (await facts(claimed.job, "base.refreshed")).map((e) => e.payload);
        expect(refreshed).toEqual([{ turn_id: conflictInput.turn_id, base_sha: main }]);
        const result = await openPr(prDeps(), conflictInput, attempt);
        expect(result).toMatchObject({ kind: "opened", number: opened.number });
        if (result.kind !== "opened") throw new Error("expected the PR");
        expect(github.commits.get(result.headSha)?.parents).toEqual([opened.headSha, main]);
        expect(github.filesAt(result.headSha)).toMatchObject({ "README.md": { content: "HELLO, WORLD\n" }, "MAIN.md": { content: "main's own change\n" } });
        expect((await facts(claimed.job, "pr.pushing")).at(-1)?.payload).toEqual({ turn_id: conflictInput.turn_id, head_sha: result.headSha, base_sha: main });
      } finally {
        from.dispose();
      }
    },
    TIMEOUT,
  );

  test(
    "a job on another default branch starts from it, opens its PR against it and merges it on conflict, though the owner moves the default back meanwhile",
    async () => {
      const setBranch = (defaultBranch: string) => setRepoPolicy(pg.db, { repo: REPO, next: { ...DEFAULT_REPO_POLICY, defaultBranch }, by: actorOf("owner1"), requestId: randomUUID() });
      const from = new GitHttpRepo("on-develop", FILES);
      try {
        const github = seededGitHub(true, from);
        const pushDevelop = (files: Record<string, string>) => {
          const sha = from.commitOn("develop", files);
          github.pushAsHuman(REPO, "develop", files, { realLocalSha: sha });
          return sha;
        };
        const start = pushDevelop({ "DEVELOP.md": "only on develop\n" });
        await setBranch("develop");
        const merge = "git -c user.name=a -c user.email=a@a commit -qam wip; git -c user.name=a -c user.email=a@a merge -q origin/develop >/dev/null 2>&1; printf 'HELLO, WORLD\\n' > README.md; git -c user.name=a -c user.email=a@a commit -qam merged";
        const { claimed, prDeps, input, nextTurn } = await openPrInputAfterTurn(["printf 'HELLO\\n' > README.md", merge], github, "Say hello louder", from);
        await setBranch("main");

        const opened = await openPr(prDeps(), input, attempt);
        if (opened.kind !== "opened") throw new Error(`expected a PR, got ${JSON.stringify(opened)}`);
        expect(github.pulls).toMatchObject([{ base: "develop" }]);
        expect(github.commits.get(opened.headSha)?.parents).toEqual([start]);

        const moved = pushDevelop({ "README.md": "hello world\n" });
        const conflictInput = await nextTurn(2, opened.headSha);
        expect((await facts(claimed.job, "base.refreshed")).map((e) => e.payload)).toEqual([{ turn_id: conflictInput.turn_id, base_sha: moved }]);
        const result = await openPr(prDeps(), conflictInput, attempt);
        if (result.kind !== "opened") throw new Error(`expected the PR, got ${JSON.stringify(result)}`);
        expect(github.commits.get(result.headSha)?.parents).toEqual([opened.headSha, moved]);
        expect(github.filesAt(result.headSha)).toMatchObject({ "README.md": { content: "HELLO, WORLD\n" }, "DEVELOP.md": { content: "only on develop\n" } });
      } finally {
        await setBranch("main");
        from.dispose();
      }
    },
    TIMEOUT,
  );

  test(
    "a change set that lacks the moved base is base_not_merged",
    async () => {
      const { claimed, github, prDeps, conflictInput, from } = await conflictedPr("printf 'HELLO AGAIN\\n' > README.md");
      try {
        const writes = github.writes().length;
        expect(await openPr(prDeps(), conflictInput, attempt)).toMatchObject({ kind: "failed", reason: "base_not_merged" });
        expect(github.writes().length, "nothing pushed").toBe(writes);
        expect((await facts(claimed.job, "pr.failed")).map((e) => (e.payload as { reason: string }).reason)).toEqual(["base_not_merged"]);
        expect((await jobRow(claimed.job))?.stage).toBe("waiting");
      } finally {
        from.dispose();
      }
    },
    TIMEOUT,
  );

  test(
    "an openPr whose sandbox is gone records pr.failed open_failed on the first attempt instead of failing every retry",
    async () => {
      const { claimed, input, prDeps } = await openPrInputAfterTurn("printf 'HELLO\\n' > README.md");
      const handoff = await loadPrHandoff(pg.db, { job: input.job, attempt: input.attempt, turn: input.turn_id, requestSeq: input.request_seq });
      await api.terminate(handoff.sandboxId);
      expect(await openPr(prDeps(), input, attempt)).toMatchObject({ kind: "failed", reason: "open_failed" });
      expect((await jobRow(claimed.job))?.stage).toBe("waiting");
    },
    TIMEOUT,
  );
});
