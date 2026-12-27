# The turn contract: Phase 1 steps 4 to 7 (synthesis)

> This contract was written and first measured on Render. The factory now runs on its own host ([architecture §10](architecture.md#10-deployment-deploy)), behind the same `SandboxApi` and `TaskStarter` seams, so the contract holds as written. Read the platform's names in the step logs and tables below like this:
>
> | Written then | Now |
> |---|---|
> | Render Workflows, a Workflow task, a task run | The queue in Postgres (`task_runs`) and `factory-worker`, which runs each attempt in its own process |
> | `startTask`, `getTaskRun`, `DELETE /task-runs/{id}` | `enqueueTask`, `loadTaskRun` and `cancelTaskRun` in `packages/db/src/task-queue.ts`, behind `pgTasks` |
> | `render workflows dev` | `bun apps/workflows/src/dev/local.ts` |
> | Render Sandbox | An Incus instance on ZFS (`packages/sandbox/src/incus`) |
> | Suspension freezes processes | Suspension **stops** the instance. Its disk survives and its processes do not, so a driver still running then reads as lost and its turn ends `failed_lost` |
> | `render.yaml` | `deploy/` |

One line: **the turn stream in Postgres is the only cursor.** The driver numbers every line of its log (`seq` 1, 2, 3, …). The ingester stores line `seq` on stream `turn:<turnId>` at stream version `seq`, so a duplicate hits an idempotency key and a gap hits a version fence. A retried or second task asks the database for the stream head and follows from there. The task is a pure step machine over facts, and every side effect has its fact on the attempt stream before or after it, as the table in §4.2 says.

Grounded in `main` at `72d9bb5` plus step 3 on `phase-1-sandbox` (`bbbff0b`): `packages/sandbox/src/{client,api,base-snapshot}.ts`, `packages/sandbox/provision/base.sh`, `packages/core/src/{ids,stages,turns,branch}.ts`, `packages/db/src/{store,read,streams,catalog,projections,schema,base-snapshots}.ts`, `packages/testing/src/sandbox.ts`, `apps/workflows/src/{index,base-snapshot}.ts`, `@renderinc/sdk` 1.10.0 type declarations, `docs/architecture.md`, `docs/spikes/02-live-results.md`, and the S4 measurements from 2026-11-24.

---

## Problem

The walking skeleton carries a task from a dashboard form to a live timeline and then to a PR. On the way it crosses four process boundaries: browser, web, Workflow task and sandbox. Two of them die by design. A Workflow task can be killed or cancelled at any instant. A sandbox suspends and freezes its processes. The P0 requirement (prd §6.1) is exact: a killed task's successor reattaches to the driver that is still running, and the Postgres log holds every driver event exactly once.

Constraints the shape must honor:

- **Exec is a viewer and the file is the truth** (S1). A held exec keeps the sandbox awake, including an orphaned one. A detached process does not, but it survives the exec and resumes intact after suspension. `abort` does not stop the remote command. Liveness comes from a pid record, never `pgrep -f`.
- **ASCII-escaped lines**, so a JS string's length equals its byte count and no UTF-8 sequence straddles an exec chunk.
- **Step 3's real API** (`packages/sandbox/src/client.ts`):
  - `SandboxClient` is id-based: `create({ name, source, networkPolicy, env?, idleTimeoutSeconds?, timeoutSeconds? })`, `get(id)` (throws on 404), `listFirstPage({ status?, name? })`, `waitUntilRunning(id)`, `exec`, `execStream`, `execOrThrow` (each with `timeoutMs`, default **10 min**), `writeFile`, `readFile` (throws on 404), `snapshot`, `terminate` (ignores 404).
  - **There is no `findByName`, but `listFirstPage({ name })` filters by exact name.** That settles crash-safe adoption.
  - Names are free text, at most 64 characters, not starting with `sbx-`, and not unique.
  - Buffered `exec` keeps only the last 256 KiB of stdout. Anything larger must go through `readFile`.
  - `execStream` retries 429 and 503 at call start only. An `ECONNRESET` mid-stream throws to the caller.
- **The base snapshot** (`base.sh`) has Node ≥ 22, Bun 1.5.0, git, `claude-agent-acp` 0.119.2, `@agentclientprotocol/sdk` 2.15.0 under `/opt/factory/node_modules`, an unprivileged user **`runner`**, `/workspace` owned by `runner`, and `/opt/factory` owned by root and not writable by `runner`. The driver is not in it. The current snapshot is the newest `ready` `base_snapshots` row for `baseProvision().hash`. Sandbox `timeoutSeconds` defaults to 24 h, and `idleTimeoutSeconds` defaults to 900.
- **The event store already fences and dedupes.** `append()` takes `expectedVersion` and `idempotencyKey`. When the key repeats, it returns the first row silently, even if the version no longer matches. It does not say whether it inserted the row.
- **`jobs.stage` moves only through `decideStage()`.** Its dedupe is by the last applied move id plus a `stale` check against `jobs.stage_at`, which the database clock sets.
- **ACP facts** (S3):
  - Cumulative per-session USD cost survives `session/load`.
  - A cancelled prompt reports 0 tokens in `usage`. The real counts are in `_meta.quota.model_usage`.
  - `session/load` replays history before its response.
  - Under root, `bypassPermissions` needs `IS_SANDBOX=1`.
  - The agent finds MCP tools through `ToolSearch`.
  - A stdio MCP server works.
- **Workflow facts** (S4 and SDK types):
  - Options are `{ name, plan, timeoutSeconds, retry: { maxRetries, waitDurationMs, backoffScaling } }`. An attempt can run for up to 24 h.
  - `startTask(slug, args, { idempotencyKey })` dedupes for 24 h, scoped to one workflow version. `getTaskRun(id)` exists, and `ctx.metadata.taskRunId` identifies the run.
  - A trivial task round-trips in about 1 to 2 s. A child started with `startTask` is an independent root run. `DELETE /task-runs/{id}` cancels within seconds, and a cancelled run is not retried.
  - **Whether a killed process is retried is unmeasured**, and the design must be correct either way.
- **The sandbox is untrusted** (§9). A log line must not be able to forge factory events, the branch, the base or the repo.
- **The demo repo `ski043/marshal-factory-demo` is private.** A clone needs a token, and the factory has none until step 7's GitHub App exists.
- **Render Postgres has `ipAllowList: []`.** Laptop scripts cannot reach the database, so live checks that need the database run as tasks on the deployed Workflow service.

---

## Usage (caller's view)

### README for the next contributor

> A **turn** is one agent prompt-to-stop inside a job attempt's sandbox. The web records `turn.requested` and dispatches the `runTurn` Workflow task with the turn id. `runTurn` loops: load the turn's facts, ask `nextTurnStep` (pure, `packages/core`) what to do, do that one thing, and record one fact. The in-sandbox driver writes every event as one numbered ASCII line of its log, and `runTurn` follows that log through a held exec. Line `seq` is stored on stream `turn:<turnId>` at version `seq`. **To resume, ask the database for the stream head, never the sandbox.**
>
> - Only `appendTurnLines` writes turn streams.
> - Only `recordTurnFact` writes turn lifecycle facts.
> - Only `moveStage` calls `decideStage`.
>
> To add an agent event, add a spec to `packages/events/src/agent.ts`. The line codec, the store, the feed and the exhaustive `switch` statements then pick it up, or the build fails.

### Call site 1: the dashboard form (step 6, `apps/web/src/app/jobs/actions.ts`)

```ts
"use server";
export async function createJob(form: FormData): Promise<never> {
  const owner = await requirePrincipal();
  const draft = NewJobForm.parse(Object.fromEntries(form));      // { submissionId: uuid, task: string }
  const claimed = await claimJob(db().db, { source: "dashboard", externalId: draft.submissionId, task: draft.task, repo: config().demoRepo, by: owner.login });
  await dispatchTurn(db().db, tasks(), claimed.turn);              // startTask runTurn, key runTurn:<turn>:1, then turn.dispatched
  redirect(`/jobs/${encodeURIComponent(claimed.job)}`);
}
```

The ids derive from `submissionId` plus the task: `startJob` claims with the external id `sha256(submissionId, task)` (`externalIdOf` in `apps/web/src/jobs/start-job.ts`), so a double submit of the same form claims once, and a reused id with another task claims a new job. If `dispatchTurn` fails after the claim commits, the turn sits `pending` with no run, and `reviveTurn` repairs it.

### Call site 2: the Workflow task (step 5, `apps/workflows/src/index.ts`)

```ts
task({ name: "runTurn", plan: "starter", timeoutSeconds: 4 * 3600, retry: RETRY.runTurn },   // { maxRetries: 6, waitDurationMs: 5_000, backoffScaling: 2 }
  async (ctx, turnId: string) => runTurn(deps, TurnId.parse(turnId), await beginTaskAttempt(deps.db, "runTurn", ctx.metadata.taskRunId)));

task({ name: "reviveTurn", plan: "starter" }, (_ctx, turnId: string) => reviveTurn(turnDeps().db, turnDeps().tasks, TurnId.parse(turnId)));
task({ name: "openPr", plan: "starter", timeoutSeconds: 1800, retry: RETRY.openPr },          // { maxRetries: 4, waitDurationMs: 10_000, backoffScaling: 2 }
  async (ctx, input: unknown) => openPr(deps, OpenPrInput.parse(input), await beginTaskAttempt(deps.db, "openPr", ctx.metadata.taskRunId)));
```

```ts
// apps/workflows/src/turn/run-turn.ts
export async function runTurn(deps: TurnDeps, turnId: TurnId, runId: string): Promise<TurnResult> {
  for (;;) {
    const progress = await loadTurnProgress(deps.db, turnId);      // facts from attempt + turn streams
    const step = nextTurnStep(progress, deps.clock());               // pure, packages/core
    if (step.kind === "finished") return { turnId, outcome: step.outcome };
    await performTurnStep(deps, progress, step, runId);            // one fact, or one idempotent side effect + its fact
  }
}
```

A retry, a revived run and a zombie all call the same function. They see the same facts and choose the same step. There is no "resume mode".

### Call site 3: the driver seen from the task (`@factory/driver/host`)

```ts
const host = driverHost(deps.sandboxes, sandboxId);
await host.install();                                     // content-addressed bundle upload, idempotent
await host.putInput(turnId, inputOf(progress));           // same bytes on every retry
const started = await host.start(turnId);                 // idempotent: one driver per turn, ever
const end = await host.follow(turnId, after, onLine);     // one bounded segment of complete lines after `after`
```

### Call site 4: the job page (step 6)

```tsx
// apps/web/src/app/jobs/[id]/page.tsx (server)
await requirePrincipal();
const feed = await readJobFeed(db().db, job);                       // FeedEvent[] parsed at the db boundary
return <Timeline job={job} initial={feed.events} after={feed.cursor} />;
// timeline.tsx (client): EventSource(`/api/jobs/${enc(job)}/stream?after=${after}`), foldTimeline, dedupe by cursor
```

### Call site 5: the agent reports (inside the sandbox)

```
report_stage({ stage: "implementing", summary: "Adding the price formatter" })
→ tool result "Recorded as event 41."
→ log line {"v":1,"seq":41,"at":"…","type":"stage.reported","p":{"stage":"implementing","summary":"Adding the price formatter"}}
```

---

## Shape

### Module map

```
packages/core/src/
  ids.ts            + TurnId (moved from db/streams.ts; db imports it from core)
  stages.ts         export REPORTED_STAGES (today's private REPORTED); + cause "turn_failed" (working stages → failed)
  turns.ts          + StopReason, TurnOutcome, OUTCOMES, outcomeOf(), TurnProgress, TurnStep, nextTurnStep()
  dispatch.ts       NEW  TaskStarter port, RunStatus, decideRevive()
  prompts.ts        NEW  turnPrompt(kind, task): the factory preamble (report_stage, request_pr)
packages/events/    NEW. Pure: zod + @factory/core only (same lint boundary as core). Imported by driver, db, workflows, web.
  src/define.ts     StreamKind, EventSpec, defineEvent
  src/limits.ts     TEXT_MAX, PREVIEW_MAX, … and clip(): one list, used by zod .max() and the driver's truncation
  src/agent.ts      the turn-stream vocabulary (the driver's lines) + StageReport, PrRequest
  src/factory.ts    job, attempt and delivery events (the four from db/catalog.ts moved here, plus the new ones)
  src/registry.ts   EVENT_SPECS, LINE_SPECS, specFor(), AgentEvent, FactoryEvent, StoredEvent (all derived)
  src/line.ts       LINE_VERSION, MAX_LINE_BYTES, encodeLine(), parseLine(), LineProtocolError
packages/driver/    NEW. Two bundles for the sandbox plus one host module for the Workflow side.
  src/protocol.ts   PRIVATE to the package: paths, TurnInput, ControlMessage, StartResult, FOLLOW_EXIT, report wire, command builders
  src/host.ts       DriverHost: the only module outside this package may import (export "./host")
  src/bin/main.ts   argv router: start | run | follow | reap | changes      → bundled to driver.js
  src/bin/claim.ts  claimTurn(), ownerState()
  src/bin/follow.ts follow(): the viewer
  src/bin/log.ts    LogWriter: the single writer of events.jsonl
  src/bin/core.ts   driverStep(): pure reducer (ACP lifecycle, normalization, coalescing, control, permission policy)
  src/bin/shell.ts  runDriver(): wires ACP SDK, LogWriter, report socket, control dir and agent process to driverStep
  src/bin/acp.ts    the ACP SDK connection. ACP wire types never leave this file and core.ts's private parser
  src/bin/harness.ts HARNESS_PROFILES: one launch profile per HarnessId (Claude, Codex, Cursor, Grok)
  src/bin/report-socket.ts  UDS server: ReportRequest in, ReportReply out
  src/bin/changes.ts        step 7: bounded change set written to a file
  src/report-mcp/main.ts    stdio MCP server (report_stage, request_pr) → UDS   → bundled to report-mcp.js
  scripts/build.ts          bun build both entries (ACP and MCP SDKs bundled in, no externals)
  scripts/live-turn.ts      step 4 live check
packages/db/src/
  catalog.ts        DELETED (callers migrated to @factory/events)
  store.ts          insertEvents() (internal), append() → Appended[] with `inserted`; refuses turn streams; NOTIFY
  turn-log.ts       appendTurnLines(), turnHead(): the only writer of turn:<id>
  turns.ts          loadTurnProgress(), recordTurnFact(): the only writer of turn lifecycle facts
  stage.ts          moveStage(): the only caller of decideStage
  jobs.ts           claimJob(), turnIdOf(), jobKeyOf(), sandboxNameOf()
  dispatch.ts       dispatchTurn(), reviveTurn()
  feed.ts           readJobFeed(): LogEvent → FeedEvent at the storage boundary
  projections.ts    + attempts, turns
  schema.ts         + attempts, turns (migration 0005)
  pool.ts           + idle_in_transaction_session_timeout = 30 s
packages/testing/src/
  local-sandbox.ts  LocalSandboxApi: SandboxApi that runs commands as real child processes under a temp root
  fake-acp.ts       FakeAcpAgent: an ACP peer that replays a recorded fixture
  fixtures/acp/     raw ACP frames recorded by step 4's live check
apps/workflows/src/
  index.ts          runTurn, reviveTurn, openPr (step 7), ops tasks smokeTurn and auditTurn, buildBaseSnapshot, ping
  services.ts       env → TurnDeps (db, sandboxes, tasks, config, crash hook)
  turn/run-turn.ts  runTurn, performTurnStep
  turn/ensure-sandbox.ts    attachSandbox, prepareWorkspace
  turn/stream-turn.ts       streamTurn: start + follow segments + reattach + deadline
  turn/ingest.ts    TurnIngester, applyTurnEffect
  turn/crash.ts     CRASH_POINTS, crashHook (env FACTORY_CRASH_AT, test deploys only)
  ops/smoke.ts, ops/audit.ts  live-check tasks (step 5)
  pr/open-pr.ts     step 7
apps/web/src/
  app/jobs/new/page.tsx, app/jobs/actions.ts, app/jobs/[id]/page.tsx, app/jobs/[id]/timeline.tsx
  app/api/jobs/[id]/stream/route.ts   SSE
  live/hub.ts       one LISTEN client per process
  live/timeline.ts  foldTimeline() (pure; server render and client)
  services.ts       + tasks(), hub()
packages/github/    step 7: app.ts (JWT, installation tokens), manifest.ts, push.ts (Git Data API), pulls.ts
```

Each common question is answered in one file:

- "Why did a line land twice?" `turn-log.ts`.
- "What does the task do next?" `core/turns.ts`.
- "What did the agent's update become?" `driver/src/bin/core.ts`.
- "What does the browser see?" `db/feed.ts` and `web/live/timeline.ts`.

### 1. The event union (`packages/events`)

```ts
// define.ts
export type StreamKind = "job" | "attempt" | "turn" | "delivery";
export interface EventSpec<T extends string = string, S extends z.ZodType = z.ZodType> {
  readonly type: T; readonly version: number; readonly stream: StreamKind; readonly payload: S;
}
export function defineEvent<T extends string, S extends z.ZodType>(stream: StreamKind, type: T, version: number, payload: S): EventSpec<T, S>;
```

`stream` is the one field behind two guarantees:

- `insertEvents` refuses an event on the wrong kind of stream.
- Only `stream: "turn"` specs can appear in a log line, so a line can't forge `job.stage_changed`.

```ts
// limits.ts: one list. The zod .max() values and the driver's clip() read the same constants.
export const TEXT_MAX = 16_000, MESSAGE_PART_MAX = 4_000, PREVIEW_MAX = 8_000, TITLE_MAX = 500, SUMMARY_MAX = 2_000, ID_MAX = 200;
export const clip = (s: string, max: number) => (s.length <= max ? s : `${s.slice(0, max - 1)}…`);
```

```ts
// agent.ts: everything on turn:<id>. Every variant is one log line and one stored row. Payload fields are snake_case, like move_id.
const id = z.string().min(1).max(ID_MAX);
const count = z.number().int().nonnegative();

export const StageReport = z.discriminatedUnion("stage", [
  z.strictObject({ stage: z.literal("waiting"), summary: z.string().max(SUMMARY_MAX),
                   question: z.strictObject({ text: z.string().max(SUMMARY_MAX), options: z.array(z.string().max(TITLE_MAX)).min(2).max(3) }) }),
  ...REPORTED_STAGES.filter((s) => s !== "waiting").map((stage) => z.strictObject({ stage: z.literal(stage), summary: z.string().max(SUMMARY_MAX) })),
]);
export const PrRequest = z.strictObject({ title: z.string().min(1).max(200), body: z.string().max(TEXT_MAX), assessment: PrAssessment.optional(),
                                         screenshots: ScreenshotClaims.optional() }); // claims only: { file: bare PNG name, caption }, at most 6; the bytes never ride the line

export const sessionReady   = defineEvent("turn", "session.ready", 1, z.strictObject({ harness: z.enum(HARNESS_IDS), harness_version: id, session_id: id, resumed: z.boolean(), mode: id }));
export const promptSent     = defineEvent("turn", "prompt.sent", 1, z.strictObject({ input_id: id, source: z.enum(["turn", "steer"]), text: z.string().max(TEXT_MAX) }));
/** Coalesced text: flushed on a role change, any non-chunk update, 1 s after the first buffered char, MESSAGE_PART_MAX chars, or the prompt's end. Parts concatenate by message_id. */
export const agentMessage   = defineEvent("turn", "agent.message", 1, z.strictObject({ message_id: id, part: count, role: z.enum(["assistant", "thought"]), text: z.string().max(MESSAGE_PART_MAX) }));
export const agentPlan      = defineEvent("turn", "agent.plan", 1, z.strictObject({ entries: z.array(z.strictObject({ content: z.string().max(TITLE_MAX), status: z.enum(["pending", "in_progress", "completed"]) })).max(50) }));
export const toolStarted    = defineEvent("turn", "tool.started", 1, z.strictObject({ call_id: id, title: z.string().max(TITLE_MAX), kind: id, input: z.string().max(PREVIEW_MAX) }));
export const toolFinished   = defineEvent("turn", "tool.finished", 1, z.strictObject({ call_id: id, status: z.enum(["completed", "failed"]), output: z.string().max(PREVIEW_MAX),
                                diffs: z.array(z.strictObject({ path: z.string().max(1000), added: count, removed: count })).max(50) }));
export const permissionDecided = defineEvent("turn", "permission.decided", 1, z.strictObject({ call_id: id, title: z.string().max(TITLE_MAX), decision: z.enum(["allow", "deny"]), reason: z.string().max(TITLE_MAX) }));
export const stageReported  = defineEvent("turn", "stage.reported", 1, StageReport);
export const prRequested    = defineEvent("turn", "pr.requested", 1, PrRequest);
/** The session's cumulative cost after a usage_update that carried one, written only when it changed. Raw fact, advisory: the turn's trusted cost is the model proxy's ledger (`turn.ended.cost_usd`). */
export const agentUsage     = defineEvent("turn", "agent.usage", 1, z.strictObject({ session_cost_usd: z.number().nonnegative(), context_used: count, context_size: count }));
export const controlReceived = defineEvent("turn", "control.received", 1, z.strictObject({ control_id: id, control: z.enum(["stop", "cancel", "steer"]) }));
export const driverNotice   = defineEvent("turn", "driver.notice", 1, z.strictObject({ level: z.enum(["info", "warn", "error"]), code: id, message: z.string().max(SUMMARY_MAX) }));
/** The terminal line. Always last, exactly once in a complete log. stopped_by names the control that stopped it (e.g. "deadline"). */
export const driverFinished = defineEvent("turn", "driver.finished", 1, z.strictObject({
  stop: StopReason, stopped_by: id.nullable(),
  tokens: z.strictObject({ input: count, output: count, cache_read: count, cache_write: count }),
  error: z.string().max(SUMMARY_MAX).nullable(),
}));
/** Written by the ingester, never by the driver: a well-formed line whose type or payload this build does not accept. Keeps seq dense. */
export const lineRejected   = defineEvent("turn", "line.rejected", 1, z.strictObject({ type: z.string().max(64), reason: z.enum(["unknown_type", "bad_payload"]), detail: z.string().max(SUMMARY_MAX) }));
```

```ts
// factory.ts: written by web and workflows. The first four exist today (moved, versions unchanged); the rest are new.
export const jobClaimed      = defineEvent("job", "job.claimed", 1, /* unchanged */);
export const jobStageChanged = defineEvent("job", "job.stage_changed", 1, /* unchanged */);
export const jobStageRefused = defineEvent("job", "job.stage_refused", 1, z.strictObject({ from: Stage, to: Stage, cause: Cause, move_id: id, reason: z.string().max(TITLE_MAX) }));
export const attemptStarted  = defineEvent("attempt", "attempt.started", 1, z.strictObject({}));
export const deliveryRecorded = defineEvent("delivery", "delivery.recorded", 1, /* unchanged */);
// all on attempt:<job>#<n>
export const turnRequested   = defineEvent("attempt", "turn.requested", 1, z.strictObject({ turn_id: TurnId, n: z.number().int().positive(), kind: TurnKind, prompt: z.string().max(TEXT_MAX), model: id.nullable() }));
export const turnDispatched  = defineEvent("attempt", "turn.dispatched", 1, z.strictObject({ turn_id: TurnId, generation: z.number().int().positive(), run_id: id }));
export const sandboxReserved = defineEvent("attempt", "sandbox.reserved", 1, z.strictObject({ name: z.string().max(64) }));
export const sandboxAttached = defineEvent("attempt", "sandbox.attached", 1, z.strictObject({ name: z.string().max(64), sandbox_id: SandboxId, snapshot_id: SnapshotId }));
export const workspacePrepared = defineEvent("attempt", "workspace.prepared", 1, z.strictObject({ path: z.string().max(300), base_sha: z.string().regex(/^[0-9a-f]{40}$/), mode: z.enum(["scratch", "clone"]) }));
export const turnStarted     = defineEvent("attempt", "turn.started", 1, z.strictObject({ turn_id: TurnId, run_id: id, sandbox_id: SandboxId, deadline: z.iso.datetime({ offset: true }) }));
export const turnEnded       = defineEvent("attempt", "turn.ended", 1, z.strictObject({ turn_id: TurnId, outcome: TurnOutcome, last_seq: count, cost_usd: z.number().nonnegative().nullable() }));
export const prDispatched    = defineEvent("attempt", "pr.dispatched", 1, z.strictObject({ turn_id: TurnId, request_seq: z.number().int().positive().nullable(), run_id: id }));
export const prOpened        = defineEvent("attempt", "pr.opened", 1, z.strictObject({ turn_id: TurnId, number: z.number().int().positive(), url: z.url(), head_sha: z.string().regex(/^[0-9a-f]{40}$/),
                                evidence: PrEvidence.optional() })); // step 7; evidence: the turn's screenshots, re-encoded, under the create-only refs/factory/evidence/<turn>/<commit> and the claimed ones left out, with a SCREENSHOT_REJECTIONS reason
```

```ts
// registry.ts: two source lists (one per file); everything else is derived from them.
export const LINE_SPECS = [sessionReady, promptSent, agentMessage, agentPlan, toolStarted, toolFinished, permissionDecided,
  stageReported, prRequested, agentUsage, controlReceived, driverNotice, driverFinished] as const;     // what a log line may carry
export const TURN_SPECS = [...LINE_SPECS, lineRejected] as const;                                        // everything on turn:<id>
export const FACTORY_SPECS = [jobClaimed, jobStageChanged, jobStageRefused, attemptStarted, deliveryRecorded, turnRequested,
  turnDispatched, sandboxReserved, sandboxAttached, workspacePrepared, turnStarted, turnEnded, prDispatched, prOpened] as const;
export const EVENT_SPECS = [...TURN_SPECS, ...FACTORY_SPECS] as const;
export function specFor(type: string): (typeof EVENT_SPECS)[number] | undefined;
type Of<S> = S extends EventSpec<infer T, infer P> ? { type: T; payload: z.infer<P> } : never;
export type AgentEvent = Of<(typeof LINE_SPECS)[number]>;
export type TurnEvent = Of<(typeof TURN_SPECS)[number]>;
export type FactoryEvent = Of<(typeof FACTORY_SPECS)[number]>;
export type StoredEvent = TurnEvent | FactoryEvent;
```

A registry test imports every export of `agent.ts` and `factory.ts` and finds each `EventSpec`. It fails in these cases:

- a spec is missing from `EVENT_SPECS`;
- a type repeats;
- a `LINE_SPECS` or `TURN_SPECS` entry has a `stream` other than `"turn"`;
- a `FACTORY_SPECS` entry has `"turn"`.

That guards the two hand-written lists.

`core/turns.ts` gains the vocabulary that both the events package and the state machine need. `core` can't import `events`:

```ts
export const StopReason = z.enum(["end_turn", "cancelled", "max_tokens", "max_turn_requests", "refusal", "stopped", "agent_exited", "error", "credential_rejected"]);
export const TurnOutcome = z.enum(["done", "cancelled", "failed_agent", "failed_lost", "failed_start", "failed_protocol", "failed_sandbox", "stopped_deadline"]);
/** The one mapping from an outcome to TURN_TRANSITIONS' terminal state and its stage effect. A total Record: a new outcome fails the build. */
export const OUTCOMES = {
  done:             { state: "done",      failsJobWith: null },
  cancelled:        { state: "cancelled", failsJobWith: "stop" },
  failed_agent:     { state: "failed",    failsJobWith: "turn_failed" },
  failed_lost:      { state: "failed",    failsJobWith: "turn_failed" },
  failed_start:     { state: "failed",    failsJobWith: "turn_failed" },
  failed_protocol:  { state: "failed",    failsJobWith: "turn_failed" },
  failed_sandbox:   { state: "failed",    failsJobWith: "turn_failed" },
  stopped_deadline: { state: "failed",    failsJobWith: "turn_failed" },
} as const satisfies { [O in TurnOutcome]: { state: "done" | "cancelled" | "failed"; failsJobWith: "turn_failed" | "stop" | null } };
/** end_turn → done; cancelled → cancelled; stopped → stopped_by "deadline" ? stopped_deadline : cancelled; credential_rejected → failed_start; the rest → failed_agent. */
export function outcomeOf(finished: { stop: StopReason; stoppedBy: string | null }): TurnOutcome;
```

### 2. The log line format and the follow protocol

**Framing.** One JSON object per line, `\n`-terminated, written with a single `write(2)` on an `O_APPEND` descriptor:

```
{"v":1,"seq":7,"at":"2026-11-24T10:02:11.120Z","type":"tool.started","p":{"call_id":"toolu_01","title":"Write hello.txt","kind":"edit","input":"{\"path\":\"hello.txt\"}"}}
```

- `encodeLine(seq, at, event)` validates `p` with the spec. It escapes every UTF-16 code unit outside `0x20..0x7E` as `\uXXXX`: control characters, DEL, non-ASCII text, and each half of a surrogate pair. The line is therefore pure printable ASCII with no raw `\n`, and `line.length === Buffer.byteLength(line)`.
- `MAX_LINE_BYTES = 200_000`, which is below the store's 256 KiB payload cap. The driver clips each text field to its `limits.ts` maximum before encoding. If a line is still too long, it writes `driver.notice { code: "line_too_long" }` in its place.
- **Every line is durable.** There is no live-only delta line in Phase 1. So `seq` is the line number: line `k` is the one after the `(k-1)`th newline. `seq` starts at 1 and increases by exactly 1 per line.
- The terminal line is `driver.finished`. Nothing follows it.

**`parseLine(raw): ParsedLine`** works in three tiers:

```ts
export type ParsedLine =
  | { kind: "event"; seq: number; event: AgentEvent }
  | { kind: "rejected"; seq: number; type: string; reason: "unknown_type" | "bad_payload"; detail: string };   // stored as line.rejected
export class LineProtocolError extends Error { constructor(readonly code: "non_ascii" | "oversize" | "bad_json" | "bad_envelope" | "version", detail: string) }
```

- A broken envelope throws `LineProtocolError`: non-ASCII, oversize, not JSON, a missing or invalid `v`, `seq`, `at`, `type` or `p`, or `v ≠ 1`. The turn ends `failed_protocol`, because offsets and numbering can no longer be trusted.
- A good envelope with an unknown `type` or a payload that fails its spec becomes `rejected`. The ingester stores `line.rejected` at that `seq`, so numbering stays dense and the turn continues. A newer driver talking to an older workflow build loses detail, not the turn.
- Otherwise it returns `event`.

**What makes re-ingest idempotent: the line's position.**

- Line `seq` of turn `t` is appended to `turn:<t>` with `expectedVersion: seq - 1` and idempotency key `turn:<t>#<seq>`.
- A second ingest of the same line hits the key. It returns the first row with `inserted: false`, and nothing else happens.
- A skipped line makes the next append fail with `VersionConflict`, loudly.

So the idempotency key gives "no duplicates" and the version fence gives "no gaps", and both live in the database. If a second build stored a different type at the same `seq`, for example `line.rejected` against a parsed event, the **first stored row is the truth**. `appendTurnLines` treats that row as `inserted: false` and does not throw.

**The cursor is `turnHead(turnId)`**, which is `max(stream_version)` of `turn:<t>`. No column holds it, and nothing else writes it. Byte offsets exist only inside the follower process.

**Paths** (private to `packages/driver/src/protocol.ts`; `FACTORY_ROOT` defaults to `/opt/factory`, and tests override it):

```
/opt/factory/driver/<sha12>/driver.js, report-mcp.js     content-addressed bundles (root, 0755/0644)
/opt/factory/turns/<turnId>/                              root:root 0755. The agent (runner) can read but not write
  input.json      TurnInput, root 0600. The host stages it in /opt/factory/staging (root 0700) and moves it in, so no byte of it is ever readable by runner. `run` replaces its `auth` with `{ kind: "spent", was, secrets, login_sha256 }` before the agent starts
  owner.json      { pid, start_ticks, boot_id, protocol, started_at }: link(2) claim, never removed
  agent.pid       { pgid } of the agent's process group, written after spawn (for reap)
  events.jsonl    the log, root:root 0644
  report.sock     UDS, root:runner 0660
  control/        <controlId>.json files uploaded by the host
  driver.err      the driver's stderr and the agent's, 0600 root; `start_failed` returns its tail with the turn's secrets scrubbed
  changes.json    the change set, 0600 root
  screenshots.json  the claimed screenshots as a ScreenshotReadout, 0600 root
/workspace/.screenshots/<turnId>/                        runner 0700, created and emptied as runner at turn start; beside the checkout, so never committed
```

**Commands** (built only by `protocol.ts`, run only through `DriverHost`):

| Command | Behavior | Result |
|---|---|---|
| `node driver.js start <turn>` | `input.json` missing → `no_input`. Wrong `protocol` → `protocol_mismatch`. `ownerState` alive → `running`. Dead with a terminal line → `finished`. Dead without one → `lost` (never restarted). Absent → spawn `driver.js run <turn>` detached (`setsid`, stdio to `driver.err`, `unref`), then wait up to 10 s for `owner.json` → `started`, else `start_failed` with the tail of `driver.err` | one JSON line `StartResult` |
| `node driver.js run <turn>` | Claims the turn: writes `owner.json.<pid>`, then `link()`s it to `owner.json`. On `EEXIST` it exits 0 without spawning anything. It reads `input.json`, writes it back with the credential spent (root 0600, written to a draft and renamed), and only then runs the turn (see §3), so the credential reaches the agent through its env or its creds dir, never through the file. `reap` spends it too, after it has stopped the agent and the driver, for a driver that died between the claim and the spend; a failure there is logged to stderr and never stops the reap. `host.putInput` leaves a claimed turn's input alone | (detached) |
| `node driver.js follow <turn> --after <seq> --max-ms <ms>` | **A pure viewer: it never starts anything.** It skips `after` complete lines (it counts newlines and checks that the next line's `seq` is `after + 1`). Every 200 ms it prints new complete lines and holds any trailing partial. Exit `finished` right after printing `driver.finished`. If no new bytes arrive and the owner is dead: read once more to EOF, print the complete lines, drop a torn tail, and exit `lost` (or `finished` if the last line was terminal). Owner absent → `not_started`. `--max-ms` elapsed → `paused` | stdout = lines; exit code `FOLLOW_EXIT` |
| `node driver.js reap <turn>` | SIGTERM, then SIGKILL after 5 s, to the agent's process group from `agent.pid` and the driver's own process group if it is still alive. Safe on any state | JSON |
| `node driver.js changes --base <sha> --max-files N --max-bytes M` | Step 7. Writes `out/changes-<nonce>.json` and prints its path and size. The host downloads it with `readFile`, because buffered exec keeps only 256 KiB. Git runs as `runner` over a root-owned `GIT_DIR` (the work tree and object store are the agent's; config, hooks and `info/` are not), with no system or global config, a minimal env and a 120 s timeout per call, so no filter, hook or diff driver the agent configured runs. A submodule entry refuses the change set instead of being dropped: the command prints `{ refused }`, and the host throws `ChangeSetRefused`, which openPr settles as `pr.failed` on the first attempt rather than retrying | JSON |
| `node driver.mjs screenshots <turn> <name...>` | Names parse as `ScreenshotName` (unique, at most `SCREENSHOT_LIMITS.count`), or the command fails. The directory's realpath must equal its path, or every name is `not_regular`. Per name: `lstat` gives `missing`, `not_regular` (a link, FIFO, device or directory), `too_large` or `over_total`; `head -c <fileBytes+1>` as `runner` reads it, and a failed read, a byte count other than the lstat size, or a second lstat with another inode, device or size is `unreadable`. Writes `screenshots.json` and prints nothing. `host.screenshots(turn, claims)` returns the file's JSON unparsed, or `null` when the command, the read or the JSON parse fails; the store's `inspectScreenshots` is the trusted check | nothing; the readout is `screenshots.json` |

```ts
export const FOLLOW_EXIT = { finished: 0, paused: 64, lost: 65, notStarted: 66, protocolMismatch: 67 } as const;   // off 1/2/126/127/137
export const FOLLOW_SEGMENT_MS = 10 * 60_000;
```

**Liveness without `pgrep`.** The owner is alive when `/proc/sys/kernel/random/boot_id` equals `boot_id` and `/proc/<pid>/stat` exists with the same start ticks (field 22). This survives pid reuse and a reboot, and suspension doesn't fool it, because suspension keeps processes and uptime (S1).

**Why bounded segments.**

- The remote follower exits at `--max-ms`, and the host reattaches at once. Reattach is therefore the normal path every 10 minutes, not a crash-only path.
- A dropped exec stream only adds a reattach.
- A killed task leaves at most one orphaned follower. That follower keeps the sandbox awake for at most 10 more minutes, plus the 15-minute idle timeout, which is far longer than the queue's retry backoff (5 + 10 + … ≤ 315 s).
- The client `timeoutMs` is `FOLLOW_SEGMENT_MS + 60 s`.

### 3. The driver (in the sandbox)

**Process model.**

```
exec (short, by host.start)  node driver.js start <t>
                                 └─ spawn(detached) node driver.js run <t>      ← claims owner.json via link(2); root
                                        ├─ spawn(uid/gid = runner, own pgid) claude-agent-acp    (ACP over stdio)
                                        │     └─ node /opt/factory/driver/<sha>/report-mcp.js     (stdio MCP; runner) ──► report.sock
                                        ├─ LogWriter → events.jsonl
                                        └─ polls control/ every 500 ms
exec (held, by host.follow)  node driver.js follow <t> --after <s> --max-ms 600000   ← a viewer; many may overlap harmlessly
```

- **One driver incarnation per turn, ever.** `owner.json` is never removed. Two concurrent `start` calls, from a zombie task and its retry, can both spawn `run`, but exactly one wins the link. A lost driver is never restarted. Its turn ends `failed_lost`, and a later turn can resume the session.
- **The agent runs as `runner`, under limits.** The driver spawns it through `prlimit --nproc --fsize --nofile` (values in `bin/limits.ts`; soft and hard both set to the target, or to the driver's own hard limit when that is lower, since `runner` can't raise a hard limit) with Node's `spawn` `uid` and `gid` options and an explicit env: `HOME=/home/runner`, `PATH`, the profile's fixed env (Claude's `IS_SANDBOX=1`; the others' in the Phase 4 contract's table), and the turn's credential. For Claude that is one of three credentials, chosen by `turnCredentialSource` (architecture §8): `ANTHROPIC_BASE_URL` and `ANTHROPIC_AUTH_TOKEN` from `input.auth` of kind `proxy` (the factory's model proxy and this turn's token), `CLAUDE_CODE_OAUTH_TOKEN` from kind `oauth_token` (a stored `claude setup-token` token), or `ANTHROPIC_API_KEY` from kind `api_key` (a stored Anthropic key). The two direct kinds set no `ANTHROPIC_BASE_URL` or `ANTHROPIC_AUTH_TOKEN`, because Claude Code prefers `ANTHROPIC_AUTH_TOKEN` and `ANTHROPIC_API_KEY` over `CLAUDE_CODE_OAUTH_TOKEN`, and they add `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`, `DISABLE_AUTOUPDATER`, `DISABLE_TELEMETRY` and `CLAUDE_CODE_DISABLE_FEATURE_FLAGS` so the CLI talks to `api.anthropic.com` only. `ANTHROPIC_MODEL` comes from `input.model`, when set. For Codex, Cursor and Grok an `api_key` goes in the profile's key variable (`CODEX_API_KEY` with `DEFAULT_AUTH_REQUEST`, `CURSOR_API_KEY`, `XAI_API_KEY`) and no `ANTHROPIC_*` variable is set. The driver creates `/factory/creds/<harness>/` (0700, owned by `runner`) before the spawn for every harness but Claude, since codex-acp exits when `CODEX_HOME` is missing. Root creates `/factory` and `/factory/creds` (0755) and refuses a `/factory/creds` that is not its own directory or that anyone else can write. Root touches only `<harness>/` itself, which `runner` can't replace in that parent. It empties the dir and writes a `file` credential to the profile's login file (mode 0600) as `runner`, so a link the agent left there redirects nothing root does. At `end_turn` the workflow reads the login file back as `runner` too (`readLoginFileCommand`), so a link the agent planted can't make root seal another file into the connection. An `api_key` turn finds the dir empty. It never copies a key from its own env. The driver, its log and `/opt/factory` are root-owned, so the agent can read its log but can't forge or truncate it, and it can't signal the driver (§9). The report MCP server is the agent's child, so it also runs as `runner`. That is why it reaches the driver over a socket instead of writing the log. The driver ends a turn with `stop: "error"` and a `limit_reached` notice that names the cap when the agent sends more than 50 reports, its tasks near the nproc limit, or the log passes its line or byte cap. The log writer replaces every secret value the driver holds in each event, then redacts credential-shaped text in tool input and output.
- **Node, not Bun.** S3 proved the ACP SDK and spawning on Node 24, and the snapshot has it. Both SDKs are bundled into the bundles, so nothing couples to the snapshot's `node_modules` versions. `claude-agent-acp` is the snapshot's global binary (0.110.1).

`DRIVER_PROTOCOL` is what a follower checks in `owner.json` before it reads a running driver's log and writes its controls. Bump it when those change. A `TurnInput` shape change alone does not bump it: the strict parse already answers an `input.json` of another shape with `protocol_mismatch`, and a bump would fail turns that a new bundle could still follow.

**`TurnInput`** (`protocol.ts`; the host uploads it; it is derived only from facts, so a retry uploads the same bytes):

```ts
export const TurnInput = z.strictObject({
  protocol: z.literal(DRIVER_PROTOCOL),          // 1
  turn_id: TurnId,
  input_id: z.string().max(ID_MAX),               // = turn_id for the first prompt; a steer's control id later
  prompt: z.string().min(1).max(TEXT_MAX),        // turnPrompt(kind, task): the preamble names report_stage and request_pr
  resume: z.strictObject({ session_id: z.string().max(ID_MAX) }).nullable(),  // from the DB (attempts.session_id), never the sandbox. null in Phase 1
  cwd: z.string().regex(/^\/workspace\/[\w.-]+$/),
  model: z.string().max(100).nullable(),
  harness: z.enum(HARNESS_IDS),                   // "claude" | "codex" | "cursor" | "grok"
  auth: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("proxy"), base_url: z.url(), token: /* LLM_TOKEN_PATTERN: sft1.<turn>.<mac> */ z.string() }),  // Claude only; derived from the turn id, so a retry uploads the same bytes
    z.strictObject({ kind: z.literal("api_key"), value: z.string() }),  // every harness: the stored API key
    z.strictObject({ kind: z.literal("file"), text: z.string() }),      // Codex, Cursor, Grok: the subscription login file's text
    z.strictObject({ kind: z.literal("oauth_token"), value: /* SETUP_TOKEN_PATTERN: sk-ant-oat<nn>-… */ z.string() }),  // Claude only: a claude setup-token token
  ]),
}).refine(/* AUTH_KINDS[harness] includes auth.kind */);
// secretValuesOf(input): the proxy token, the api key or setup token, or every string of 20+ characters in the login file's JSON (the whole text when it is not JSON).
// StoredTurnInput: input.json as it is on disk. Once `run` has taken the credential, `auth` is { kind: "spent", was, secrets, login_sha256 }: a fingerprint { prefix, bytes, sha256 } of each value secretValuesOf gave, which openPr still scans for, and the sha256 of a login file's text, for the write-back's comparison. secretValuesOf is then [].
export const ControlMessage = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("stop"), control_id: z.string().max(100), reason: z.enum(["deadline", "job_stopped"]) }),  // Phase 1
  z.strictObject({ type: z.literal("cancel"), control_id: z.string().max(100) }),                                             // Phase 3
  z.strictObject({ type: z.literal("steer"), control_id: z.string().max(100), message: z.string().min(1).max(TEXT_MAX) }),    // Phase 3
]);
```

**The pure reducer** (`bin/core.ts`). It keeps the S3 quirk table testable from recorded fixtures without a process, an SDK or a sandbox:

```ts
export type DriverState = {
  phase:
    | { kind: "initializing" }
    | { kind: "loading"; sessionId: string }            // session/load in flight: every session/update is replayed history, dropped
    | { kind: "creating" }
    | { kind: "setting_mode"; sessionId: string }
    | { kind: "prompting"; sessionId: string; inputId: string; request: RequestId }
    | { kind: "cancelling"; sessionId: string; reason: ControlMessage; killAt: number }
    | { kind: "ended" };
  open: { messageId: string; role: "assistant" | "thought"; text: string; part: number; since: number } | null;
  tools: ReadonlyMap<string, { title: string; kind: string }>;
  messages: number;                       // m1, m2, …
  lastCost: number | null;
  unknownKinds: ReadonlySet<string>;      // one driver.notice per unknown update kind
};
export type DriverInput =
  | { kind: "boot"; input: TurnInput; profile: HarnessProfile; now: number }
  | { kind: "acp.response"; request: RequestId; result: unknown }
  | { kind: "acp.error"; request: RequestId; error: { code: number | null; message: string; data: unknown } }
  | { kind: "acp.update"; update: unknown }                          // parsed inside by a private zod schema of the fields we read
  | { kind: "acp.notification"; method: string; params: unknown }     // any notification but session/update
  | { kind: "acp.permission"; request: RequestId; toolCall: unknown; options: unknown }
  | { kind: "report"; request: ReportRequest }                       // already parsed at the socket boundary
  | { kind: "control"; message: ControlMessage }
  | { kind: "agent.exit"; code: number | null; signal: string | null }
  | { kind: "tick"; now: number };
export type DriverOutput =
  | { kind: "emit"; event: AgentEvent; replyTo?: ReportConnectionId }   // the shell writes the line, then answers the report with its seq
  | { kind: "reportError"; replyTo: ReportConnectionId; error: string }
  | { kind: "acp.request"; request: RequestId; method: "initialize" | "session/new" | "session/load" | "session/set_mode" | "session/set_config_option" | "session/prompt"; params: unknown }
  | { kind: "acp.notify"; method: "session/cancel"; params: { sessionId: string } }
  | { kind: "acp.permissionReply"; request: RequestId; optionId: string }
  | { kind: "killAgent" }
  | { kind: "exit" };
export function driverStep(state: DriverState, input: DriverInput): { state: DriverState; out: readonly DriverOutput[] };
export const initialDriverState: DriverState;
```

ACP lifecycle, as `driverStep` encodes it:

1. `boot` → `initialize` (protocol v1, `fs: false`, `terminal: false`).
2. If `resume` is set and the agent advertises `loadSession` → `session/load` (phase `loading`). Otherwise → `session/new` (phase `creating`). `mcpServers` always holds `{ name: "factory", command: "node", args: [bundle/report-mcp.js], env: [{ name: "FACTORY_REPORT_SOCKET", value: paths.socket }, { name: "FACTORY_CHECKOUT", value: cwd }, { name: "FACTORY_SCREENSHOTS_DIR", value: screenshotDir(cwd, turn) }] }`. `FACTORY_SCREENSHOTS_DIR` is left out when the driver could not prepare that directory or finds it reached through a link; the driver logs the failure to stderr and the tool then says screenshots are unavailable this turn.
3. A failed load falls back to `session/new` and emits `driver.notice warn`. A load that succeeds sets `resumed: true`.
4. When `session/new` resolves → `session/set_mode` with the profile's `modeAfterNew` (Claude's `bypassPermissions`; the others set none). Then, for a profile whose model goes through the session (all but Claude) and a turn with a model, `session/set_config_option { configId: "model", value }` when the new or loaded session lists a `model` config option, else a `model_unsupported` warning. **A failure of either is fatal for the turn:** the driver emits `driver.notice error`, then `driver.finished { stop: "error" }`. This catches a broken snapshot instead of running unattended in `auto`.
5. Emit `session.ready`, then `prompt.sent`, then send `session/prompt`.
6. An `acp.update` that arrives while `loading` is dropped, because it is replayed history (S3). Any other update is normalized through the table below.
7. When the prompt resolves: flush the open message, emit `agent.usage` if the cost moved, emit `driver.finished { stop: stopReason, tokens }`, then `exit`. Tokens come from `_meta.quota.model_usage` summed over models when present, otherwise from `usage` (this fixes cancelled prompts).
8. `control stop`: emit `control.received`, send `session/cancel`, and enter phase `cancelling` with `killAt = now + 30 s`. When the prompt resolves `cancelled`, the driver writes `driver.finished { stop: "stopped", stopped_by: control_id }`. A `tick` past `killAt` emits `killAgent` and then the same `driver.finished`.
9. `agent.exit` while the phase is not `ended`: flush the open message, then `driver.finished { stop: "agent_exited", error }` and `exit`.
10. An uncaught error in the shell writes a best-effort `driver.finished { stop: "error" }`. If even that fails, the follower reports `lost`.
11. An error `-32000` (ACP `auth_required`), or a `-32603` whose `data` says "Failed to initialize session services" (Cursor's bad key on `session/new`), carries `http_status` 401 or 403, or says "Incorrect API key provided" (Grok's HTTP 400 on `session/prompt` when its 400 ms key probe at `initialize` timed out and let a bad key through, seen live 2026-11-30), on any request but during `cancelling`, for a harness with its own credential (Codex, Cursor, Grok) → `driver.notice error credential_rejected`, then `driver.finished { stop: "credential_rejected" }`, which `outcomeOf` reads as `failed_start`. Claude's credential is the factory's proxy token, so the same error from Claude ends the turn as any other error does (`failed_agent`). The driver never calls `authenticate`.
12. A notification other than `session/update` is ignored, except a `retry_state` update (Grok's `_x.ai/session_notification`) while prompting. The fifth one with no answer in between (a message or thought chunk, a tool call or a plan; usage and the command list arrive while Grok retries, so they do not count) → `driver.notice error model_unreachable`, `killAgent`, `driver.finished { stop: "error" }`, because Grok retries an unreachable model host 50 times and never fails the prompt.
13. Tokens also come from the prompt result's `_meta.usage` (Grok) when `usage` is absent. Codex's `usage_update` has no cost, so a Codex turn writes no `agent.usage`; Cursor reports no usage.
14. An agent that ignores stdin EOF (codex-acp) is killed with its process group when the turn ends, as every agent is.

| ACP `sessionUpdate` | Line |
|---|---|
| `agent_message_chunk`, `agent_thought_chunk` | buffered into `open`. Flushed as `agent.message` (part n) on a role change, a non-chunk update, a `tick` 1 s after `since`, 4 000 chars, or the prompt's end |
| `tool_call` | `tool.started` (`input` = `JSON.stringify(rawInput)` clipped) |
| `tool_call_update` with `completed` / `failed` | `tool.finished` (`diffs` from `content[].type === "diff"`, counted in lines). An unseen `call_id` gets a `tool.started` first. `in_progress` is dropped |
| `plan` | `agent.plan` (an identical consecutive plan is dropped) |
| `usage_update` with `cost` | `agent.usage`, only when `cost.amount ≠ lastCost` |
| `user_message_chunk`, `available_commands_update`, `config_option_update`, `session_info_update`, `current_mode_update`, `usage_update` without cost | none |
| anything else | one `driver.notice { code: "unknown_update" }` per kind per turn |

Permission policy: when the options include `__ask_question_skip__` (Cursor's ask-question tool, one `allow_once` per answer), pick it and log `deny`; otherwise allow the first `allow_once` or `allow_always` option and emit `permission.decided`. Under `bypassPermissions` no requests arrive (S3). The policy exists for `default` mode and later harnesses. Deny rules come with the playbook.

```ts
// bin/harness.ts
export type HarnessProfile = {
  harness: HarnessId;
  command: readonly string[];
  env: (creds: string) => Readonly<Record<string, string>>;  // creds = /factory/creds/<harness>
  credentials: { env: { [K in TurnAuth["kind"]]?: (auth: AuthOf<K>) => Readonly<Record<string, string>> }; loginFile: string | null };  // a test holds env plus "file" to AUTH_KINDS
  model: { via: "env"; name: string } | { via: "config_option" };
  modeAfterNew: string | null;
  user: string | null;
  cancelGraceMs: number;
};
export const HARNESS_PROFILES: { [H in HarnessId]: HarnessProfile };  // a test holds its keys to core's HARNESS_IDS
// Tests and LocalSandbox override command and user through FACTORY_AGENT_COMMAND / FACTORY_AGENT_USER, read only in bin/main.ts.

// bin/log.ts
export class LogWriter {
  static open(path: string): LogWriter;                // refuses a non-empty file: one incarnation per turn
  event(event: AgentEvent, at: Date): number;          // assigns seq, encodeLine, one write(2); returns seq (synchronous)
  close(): void;                                       // fsync
}
// bin/claim.ts
export type Owner = { pid: number; start_ticks: number; boot_id: string; protocol: number; started_at: string };
export function claimTurn(paths: TurnPaths, self: Owner): "claimed" | "taken";
export function ownerState(paths: TurnPaths): { kind: "absent" } | { kind: "alive"; owner: Owner } | { kind: "dead"; owner: Owner };
```

**The report socket.** The driver serves `paths.socket`. Each connection carries one `ReportRequest` JSON line each way:

```ts
export const ReportRequest = z.discriminatedUnion("tool", [
  z.strictObject({ tool: z.literal("report_stage"), args: StageReport }),
  z.strictObject({ tool: z.literal("request_pr"), args: PrRequest }),
]);
export type ReportReply = { ok: true; seq: number } | { ok: false; error: string };
```

- The shell parses the request at the boundary and feeds it to `driverStep`. It writes the resulting `emit`, and only then answers `{ ok: true, seq }`.
- `report-mcp` turns the answer into the tool text `Recorded as event <seq>.` An invalid call becomes a tool error that names the zod issue, so the agent can fix it.
- If the socket is absent, the tool answers "The factory is not listening. End your turn."
- Tool descriptions are written for `ToolSearch`:
  - `report_stage`: "Report the job's current stage. Call it at every stage change."
  - `request_pr`: "Ask the factory to open a pull request for the work in this checkout. Call it once, when the work is done and checks pass. Then end your turn."
  - `request_pr.screenshots` names `FACTORY_SCREENSHOTS_DIR`, read at `tools/list`, and says the files are never committed. Before recording, the tool checks each claimed file there (regular, under the caps, PNG signature) and refuses with a fix-it message; it runs as the agent and is not trusted.

**Steer and interrupt (seam only).** Both arrive the same way as Phase 1's `stop`: a `ControlMessage` uploaded to `control/<controlId>.json`. The driver parses each new file. A file that doesn't parse yet is retried for up to 5 s and then ignored with a notice. The driver records `control.received` and processes ids in name order. Because the log records each applied id, a rescan never applies a control twice. In Phase 1, `cancel` and `steer` are `driver.notice warn "not supported"` branches of an exhaustive switch. In Phase 3, steer is `cancelling` with a follow-up prompt in the same session.

### 4. The Workflow task

#### 4.1 The state machine (`packages/core/src/turns.ts`)

```ts
export type SandboxSlot =
  | { state: "none"; name: string }
  | { state: "reserved"; name: string }
  | { state: "attached"; name: string; sandboxId: SandboxId };

/** Everything runTurn decides from, folded by loadTurnProgress from attempt:<job>#<n> and the head of turn:<id>. */
export type TurnProgress = {
  job: { id: JobId; key: string; repo: RepoFullName };
  attempt: AttemptNumber;
  attemptVersion: number;                       // the attempt stream's head: expectedVersion for the next fact
  sandbox: SandboxSlot;                         // name = sandboxNameOf(job, attempt), deterministic
  baseBranch: string;                           // what sandbox.reserved pinned; "main" when it names none
  workspace: { path: string; baseSha: string } | null;
  setup: WorkspaceSetup;                        // the recipe sandbox.reserved pinned, and workspace.set_up's result
  turn: {
    id: TurnId; n: number; kind: TurnKind; prompt: string; model: string | null;
    state: TurnState;                           // turn.requested → pending, turn.started → running, turn.ended → OUTCOMES[o].state
    deadline: Date | null;                      // from turn.started; a retry never gets a fresh deadline
    ingestedSeq: number;                        // turnHead(turn)
    finished: { stop: StopReason; stoppedBy: string | null } | null;   // the ingested driver.finished
    sessionCostUsd: number | null;              // last agent.usage of this turn
    outcome: TurnOutcome | null;
    prRequestSeq: number | null;                // last pr.requested of this turn (title and body for the PR; not a gate)
    prSettled: boolean;                         // a pr.dispatched or pr.failed of this turn
  };
};

export type TurnStep =
  | { kind: "reserve_sandbox"; name: string }
  | { kind: "attach_sandbox"; name: string }
  | { kind: "prepare_workspace"; sandboxId: SandboxId }
  | { kind: "setup_workspace"; sandboxId: SandboxId; recipe: RecipeHash }
  | { kind: "start_turn"; sandboxId: SandboxId }
  | { kind: "follow"; sandboxId: SandboxId; after: number; deadline: Date }
  | { kind: "end_turn"; outcome: TurnOutcome }
  | { kind: "dispatch_pr"; requestSeq: number | null }
  | { kind: "finished"; outcome: TurnOutcome };

/** `none`: the attempt pinned no recipe (or has no sandbox yet), so it has no setup step. */
export type WorkspaceSetup = { state: "none" } | { state: "pending" | "ok" | "failed"; recipe: RecipeHash };

/** Pure and total. The same progress always yields the same step, which is what makes every retry converge. */
export function nextTurnStep(p: TurnProgress, now: Date): TurnStep;
```

The rows are checked in order, and the first match wins:

| Progress | Step |
|---|---|
| `turn.state` terminal, outcome `done`, not `prSettled`, and `turnOpensPr(turn)` (the turn's last `stage.reported` is not `waiting`) | `dispatch_pr(prRequestSeq)`; a done turn whose last report is `waiting` gives `finished` |
| `turn.state` terminal | `finished` |
| `finished` set | `end_turn(outcomeOf(finished))` |
| sandbox `none` | `reserve_sandbox` |
| sandbox `reserved` | `attach_sandbox` |
| `workspace` null | `prepare_workspace` |
| `setup` `pending` | `setup_workspace(recipe)` |
| `setup` `failed` | `end_turn(failed_setup)` |
| `turn.state` `pending` | `start_turn` |
| `turn.state` `running` | `follow(after: ingestedSeq, deadline)` |

`follow` can return a result that comes from the sandbox rather than from the log: `lost`, `not_started`, `protocol_mismatch`, a protocol error, the sandbox being gone, or the hard deadline. A reload wouldn't see that result, so `performTurnStep` turns it straight into `end_turn`. `end_turn` is idempotent by its key, so a crash in between converges.

The setup rows apply only to an attempt whose `sandbox.reserved` pinned a recipe. Its first turn runs setup once, after the workspace exists and before the agent starts. Later turns of the attempt find `setup` `ok` and skip it. A repo with no recipe pins none, so its turns take exactly the rows they took before recipes existed. A failed setup is a recorded fact, so a run that reloads after it still ends the turn `failed_setup` rather than starting the agent.

#### 4.2 Facts and side effects (`recordTurnFact` in `packages/db/src/turns.ts`)

```ts
export type SetupResult = { ok: true } | { ok: false; exitCode: number; step: string; excerpt: string };

export type TurnFact =
  | { kind: "sandbox_reserved"; name: string; recipeHash: RecipeHash | null; baseBranch: string }
  | { kind: "sandbox_attached"; name: string; sandboxId: SandboxId; snapshotId: SnapshotId }
  | { kind: "workspace_prepared"; path: string; baseSha: string; mode: "scratch" | "clone" }
  | { kind: "workspace_set_up"; result: SetupResult }
  | { kind: "turn_started"; runId: string; sandboxId: SandboxId; deadline: Date }
  | { kind: "turn_ended"; outcome: TurnOutcome; lastSeq: number; costUsd: number | null }
  | { kind: "pr_dispatched"; requestSeq: number | null; runId: string };

/**
 * The only writer of turn lifecycle facts. One transaction: append to attempt:<job>#<n> with
 * expectedVersion = progress.attemptVersion and the fact's derived key, then, only if inserted,
 * the fact's effect (turn_ended with OUTCOMES[o].failsJobWith → moveStage(failed, "<failsJobWith>:<turn>"), so a manual stop moves the job with cause stop).
 * "conflict": someone else wrote first; the caller reloads. "already": the key existed.
 */
export async function recordTurnFact(db: Db, p: TurnProgress, fact: TurnFact): Promise<"recorded" | "already" | "conflict">;
export async function loadTurnProgress(db: Queryable, turn: TurnId): Promise<TurnProgress>;
```

| Step | Fact before the side effect | Side effect | Fact after | Why a retry or a zombie is safe |
|---|---|---|---|---|
| `reserve_sandbox` | `sandbox.reserved { name, recipe_hash, base_branch }`, key `sandbox-reserved:<job>#<a>`. `recipe_hash` pins the repo's current recipe (`repo_recipes.recipe_hash`), null when it has none. `base_branch` pins the repo's default branch and is left out when it is `main`. While the recorded recipe is from another branch, the step throws and the queue retries it | none | | fenced, keyed. A retry's pin loses to the first, so the policy and the setup of an attempt use one recipe |
| `attach_sandbox` | (reserved) | `listFirstPage({ name, status: [creating, running, suspending, suspended, resuming] })`. Adopt the first, or `create({ name, source: { kind: "snapshot", snapshotId }, networkPolicy: jobEgress(llmBaseUrl), env })`. Then `waitUntilRunning` | `sandbox.attached { sandbox_id, snapshot_id }`, key `sandbox-attached:<job>#<a>` | A crash after create is found by name. If a zombie and a retry both create, the fence picks one winner, and the loser reloads, sees the winner's id, and **terminates its own** |
| `prepare_workspace` | (attached) | the workspace (scratch or clone, below); the host installs its bundle before its first driver command | `workspace.prepared { path, base_sha, mode }`, key `workspace-prepared:<job>#<a>` | An existing `.git` with a resolvable `HEAD` is reused. The driver hasn't started yet, so `HEAD` is still the base |
| `setup_workspace` | (prepared, recipe pinned) | when a required secret is not saved, nothing. Otherwise upload `buildScript(pinned recipe, checkout, { checks: false, user, secrets })` to the root-only `<factory root>/setup/<key>.sh` and the repo's secrets to `<key>.env` beside it, then launch it detached (`setsid`) under `flock` and `timeout` (`timings.setupMs`, 20 min); wait for `<key>.code`. System packages and runtimes run as root, each setup command through `runuser` as the agent user | `workspace.set_up { ok }`, or `{ ok: false, exit_code, step, excerpt }` with `step` from `BUILD_EXIT` and `excerpt` the scrubbed end of the log, secret values redacted. `exit_code` is null when setup never ran (a required secret not saved) or exited 0 but left a secret where the agent could read it; key `workspace-set-up:<job>#<a>` | A launch finds the code file, removes `<key>.env`, and starts nothing, or waits on the lock held by the first launch, so setup runs once per sandbox. A crash between the exec and the fact reads the same code. The time limit counts from the first launch |
| `start_turn` | (prepared) | `host.putInput(turn, inputOf(p))`, same bytes every time | `turn.started { run_id, sandbox_id, deadline = now + TURN_DEADLINE }`, key `turn-started:<turn>` | the upload converges, and the fact is fenced |
| `follow` | `turn.started` | `host.start` (idempotent), then follow segments. The driver starts here | per line: `turn:<t>` rows and stage effects, in the same transaction | the stream head is the cursor, and the claim is `link(2)` |
| `end_turn` | | a best-effort `host.reap` first for any end but `sandbox_gone`; a reap that fails is logged and never keeps the turn open | `turn.ended { outcome, last_seq, cost_usd }`, key `turn-ended:<turn>`, plus `moveStage(failed)` when `OUTCOMES[o].failsJobWith` is set | the key returns the first. Effects run only when the row was inserted |
| `dispatch_pr` | none | `tasks.start("openPr", [{ job, attempt, turn_id, request_seq }], "openPr:<turn>")` | `pr.dispatched { request_seq, run_id }`, key `pr-dispatched:<turn>` | The queue dedupes the key and returns the first run. The fact stops the step from being chosen again |

`dispatch_pr` is the one step whose fact comes *after* its side effect. With the fact first, a crash would leave the turn dispatched with no run, and the step would never be chosen again. The idempotency key makes the side effect safe to repeat, and the run id it returns is the fact's payload.

The other facts come *before* their side effects. For example, the sandbox name is stored before create (prd §6.1: "its id is stored on the job before it is created").

**Setup.** The recipe is pinned at `reserve_sandbox`, before the sandbox exists, because a sandbox's network policy is set only at create: `jobPolicy` adds `recipeEgress(pinned recipe)` to the allow-list. Every sandbox of an attempt is named `sandboxNameOf(job, attempt)`, so a later turn or a crash adoption reuses one created under the same pin, and a new attempt pins again. Before any `apt-get`, the script moves Debian's sources to `https://deb.debian.org`, since the allow-list is HTTPS only. The log, the script, the lock and the exit code stay under the root-only factory directory, which the agent cannot read. A setup that exits nonzero, or that cannot run or leaves a secret behind, records its fact, then `end_turn(failed_setup)` fails the job (`turn_failed`), with no retry and no agent started. The job page shows the step and the excerpt, and the Inbox failure item shows the step and, when setup ran, the exit code. Architecture §5.7 says how the repo's secrets reach setup commands and nothing else.

**Job sandbox spec.**

- `source`: the newest ready `warm_snapshots` row for the job's repo and pinned recipe on `baseProvision().hash` (architecture §5.7), else the newest ready `base_snapshots` row for `baseProvision().hash`. If there is none, the turn ends `failed_start` with the notice "no base snapshot; run buildBaseSnapshot".
- `networkPolicy` is an allow-list: the model proxy's host (the web service's public URL, architecture §10), `registry.npmjs.org`, `github.com`, `codeload.github.com`.
- `env`: none. The job sandbox gets no env, and `SandboxClient.create` leaves an empty `env` out of the request. No model key enters the sandbox (architecture §8).
- `idleTimeoutSeconds` 900; `timeoutSeconds` 30 days (`JOB_SANDBOX_TIMEOUT_SECONDS`), after which the janitor deletes the sandbox. Later turns of the same attempt reuse the sandbox after waits at `waiting` or `pr` of any length, and a sandbox that expires takes its workspace and any unlanded `factory/` commits with it. Without an explicit value, a sandbox created from the base snapshot inherits the builder sandbox's timeout. A turn whose outcome ends the job (`OUTCOMES[o].failsJobWith`) terminates its sandbox when runTurn returns, unless the run keeps it (`keepSandbox`, which `smokeTurn` sets so `auditTurn` can read it). A turn with a PR result keeps its sandbox for the attempt's later turns until the timeout.
- `sandboxNameOf(job, attempt)` is `fx-` plus 24 base32 characters of `sha256(job#attempt)`.

**Workspace modes.**

- **`scratch`** (steps 5 and 6, no GitHub credential yet): `install -d -o runner -g runner /workspace/<name>`, then `git init -b main` and an empty commit `factory scratch`, both as `runner`. `base_sha` is `HEAD`.
- **`clone`** (step 7): `source.access(repo)` asks GitHub whether the App is installed, which mints nothing. Only when the sandbox has no checkout yet does `source.mint(repo)` mint a read-only installation token. The token is uploaded through the file API into a root-only `0700` directory, read and deleted by the prepare script, and handed to `git` as `GIT_CONFIG_*` environment (`http.extraHeader`), so it is never in command text, argv, the clone URL or `.git/config`. The script then checks that no file git can write holds the token, and uses `base_sha = rev-parse HEAD`. The token is revoked (`DELETE /installation/token`) once the prepare returns. It clones only the attempt's base branch and points `origin/HEAD` at it. A repo without that branch is refused at once. A prepare holds `flock` on `.<key>.prepare`, which the kernel frees when its holder dies.

**Deadline.** `TURN_DEADLINE` is 3 h. It is stored in `turn.started`, so a retry doesn't reset it.

1. Once `now > deadline`, `streamTurn` uploads `control/deadline.json` (`{ type: "stop", control_id: "deadline", reason: "deadline" }`) before each segment and keeps following. The fixed id makes the upload idempotent across retries.
2. The driver ends the turn with `stop: "stopped", stopped_by: "deadline"`, which maps to `stopped_deadline`.
3. If no `driver.finished` arrives by `deadline + 2 min` (a hung driver), `performTurnStep` reaps (best effort) and records `stopped_deadline`, and the sandbox is then terminated through the API. A deadline stop that fails to upload is logged and the follow goes on, so the hard deadline still ends the turn. A run that starts after that point, such as a late revive, first follows once from the committed head, so a driver that already finished ends the turn with its own outcome.

The task's `timeoutSeconds` is 4 h, which covers the deadline plus setup.

#### 4.3 Streaming and ingesting

```ts
// apps/workflows/src/turn/stream-turn.ts
export type StreamEnd =
  | { kind: "finished" }                                       // driver.finished ingested; reload decides end_turn
  | { kind: "lost" } | { kind: "not_started" } | { kind: "protocol_mismatch" }
  | { kind: "protocol_error"; error: LineProtocolError | "gap" }
  | { kind: "sandbox_gone" } | { kind: "hard_deadline" };
/**
 * host.start, then loop follow segments from the ingester's committed head:
 *   paused → reattach now; dropped (ECONNRESET, abort, timeout, 5xx) → backoff 1, 2, 4 … 30 s and reattach;
 *   exit finished without an ingested driver.finished → protocol_error finish_refused, which ends the turn failed_protocol at once:
 *     every line through the terminal one is committed, so the driver's own end was refused;
 *   404/410 on the sandbox → sandbox_gone. Uploads the deadline stop as above.
 */
export async function streamTurn(deps: TurnDeps, p: TurnProgress, step: Extract<TurnStep, { kind: "follow" }>): Promise<StreamEnd>;

// apps/workflows/src/turn/ingest.ts
/**
 * The follower's per-line callback. parseLine; batches lines (≤ 50 lines or 250 ms); one batch
 * in flight; per batch, one transaction: appendTurnLines → applyTurnEffect for each inserted row.
 * A line with seq ≤ committed is skipped; seq > committed + 1 is a gap → protocol_error.
 * Pending > 5 000 lines aborts the exec until the backlog commits (DB outage backpressure).
 * VersionConflict on the job stream (from moveStage) retries the whole batch up to 3 times.
 */
export class TurnIngester {
  constructor(deps: { db: Db; ctx: IngestCtx; after: number; crash: CrashHook });
  push(raw: string): void;
  flush(): Promise<void>;
  get committed(): number;
  get finished(): boolean;
}
export interface IngestCtx { job: JobId; jobKey: string; attempt: AttemptNumber; turn: TurnId }

/** Effects of one newly inserted turn row, inside its append transaction. Exhaustive switch over AgentEvent["type"]. */
async function applyTurnEffect(tx: Tx, ctx: IngestCtx, row: { seq: number; createdAt: Date; event: AgentEvent }): Promise<void>;
//   stage.reported → moveStage(tx, ctx.job, { stage, at: row.createdAt, eventId: `report:${turn}:${seq}`, branch: attemptBranch(jobKey, attempt) })
//   every other type → nothing (the turns/attempts projections read session.ready and agent.usage)
```

```ts
// packages/db/src/turn-log.ts
/** The only writer of turn:<id>. Lines must be contiguous; line seq goes at version seq with key turn:<id>#<seq>. */
export async function appendTurnLines(tx: Tx, ctx: { job: JobId; turn: TurnId }, lines: readonly ParsedLine[]):
  Promise<{ seq: number; inserted: boolean; createdAt: Date; event: AgentEvent }[]>;
export async function turnHead(db: Queryable, turn: TurnId): Promise<number>;   // 0 when empty

// packages/db/src/store.ts
export type Appended = LogEvent & { inserted: boolean };
/** Unchanged contract plus: returns `inserted`; refuses a spec on the wrong StreamKind; refuses turn streams (use appendTurnLines);
 *  NOTIFY events, <job> once per distinct job among inserted rows, in the same transaction. */
export async function append(tx: Tx, stream: string, batch: readonly NewEvent[], opts?: AppendOptions): Promise<Appended[]>;

// packages/db/src/stage.ts
/** The only caller of decideStage. Locks the job row FOR UPDATE, decides, then appends job.stage_changed (apply) or
 *  job.stage_refused (refuse) on job:<id> with expectedVersion = its head, key stage:<move_id> / stage-refused:<move_id>. */
export async function moveStage(tx: Tx, job: JobId, move: StageMove): Promise<StageVerdict>;
```

Two rules keep stage effects safe across a kill:

- **Effects run only for rows inserted by this call.** A re-ingested old `stage.reported` therefore never reaches `decideStage`. Without this rule, a replay of seq 7 `implementing` after seq 12 `verifying` would be a legal `report` move backwards.
- **A move's `at` is the row's `createdAt`, the database clock**, never the driver's `at`. `jobs.stage_at` comes from the database clock (`job.claimed`). With a sandbox clock that lags, the first report would look `stale`.

#### 4.4 Dispatch and revive (`packages/db/src/dispatch.ts`, `packages/core/src/dispatch.ts`)

```ts
// core
export type TaskName = "runTurn" | "openPr";
export type RunStatus = "pending" | "running" | "succeeded" | "failed" | "canceled" | "unknown";
export interface TaskStarter {
  start(task: TaskName, args: unknown[], idempotencyKey: string): Promise<{ runId: string }>;
  status(runId: string): Promise<RunStatus>;            // getTaskRun
}
/** terminal turn → done; dispatched and run pending/running → alive; otherwise → dispatch generation (last + 1, or 1). */
export function decideRevive(turn: { state: TurnState; lastDispatch: { generation: number; runId: string } | null }, run: RunStatus | null):
  { kind: "done" } | { kind: "alive" } | { kind: "dispatch"; generation: number };

// db
/** startTask("runTurn", [turn], `runTurn:<turn>:<generation>`), then turn.dispatched (key turn-dispatched:<turn>:<g>). */
export async function dispatchTurn(db: Db, tasks: TaskStarter, turn: TurnId, generation?: number): Promise<{ runId: string }>;
/** decideRevive over the facts and the last run's status; dispatches when the run is gone. Safe to call any time. */
export async function reviveTurn(db: Db, tasks: TaskStarter, turn: TurnId): Promise<"done" | "alive" | { dispatched: number }>;
```

The adapter is `pgTasks(db)` in `packages/db/src/task-queue.ts`, shared by the web app and the worker.

`reviveTurn` makes the design correct whether or not the queue retries a killed process. A crash leaves facts, and the next run converges from them. Liveness then comes from one of these:

- a queue retry: an attempt that dies is retried after its backoff, and one whose worker died is retried once its lease expires;
- `reviveTurn`, called by the job page's **Resume** button (step 6, shown when the turn is not terminal and its run is terminal) and by the `reviveTurn` ops task;
- the reconcile tick, through `advanceJob`.

A cancelled run is not retried, and takes the same path.

#### 4.4a Failures and the last attempt (`apps/workflows/src/failure.ts`)

A step that throws is classified once, from what the sandbox and GitHub adapters throw:

| Failure | From | runTurn | openPr |
|---|---|---|---|
| `transient` | Sandbox host 408, 429 (all sandboxes in use), 5xx; GitHub 403, 409, 422, 429, 5xx; a timeout (`CallTimedOut`), a dropped connection, anything unrecognized | rethrow, so the queue retries the attempt; on the last attempt, give up as below | rethrow; on the last attempt, record `pr.failed open_failed`, then rethrow |
| `repeatable` | Sandbox host 4xx; GitHub 400, 401, 404; a step's own `Refused` (the repo has no such branch, the clone token left behind) | give up at once | record `pr.failed open_failed` and return |
| `gone` | Sandbox host 404 or 410 | `failed_sandbox` for a step with a sandbox; otherwise as `transient` | as `repeatable` |

Giving up, per step: `reserve_sandbox`, `attach_sandbox`, `prepare_workspace`, `setup_workspace` and `start_turn` end the turn `failed_start` (a setup that ran and exited nonzero is not a thrown step: it records its fact and ends `failed_setup`); `follow` ends it `failed_lost`; `dispatch_pr` records `pr.failed open_failed`, but only when starting openPr threw; that settles the step, so the turn finishes instead of the queue rerunning it. Once `tasks.start` returned, openPr is running, so a failure to record `pr.dispatched` always rethrows: the queue retries the step, and the key `openPr:<turn>` returns the same run; `end_turn` rethrows, since recording the end is what failed. When a create fails with a repeatable error, a ready `warm_snapshots` or `base_snapshots` row whose snapshot the host no longer has (404) or reports `failed` is retired. A gone warm snapshot falls through to the base, and the create is then tried from the next ready base row for that group and provision hash, newest first. After three base rows (`BASE_SNAPSHOTS_TRIED`), or when none is left, the turn ends `failed_start` as with no snapshot. A snapshot the host reports `available` keeps its row and the create error is handled as any other. One still `creating` also keeps its row, and the step throws a transient error so the queue retries the task; the last attempt ends the turn `failed_start`.

**The attempt number.** The queue counts attempts in the run's `task_runs` row and hands the number to the attempt (`ctx.attempt`). `RETRY` in `packages/core/src/dispatch.ts` is the one source of each task's policy: `index.ts` registers it, and attempt `n` is the last when `n > maxRetries` (`taskAttempt`).

**Transport is not a result.** `host.start` returns only what the driver printed. A failed exec throws (and is `transient`), so a dropped reattach never becomes `not_started`, and never reaps a live driver.

**Reviving a PR.** `revivePr(turn)` (the `revivePr` ops task) starts openPr again for a turn that ended `done` and has no open PR, once its last openPr run is over. Generation 1 is runTurn's own dispatch, key `openPr:<turn>`, and revivePr never uses it: runTurn may have started that run without recording it, and the queue would return that run for the key. revivePr takes the next generation after the highest recorded `pr.dispatched`, and at least 2, so a turn with no recorded dispatch, which has no run revivePr can wait for, gets generation 2 at once. Generation `g ≥ 2` uses key `openPr:<turn>:<g>` and records `pr.dispatched { generation: g }`, key `pr-dispatched:<turn>:<g>`. A version conflict on that fact, such as the started run writing to the attempt stream first, reloads the turn and records it again, up to three times; after that revivePr throws, so a revival never returns a dispatch it did not record. It refuses, and starts nothing, for a turn whose last report is `waiting` (`waiting`: such a turn never opens a PR) and for a turn whose latest `pr.failed` has a reason a retry cannot fix (`{ refused: reason }`, see `PR_FAILURE_RETRIABLE`). It reads that reason again after it asks the queue for the last run's status, because a run that is over has recorded its result.

#### 4.5 Projections added (migration 0005, both rebuilt by `db:rebuild`)

```ts
attempts: { job, n, sandbox_name, sandbox_id, snapshot_id, workspace_path, base_sha, session_id }       // pk (job, n)
turns:    { id, job, attempt, n, kind, prompt, model, state, run_id, generation, sandbox_id, deadline,
            session_id, session_cost_usd, outcome, last_seq, cost_usd, requested_at, started_at, ended_at }   // unique (job, attempt, n)
```

- `session_id` and `session_cost_usd` follow the turn stream's `session.ready` and `agent.usage` rows.
- `input_tokens`, `output_tokens`, `cache_read_tokens` and `cache_write_tokens` (migration 0043) follow the turn stream's last `driver.finished`, with an all-zero report stored as null ([architecture §5.9](architecture.md#59-usage-and-cost)).
- `state` follows `turn.requested`, `turn.started` and `turn.ended`. The projection throws `ProjectionError` on a transition that `canTurnTransition` refuses, which aborts the transaction. Every lifecycle append is fenced, so a refusal means a bug, not a race.
- There is no `log_offset` column: the cursor is `turnHead`.

### 5. Live delivery (step 6)

**NOTIFY contract.**

- The channel is `events`. The payload is the job id as plain text, at most 210 bytes.
- `insertEvents` emits `select pg_notify('events', $job)` once per distinct job among the rows it inserted, inside the same transaction.
- Postgres delivers notifications at commit and folds identical payloads within one transaction, so a 50-line batch wakes each listener once. A rolled-back batch notifies nobody.
- A notify carries no event content. It only wakes readers (§7).

**Hub** (`apps/web/src/live/hub.ts`):

- One `pg.Client` per web process, outside the pool, kept on `globalThis` so Next module reloads don't open a second one.
- It runs `LISTEN events` and reconnects 5 s after an error. A reconnect wakes every subscriber, which is the catch-up.

```ts
export interface JobHub { onJob(job: JobId, wake: () => void): () => void }
export function hub(): JobHub;
```

**SSE contract** (`GET /api/jobs/[id]/stream`, `runtime = "nodejs"`, `dynamic = "force-dynamic"`):

| Aspect | Rule |
|---|---|
| Auth | An admission check (`admit()`) first. The proxy already gates the route; the route repeats the check, per the existing rule |
| Cursor | the `Last-Event-ID` header, else `?after=`, as `<tx>-<seq>`. The regex is `^\d{1,20}-\d{1,19}$`; an invalid cursor gets a 400. With neither, the cursor is `JOB_START` |
| Frames | `retry: 2000` first. Then per event: `id: <tx>-<seq>\ndata: <FeedEvent JSON>\n\n`, as the default `message` event, with the type inside `data`. Every 15 s: `: keepalive\n\n` |
| Loop | `readJobFeed(cursor, 500)`. Write every item and advance. A full page reads again at once. Otherwise wait for `hub.onJob(job)` or a 5 s poll. **When a read right after a wake returns nothing, read again at 250, 500 and 1 000 ms**, because `readJob` withholds rows above `pg_snapshot_xmin` while an older transaction is open |
| Catch-up | the loop's first iteration. There is no replay mode |
| Close | on `req.signal` abort: unsubscribe and close |

```ts
// packages/db/src/feed.ts
export type FeedEvent = { cursor: string; at: string; stream: "job" | "attempt" | "turn" | "delivery"; turn: TurnId | null; seq: number | null; event: StoredEvent | UnreadableEvent };
/** readJob + specFor(type).payload.safeParse. LogEvent never leaves packages/db. A row this build cannot parse (no spec for its
 *  type, or a payload its schema refuses) becomes { type: "feed.unreadable", payload: { type, stream, reason } } in its place,
 *  so the page and SSE keep working and the cursor moves past it. Ingest still refuses such a row: appendTurnLines throws. */
export async function readJobFeed(db: Queryable, job: JobId, after?: JobCursor, limit?: number): Promise<{ events: FeedEvent[]; cursor: string }>;

// apps/web/src/live/timeline.ts (pure; server render and client share it)
export type TimelineItem =
  | { kind: "stage"; from: Stage; to: Stage; cause: Cause; at: string }
  | { kind: "stage_refused"; to: Stage; reason: string; at: string }
  | { kind: "message"; turn: TurnId; messageId: string; role: "assistant" | "thought"; text: string }
  | { kind: "tool"; turn: TurnId; callId: string; title: string; status: "running" | "completed" | "failed"; input: string; output: string | null }
  | { kind: "plan"; turn: TurnId; entries: readonly { content: string; status: string }[] }
  | { kind: "report"; turn: TurnId; report: StageReport }
  | { kind: "pr"; url: string | null; title: string }
  | { kind: "turn"; turn: TurnId; state: TurnState; outcome: TurnOutcome | null; costUsd: number | null }
  | { kind: "notice"; level: string; text: string };
/** Exhaustive switch over FeedEvent["event"]["type"] (feed.unreadable is a warn notice), with explicit no-ops for internal facts (sandbox.*, turn.dispatched, …):
 *  a new event type fails the build until the timeline decides. Message parts concatenate by message_id in part order. */
export function foldTimeline(items: readonly TimelineItem[], event: FeedEvent): TimelineItem[];
```

**The client** renders `initial` from the server, then opens `EventSource(`/api/jobs/${enc(job)}/stream?after=${cursor}`)`. On a reconnect, `EventSource` sends `Last-Event-ID` itself, and the server prefers it over `?after`. The client drops any event whose cursor is not greater than the last one it holds, comparing `(tx, seq)` as BigInts. That covers a reconnect that races the server render.

The pool setting `idle_in_transaction_session_timeout = 30 s` protects the xmin gate from one forgotten transaction. The ingest transaction makes no network call.

### 6. The step 7 seam

**When.** `openPr` is dispatched after every `turn.ended` with outcome `done` (operator decision, 2026-11-24), unless the turn's last `stage.reported` is `waiting` (Phase 2, P2-4): a turn that asked the owner a question opens no PR. A `pr.requested` is not required: it only supplies the title and body. `openPr` collects the change set first. A non-empty diff opens or updates the PR. An empty diff opens nothing, records `pr.failed { reason: "no_changes" }` and moves the job to `waiting` (`pr_result:waiting:<turn>`), so the owner sees a turn that ended without work and why. It is not dispatched on the `pr.requested` line itself, because the agent often keeps working after asking. A tree that is quiet at turn end needs no lock.

**What.** The input is ids only. `openPr` reads everything else from facts, so nothing the agent wrote decides the repo, branch or base (§9).

```ts
// apps/workflows/src/pr/open-pr.ts
export const OpenPrInput = z.strictObject({ job: JobId, attempt: AttemptNumber, turn_id: TurnId, request_seq: z.number().int().positive().nullable() });

// packages/db/src/turns.ts
export interface PrHandoff {
  job: JobId; attempt: AttemptNumber; turn: TurnId;
  repo: RepoFullName;                          // jobs.repo
  base: { branch: string; sha: string };       // attempts.base_branch, attempts.base_sha
  head: { branch: string };                    // attemptBranch(job.key, attempt), never the agent's
  sandboxId: SandboxId; workspace: string;     // attempts
  title: string; body: string;                 // the pr.requested row at request_seq, clipped; with no request, the job title and a body naming the turn
}
export async function loadPrHandoff(db: Queryable, input: OpenPrInput): Promise<PrHandoff>;

// packages/driver/src/host.ts
export interface ChangeLimits { maxFiles: number; maxBytes: number; maxFileBytes: number }
export interface ChangeSet { baseSha: string; files: readonly ({ path: string; mode: "100644" | "100755" | "120000"; contentBase64: string } | { path: string; deleted: true })[]; truncated: boolean }

// packages/github (step 7)
export interface PullRequests {
  /** Git Data API: blobs → tree(base_tree = base.sha) → commit(parent = base.sha) → create or fast-forward refs/heads/<head>
   *  (refuses when the ref's head is not a commit this factory recorded), then find the PR by head or open it. */
  openOrUpdate(handoff: PrHandoff, changes: ChangeSet): Promise<{ number: number; url: string; headSha: string }>;
}
```

`openPr` (step 7) is idempotent without a table:

1. If `pr.opened` for the turn exists, return.
2. Otherwise run `loadPrHandoff`, then `host.changes(base.sha, limits)` (written to a file and downloaded).
3. If the change set is empty, record `pr.failed { reason: "no_changes" }`, `moveStage(waiting)` with the `pr_result` cause (`pr_result:waiting:<turn>`) and return. Otherwise run `openOrUpdate`. It finds the PR by the deterministic head branch, so a repeat after a deploy (where the startTask dedupe doesn't apply) updates the PR instead of opening a second one. A change set that writes a `.factory/setup.json` that does not parse or is a symlink, or an onboarding change set that does more than add that file as a regular file to a base without one, records `pr.failed { reason: "invalid_recipe" }` the same way before any push. A truncated work change set keeps the `truncated` refusal, and a truncated onboarding one is `invalid_recipe` ([architecture](architecture.md) §5.7).
4. When the request claimed screenshots, `host.screenshots(turn, claims)` reads them before `openOrUpdate`, which inspects and stores them ([architecture](architecture.md) §5.9). A store error that is not a permanent refusal throws, so the task retries.
5. Append `pr.opened` (key `pr-opened:<turn>`, with `evidence` when screenshots were claimed) and `moveStage(pr)` with the existing `inferred` cause (`inferred:pr:<turn>`).

The GitHub App token exists on the Workflow side only. The sandbox never holds a write credential, and the driver can't ask for one.

The GitHub App itself:

- It is created through the manifest flow from a dashboard setup page. GitHub posts to `github.com/settings/apps/new` and calls back to `/setup/github-app/callback`, which exchanges `POST /app-manifests/{code}/conversions`.
- Its id and private key are written to both services' env through the Render API, per architecture §10.
- It is installed on `ski043/marshal-factory-demo`.
- Permissions: `contents: write`, `pull_requests: write`, `metadata: read`.

### 7. Kill matrix

**Task-side crash points.** These are named in `apps/workflows/src/turn/crash.ts`. The list is the matrix. Production uses a no-op. Tests throw at the k-th hit. A live check passes `crashAt: "<point>[@seq<N>]"` to `smokeTurn`, which hands it to the one `runTurn` run it dispatches, and that run self-`SIGKILL`s at the point. `parseSelfKill` accepts only `ingest-after-commit@seq<N>`, which fires in the one batch that commits seq N, and the points a run reaches once; a retry reaches the others again with the same arguments and would die again. See the step 5 reconciliation.

| Point | State left behind | The next run (retry, revive or zombie) | Invariant |
|---|---|---|---|
| `after-reserve` | `sandbox.reserved` | `attach_sandbox`: list by name finds nothing, so it creates | 1 sandbox |
| `after-create` | a sandbox exists, no `sandbox.attached` | list by name finds it, so it adopts it | 1 sandbox, none leaked |
| `after-attach` | attached | `prepare_workspace` | |
| `after-prepare` | workspace on disk, no fact | reuses `.git`, records `base_sha` | the base is unchanged (the agent hasn't started) |
| `after-setup-launch` | a pinned recipe's setup running or done, detached | launches again: the code file or the held lock makes the launch start nothing, then it waits for the same code | setup runs once |
| `after-setup` | setup's exit code on disk, no `workspace.set_up` | reads the same code and records it | one `workspace.set_up`; a failure still ends `failed_setup` with no agent |
| `after-input` | `input.json`, turn `pending` | uploads the same bytes, then `turn.started` | |
| `after-turn-started` | `running`, no driver | `follow`: `host.start` spawns it | 1 driver (claim) |
| `after-driver-start` | driver running, nothing ingested | `start` → `running`, then follows from 0 | every line once |
| `ingest-before-commit` | lines read, transaction rolled back | the head is unchanged, so it reads the same lines again | inserted once |
| `ingest-after-commit` | the head advanced in the DB | follows from the new head | no duplicates; effects only on inserted rows |
| `after-finished-ingested` | `driver.finished` stored, no `turn.ended` | `end_turn` | one `turn.ended` |
| `after-turn-ended` | terminal, no PR dispatch | `dispatch_pr` | |
| `after-pr-start` | `openPr` run started, no `pr.dispatched` | `startTask` with the same key returns the same run | 1 `openPr` run |

Only an attempt that pinned a recipe reaches the two setup points. `apps/workflows/src/turn/run-turn.test.ts` kills a recipe job at each of them, and at four earlier points, and checks that it converges on the clean run's events with setup run once. The main matrix runs a repo with no recipe and leaves them out, and its clean run's attempt events are the ones it had before recipes.

**Concurrency** (a zombie task plus its retry, or two revives):

- Lifecycle facts are fenced by the attempt stream version.
- Duplicate sandboxes are resolved by the fenced `sandbox.attached`; the loser terminates its own.
- The driver claim uses `link(2)`.
- Lines are keyed by `seq`.
- Effects run only on inserted rows.
- `turn.ended` and `pr.dispatched` are keyed.

A zombie only wastes compute until the turn ends.

**Everything else:**

| Failure | What happens |
|---|---|
| The driver is `SIGKILL`ed or OOMs | The follower sees no bytes and a dead owner. It prints every complete line, drops the torn tail and exits `lost`. `end_turn` reaps the agent group and records `failed_lost`. The job moves to `failed` (`turn_failed`) |
| The agent crashes | `agent.exit` → `driver.finished agent_exited` → `failed_agent` |
| The driver hangs while alive | caught by the deadline: the stop is sent, then, after one catch-up follow, a reap at `deadline + 2 min` → `stopped_deadline` |
| An exec drops (`ECONNRESET`, 5xx, timeout) | `streamTurn` backs off and reattaches from the committed head |
| A follower is killed | same as a dropped exec |
| A task is killed and the queue doesn't retry | the orphaned follower keeps the sandbox awake for ≤ 10 min, then the sandbox suspends after 15 min idle, which stops the driver. `reviveTurn` dispatches generation + 1, whose first exec starts the sandbox again. The driver reads as lost, and the turn ends `failed_lost` |
| A run is cancelled through the API | no retry; same as above |
| The workflows service is deployed mid-turn | unmeasured (step 5 experiment). Correctness is unaffected, and liveness comes from a retry or revive |
| The sandbox is terminated externally | exec or get returns 404 or 410 from any step that names the sandbox → `failed_sandbox`, with no retry |
| The sandbox suspends mid-turn with no exec | the next exec resumes it, and processes continue intact (S1) |
| Postgres is down during ingest | the transaction fails, and the task throws so the queue retries. Backpressure aborts the exec past 5 000 pending lines. The driver is unaffected |
| A line has a broken envelope | `failed_protocol`, visibly, never an endless retry |
| A line has an unknown type or a bad payload | stored as `line.rejected`; the turn continues |
| A stored row no longer parses in this build (a type removed, or a schema tightened) | the job feed shows it as a warning notice and reads on past it; ingest that would re-read it still throws |
| A line holds NUL or an unpaired surrogate | stored with U+FFFD in its place; the turn continues |
| Two followers commit consecutive reports out of transaction-start order | the reports apply in `seq` order |
| The web LISTEN connection drops | the 5 s poll delivers. The reconnect wakes everyone |
| The browser disconnects or reloads | `EventSource` resends `Last-Event-ID`; the server resumes after it. The client dedupes by cursor |

---

## Synthesis decision

No separate cross-judge ran in this pass. The scoring below is the synthesis judge's own, criterion by criterion, against the brief's rubric.

| Criterion | A: one cursor | B: bounded hops, pull API | C: log is the cursor, one ingest |
|---|---|---|---|
| Correct under kill, retry and duplicate ingest | **Strongest.** Version = seq gives no-gap and no-dup in the DB. Effects run only on inserted rows. Stage `at` from the DB clock. One defect: a parse error throws and wedges the turn across every retry | Line addresses dedupe, and epoch fencing stops zombies. **Defect:** the stage move id is `report:<turn>@<host clock>`, so a re-ingested report gets a new id and can move the stage backwards unless effects are gated on insertion, which the sketch doesn't state | Keys by `n` dedupe. **Defects:** stage `at` is the driver clock, compared to a DB-clock `stage_at`, so skew makes the first report `stale`. Effects re-run on duplicates and rely on `decideStage` skips. The synthesized finish adds a second writer to the turn stream |
| Interface depth | `streamTurn`, `appendTurnLines`, `driverStep` and `nextTurnStep` are deep. But paths, exit codes and the follow command sit in the shared `packages/events` (leakage) | **Deepest host:** `DriverHost` hides the CLI, layout and retries, and `recordTurnFact` hides keys, fencing and effects. The machinery around them is large (hop epochs, anomalies, `exit.json`, heartbeat, `launch.json`) | `ingestLines` and `followToEnd` are deep. `SandboxPort` duplicates step 3's client |
| How hard to do the wrong thing | `append` refuses turn streams. One cursor. One command to start or follow (which can start a driver when you meant to watch) | lint-enforced single writers. `KIND_POLICY` as a total Record | `origin` rejects forged types. `moveStage` is the single caller. Separate `start` and `follow` |
| Existing code changed | catalog moved, `append` return type, `TurnId` moved | catalog grows in db, `jobs.version` | catalog moved, NOTIFY, `TurnId` moved |
| Fit to step 3 and today's facts | assumed `findByName` (it's `listFirstPage({ name })`), an `agent` user (it's `runner`), wrong task option names | the hop budget rested on task start latency (measured 1 to 2 s, so viable). Freezes the agent whenever the pump is down. About 5 400 short execs per 3 h turn | the HTTP MCP path is unverified (stdio is proven). Ran on 10-minute default exec timeouts without noticing |

**Base: Runner A.** A future maintainer can extend it most easily without breaking invariants. The two hardest invariants are structural there: no gaps or duplicates (version = seq plus key), and no replayed effects (inserted-only). They are not conventions someone must remember. Its retry model is the simplest correct one: one pure step function over facts. B's hops solve a problem (pinning a long run through deploys) that revive already bounds. B pays for it with an epoch protocol and a sandbox that freezes whenever no pump reads. C is close to A, but its cursor projection and its driver clock are weaker versions of A's ideas.

**Grafts.**

- **From B:**
  - `DriverHost` as the only import of `@factory/driver/host`. Sandbox layout, CLI flags and exit codes are private to `packages/driver`, which fixes A's leakage.
  - `recordTurnFact` as the single writer of lifecycle facts, with effects in the same transaction.
  - Deterministic ids from the form's `submissionId` and the task's hash (`claimJob`, `turnIdOf`).
  - The empty-after-notify re-reads at 250/500/1 000 ms for the xmin gate.
  - `workspace.prepared { base_sha }` for step 7.
  - `reap` for a lost driver's agent group.
  - `host.changes` for step 7.
  - "Reattach is the normal path", realized as 10-minute follow segments instead of hops.
- **From C:**
  - Separate `start` and `follow` commands. A follower is a pure viewer, so a future `stopJob` that watches can't start a driver.
  - The `{v, seq, at, type, p}` envelope, so a line's `(type, p)` *is* the stored `(type, payload)`.
  - Tiered parsing: a broken envelope ends the turn `failed_protocol`; an unknown type or payload is stored as `line.rejected` to keep `seq` dense. This fixes A's wedge.
  - **No live delta channel.** Messages are coalesced into stored parts, so every line is durable and `seq` is the line number. That deletes `LiveDelta`, the second channel, `LiveCache` and dedupe by part.
  - `moveStage` as the single caller of `decideStage`, plus `job.stage_refused`.
  - The named crash points that make up the kill matrix.
  - `LocalSandbox`, which runs real commands for tests.
  - `idle_in_transaction_session_timeout`.

**Conflicts resolved.**

1. **Cursor.** A uses the stream head. B uses a byte offset from a projection. C uses the projection's `logN`/`logEnd` with an offset hint. **Decision: the stream head.** With every line durable, the follower seeks by counting newlines (milliseconds for megabytes) and checks the next `seq`. No offset is stored anywhere.
2. **Held exec or polling.** A and C hold an exec; B polls every 2 s. **Decision: held, in 10-minute segments.** S1 shows an orphaned exec keeps the sandbox, and so the agent, alive after a task dies. B's polling freezes the agent exactly when the factory is unhealthy.
3. **One long task or hops.** **Decision: one long task (4 h), plus `reviveTurn`** for runs that die without a retry. The same generation-keyed dispatch serves the form, revive, and a later cron. Hops stay a contained alternative (see Alternatives).
4. **The report MCP transport.** A and B use stdio MCP plus a UDS; C uses in-process HTTP. **Decision: stdio plus UDS**, because S3 proved stdio. It is a second bundle entry inside `packages/driver` (B), so the socket protocol stays private.
5. **Where the turn lifecycle lives.** A puts it on the attempt stream; C puts it on the turn stream. **Decision: the attempt stream**, so the turn stream holds only driver lines and version = seq holds. This also matches architecture §4: ownership of an attempt is fenced by its stream.
6. **End of turn.** A uses a terminal line; B and C use `exit.json`. **Decision: the terminal line `driver.finished`** (renamed from A's `turn.ended` to remove the name collision). The task never writes the turn stream; a lost driver is a lifecycle fact (`turn.ended failed_lost`).
7. **Stage clock.** **Decision: the DB `createdAt` of the inserted row** (A).
8. **Stage effects on duplicates.** **Decision: only for inserted rows.** `append` returns `Appended = LogEvent & { inserted }`, so existing callers keep compiling.
9. **Failure cause.** A proposed `turn_failed`; B reused `watchdog`. **Decision: add `turn_failed`** (working stages → `failed`). `watchdog` stays for the reconcile cron, so the timeline says why a job failed.
10. **Catalog.** **Decision: move it to `packages/events`** (A and C) and migrate the callers. `db/catalog.ts` is deleted, with no re-export (one import path).
11. **Agent user.** **Decision: `runner`**, the user step 3 created, spawned with `uid`/`gid`.
12. **Bundling.** **Decision: content-addressed upload at prepare** (`/opt/factory/driver/<sha12>/`), with both SDKs bundled in. There is no snapshot rebuild per driver change and no version coupling to the snapshot's `node_modules`. B's "refuse while a daemon runs" isn't needed, because paths never collide.

**Rejected.**

- From B: the hop epochs, `turn.output`/`turn.anomaly` wrappers, `launch.json`/`heartbeat`/`exit.json`, the pull-based `read` API, and the web never writing control (moot in Phase 1).
- From C: the in-process HTTP MCP, driver heartbeat lines, the synthesized `turn.finished` on the turn stream, the cursor projection updated per line, and `SandboxPort` (step 3's `SandboxClient` is the port, and `LocalSandboxApi` implements its `SandboxApi`).
- From A: the delta lines, protocol paths in `packages/events`, and a follower that starts the driver.

**Open questions settled by step 3's code or today's facts.**

- Find by name: `listFirstPage({ name })`.
- The agent user: `runner`.
- The task option names and `taskRunId` come from the SDK types.
- `getTaskRun` exists, which makes revive possible.
- A sandbox lives 24 h by default.
- The exec default timeout is 10 min, which the segment length accounts for.
- Buffered stdout is capped at 256 KiB, so change sets go through a file.
- Task start takes 1 to 2 s, which makes B viable but not needed.
- The demo repo is private: scratch workspace until step 7.
- Node, not Bun.
- Laptop scripts can't reach the DB, so step 5's live checks run as ops tasks.

---

## Tradeoffs accepted

- We accept that the turn stream version must equal the driver's `seq`, enforced by `appendTurnLines` being its only writer, in exchange for gap detection by `VersionConflict` and a cursor nobody can let drift.
- We accept a newline scan of `events.jsonl` on every reattach, every 10 minutes, in exchange for storing no byte offset anywhere.
- We accept coalesced message parts (≤ 1 s or 4 000 chars) instead of token deltas, in exchange for one line kind, one NOTIFY channel and no client-side delta cache. The timeline moves in steps of about 1 s. The ≤ 1 s budget from storage to browser still holds. The §7 `live` channel can be added later as an extra line kind without changing `v`.
- We accept one driver incarnation per turn, ever. A dead driver fails its turn instead of being restarted, so a log never holds two `seq` sequences.
- We accept one long task run per turn, with a 4 h timeout, that can pin old code through a deploy. In exchange there is no epoch protocol. `reviveTurn` bounds the damage of a run that dies.
- We accept that if a task dies and nothing revives it, the agent freezes about 25 minutes later. The work is paused, not lost.
- We accept a Unix socket between `report-mcp` and the driver, in exchange for a single log writer and a truthful, synchronous tool answer ("Recorded as event 41.").
- We accept that a refused stage report is visible only on the timeline (`job.stage_refused`), not in the agent's tool answer. Checking in the sandbox would copy `STAGE_TRANSITIONS` there.
- We accept that a hung but alive driver is caught only by the deadline in Phase 1, in exchange for not building a heartbeat or watchdog now.
- We accept steps 5 and 6 running in a scratch git workspace, in exchange for not introducing a stopgap GitHub credential before step 7's App.
- Things that look like oversights but are not:
  - `turn.started` is appended *before* the driver can start. The order is "record, then act".
  - `pr.dispatched` comes *after* `startTask`, because the idempotency key makes the act repeatable and the fact holds the run id.
  - `append` still accepts a stale `expectedVersion` when the key already exists. That is the existing quirk that makes re-ingest a no-op.
  - The pure `driverStep` reducer is not premature structure. It is what lets the S3 quirks be tested from recorded frames.

## Alternatives considered

- **Bounded hops with a pull API (B's shape).**
  - It hides the stream state from the host, and a deploy reaches running turns within 15 minutes.
  - It exposes an epoch protocol to every writer, about 5 400 execs per 3 h turn, and an agent that freezes whenever no pump reads.
  - It lost on robustness when the factory is unhealthy. It is contained, though: it would replace `streamTurn` and add a `turn.hop` fact, and the line format, `appendTurnLines` and the step machine would stay.
  - Revisit it if step 5 shows that deploys kill long runs without a retry.
- **A byte-offset cursor in a `turns.log_offset` column** (architecture §5.2 as written, or C's derived projection). It is O(1) to seek, but it adds a second cursor that must agree with the stored rows: either two writes, or one projection update per line. It lost because, once every line is durable and numbered, the stream head already *is* the cursor.
- **Driver in the foreground of the held exec, with stdout as the stream** (the template's `tee -p`). It is the smallest on day one. It has two paths for one stream (first run versus reattach), stdout must survive a vanished reader, and the template's own `pgrep` bug lived in the second path. It lost on "two ways to do one task".
- **Stage reports read from ACP `tool_call` updates instead of a socket.** It needs no IPC. It depends on each harness reporting `rawInput` faithfully, which is unknown for Codex, Cursor and Grok, and the agent would get no validation answer. It lost on harness coupling.

---

## Units and live checks

Each unit is one PR. Each ends in a check against the real platform, not a proxy. The contract a unit must honor is the corresponding section above. A deviation goes into Implementation reconciliation before the unit closes.

### Step 4: driver, report MCP, event union

**Files.**

- `packages/core`: `ids.ts` (`TurnId` moved), `turns.ts` (`StopReason`, `TurnOutcome`, `OUTCOMES`, `outcomeOf`), `stages.ts` (`REPORTED_STAGES` exported, `turn_failed` added), and `prompts.ts`.
- `packages/events/*`, all new: `define`, `limits`, `agent`, `factory` (the four moved specs only), `registry`, `line`, `index`, plus tests.
- `packages/db`: delete `catalog.ts`; migrate `store.ts`, `projections.ts` and their tests to `@factory/events`; `streams.ts` imports `TurnId` from core.
- `packages/driver/*`, all new: `protocol.ts`, `host.ts`, `bin/{main,claim,follow,log,core,shell,acp,claude,report-socket}.ts`, `report-mcp/main.ts`, `scripts/{build,live-turn}.ts`, plus tests.
- `packages/testing`: `local-sandbox.ts`, `fake-acp.ts`, `fixtures/acp/`.
- Build and lint config:
  - `eslint.config.js`: `packages/events` gets the core boundary; `packages/driver/src/bin/**` and `report-mcp/**` may not import `@factory/db` or `@factory/sandbox`; `host.ts` may not import `./bin/**`.
  - `tests/lint-boundary.test.ts`.
  - The root `package.json` gets `build:driver`.
  - `render.yaml`: the workflows `buildCommand` adds `&& bun run build:driver`.

**Contract.**

- §1 for the agent specs.
- §2 in full: line format, commands, exit codes and liveness.
- §3 in full.
- `DriverHost`: `install`, `putInput`, `start`, `follow`, `control`, `reap`. `changes` is a stub until step 7.

**Live check.** Run `bun packages/driver/scripts/live-turn.ts --snapshot snp-… [--record]` on the host, with the values of `incus.env` and `FACTORY_LLM_TOKEN` (a model proxy and a token it admits; since S1 the script no longer puts a key in the sandbox). The snapshot id comes from the `buildBaseSnapshot` run output. The script:

1. Creates a sandbox from the base snapshot under an allow-list of the proxy's host, with no env. It then runs `host.install()` and `putInput()` with the prompt "create hello.txt containing hi, report stage implementing, then call request_pr", in a scratch `/workspace/demo` set up by the script.
2. Runs `host.start` twice concurrently: exactly one reports `started` and the other `running` (this proves `link(2)` on the sandbox filesystem). A third `start` after the end reports `finished`.
3. Runs `host.follow` from 0, aborts the client after the 3rd line, and reattaches from the last seq printed. Asserts:
   - lines are `seq` 1..N, dense, once each;
   - the types include `session.ready`, `prompt.sent`, `tool.started`/`tool.finished` for `ToolSearch` and `factory: report_stage`, `stage.reported { implementing }`, `pr.requested` and `agent.usage` with a cost above 0;
   - the last line is `driver.finished { stop: end_turn }`;
   - every line passes `parseLine` as `event`;
   - `hello.txt` exists, owned by `runner`;
   - `events.jsonl` is root-owned and not writable by `runner`.
4. Starts a second turn with a long prompt, then runs `kill -9 <owner pid>` mid-turn. `follow` exits `lost` and prints every complete line. `reap`, then `ps`, shows no `claude-agent-acp` left.
5. With `--record`, saves the raw ACP frames to `packages/testing/fixtures/acp/claude-0.110.1-*.jsonl`, which become the reducer's fixtures.
6. Terminates the sandbox in `finally`.

### Step 5: Workflow turn task, ingest, kill and retry

**Files.**

- `packages/core`: `turns.ts` (`TurnProgress`, `TurnStep`, `nextTurnStep`) and `dispatch.ts`.
- `packages/events/src/factory.ts`: the new attempt and job specs.
- `packages/db`:
  - `store.ts` (`insertEvents`, `Appended`, refusing turn streams, NOTIFY);
  - new files `turn-log.ts`, `turns.ts`, `stage.ts`, `jobs.ts`, `dispatch.ts`;
  - `projections.ts` (`attempts` and `turns`), `schema.ts` and `drizzle/0005_turns.sql`, and `pool.ts` (the idle timeout).
- `apps/workflows/src`: `index.ts`, `services.ts`, `turn/*` and `ops/{smoke,audit}.ts`.
- `render.yaml`: workflows env gets `ANTHROPIC_API_KEY` (`sync: false`; S1 later moved it to web, see architecture §8), `FACTORY_DEMO_REPO`, and `FACTORY_CRASH_AT` (unset by default).

**Contract.** §4 in full, the kill matrix in §7, and the NOTIFY emission from §5. The NOTIFY ships here, because the store owns it.

**Live check** on the deployed Workflow service. Everything that needs the DB runs as a task, started through the Render API from the laptop.

1. (Built instead: no service env. The crash spec is an argument of the one run, below.)
2. Start `smokeTurn({ prompt, model: "haiku", crashAt: "ingest-after-commit@seq20" })`. It returns `{ job, attempt, turn, runId }`.
3. Watch `getTaskRun` for `runTurn`. The first attempt dies by `SIGKILL` right after the commit that moves the head past seq 20. **Record whether Render starts another attempt.** If it doesn't, start `reviveTurn(turn)` and check that generation 2 runs.
4. When the turn ends, start `auditTurn(turn)`. It downloads `events.jsonl` and compares it to the stream. Expect:
   - file seqs `1..N` equal to stream versions `1..N`;
   - no missing or extra seqs;
   - each idempotency key exactly once;
   - one `turn.ended { done }`;
   - one `job.stage_changed` per inserted `stage.reported`;
   - exactly one generation 1 `pr.dispatched` (none from P2-4 when the turn's last report is `waiting`). Step 5 registers `openPr` as a stub task that returns `{ skipped: "step 7" }`, so `dispatch_pr` runs its real path and needs no config gate. A gate in `nextTurnStep` would choose `dispatch_pr` forever.
5. Repeat once with `DELETE /task-runs/{id}` mid-turn, then `reviveTurn`. The audit must be the same.
6. Optional: deploy mid-turn and record what happens to the running attempt.
7. Write the answers into `docs/spikes/` (retry after kill, deploy mid-turn) and update architecture §1 and §5.2.

### Step 6: dashboard form and live timeline

**Files.**

- `apps/web/src/app/jobs/new/page.tsx` (task textarea; hidden `submissionId` rendered per request), `app/jobs/actions.ts` (`createJob`, `resumeTurn`), `app/jobs/[id]/page.tsx`, `app/jobs/[id]/timeline.tsx`, and `app/api/jobs/[id]/stream/route.ts`.
- `apps/web/src/live/{hub,timeline}.ts` and `services.ts` (`tasks()`, `hub()`).
- `packages/db/src/feed.ts`.
- A link from `app/page.tsx`.
- `render.yaml`: web env gets `RENDER_API_KEY` and `FACTORY_DEMO_REPO`.
- `eslint.config.js`: `apps/web` may not import `append`.

**Contract.** §5 in full, `createJob` as in Usage, and the Resume button (`reviveTurn`), shown when the turn is not terminal and its run's status is terminal.

**Live check** in a browser against the deployed web service:

1. Sign in, submit a task, and land on `/jobs/<id>`.
2. The first agent event appears within 30 s of the submit.
3. Messages, tools and the stage chip stream in live.
4. A dev-only console line reports `receive − createdAt` per event. Over one turn, p95 should be ≤ 1 s.
5. Reload the page twice mid-turn and toggle the network off and on. The final timeline's event count equals `auditTurn`'s stream count, with no duplicates.
6. Repeat with the step 5 crash env set. Either the retry carries on unseen, or the Resume button appears and resumes the turn. Either way the timeline has no duplicate rows.

### Step 7: GitHub App, push and PR

**Files.**

- `packages/github/*`: the App JWT, installation tokens, the manifest conversion, the Git Data API push and pulls.
- `apps/web/src/app/(dashboard)/setup/github-app/{page,callback/route}.ts`.
- `apps/workflows/src/pr/open-pr.ts` and the `openPr` task.
- `packages/driver/src/bin/changes.ts` and `host.changes`.
- `apps/workflows/src/turn/ensure-sandbox.ts`: clone mode through `fetchToken`.
- `packages/db/src/turns.ts`: `loadPrHandoff`.
- `packages/events`: `pr.opened`.
- The stub `openPr` task from step 5 is replaced by the real one.

**Contract.** §6 in full. Branch, base and repo come only from rows. The sandbox never sees a write token. The clone token is removed and verified gone before the agent starts.

**Live check.**

1. Create the App from the setup page, install it on `ski043/marshal-factory-demo`, and run a dashboard task that edits a file and calls `request_pr`.
2. A PR opens from `factory/<key>` against `main`, with the agent's title, and its diff matches the sandbox's change.
3. The job's stage moves to `pr`.
4. Start `openPr` again with the same input: there is no second commit and no second PR.
5. Check the sandbox env and `.git/config` for any GitHub token: there is none.

---

## Test plan

Each test names the defect it catches. Postgres tests use `packages/testing`'s disposable database. "Local sandbox" means `LocalSandboxApi` running the **real** driver bundle with `FakeAcpAgent` replaying recorded frames.

### Step 4

| Unit | Test | Defect caught |
|---|---|---|
| `events/line` | `encodeLine` of a payload with `grüße ✓`, NUL, DEL, U+2028 and a lone surrogate yields only bytes 0x20..0x7E plus the final `\n`, with `length === byteLength`. `parseLine(encodeLine(x))` deep-equals `x` | non-ASCII breaking byte accounting (S1) |
| | Every prefix of a valid line, a raw byte ≥ 0x80, `v: 2`, `seq: 0` and a missing `p` each throw `LineProtocolError` with the right code | a partial or corrupt line ingested as an event |
| | An unknown `type`, and a `stage.reported` with stage `waiting` and no question, both return `rejected` (not a throw) | a version skew wedging the turn |
| `events/registry` | every exported spec is in `EVENT_SPECS`; types are unique; `LINE_SPECS` excludes `line.rejected` and every non-turn spec | a new event missing from storage; a forged `job.stage_changed` in a line |
| | the largest legal payload of each spec encodes under `MAX_LINE_BYTES` | the store rejecting a legal line |
| `core/turns` | `outcomeOf` is total over `StopReason`, and every `OUTCOMES[o].state` is reachable from `running` through `canTurnTransition` | an outcome the projection would refuse |
| `driver/follow` (real processes, temp dir) | A writer appends 540 lines. `follow(after = s)` for s ∈ {0, 1, 59, 539}, cut at a random byte and resumed from the last printed seq, concatenates to seq 1..540, each once | an off-by-one seek; duplicates at the cut |
| | The writer writes 10 lines and half of an 11th, then gets `SIGKILL`: the follower prints exactly 10 and exits `lost` | printing a torn tail; hanging on a dead writer |
| | The writer dies after line 5 with no terminal line: `lost` within 3 polls | the S1 `pgrep` hang |
| | `owner.json` names a live pid with different start ticks: treated as dead | a recycled pid keeping a lost turn alive |
| | Terminal line written, writer alive 10 s longer: `finished` at once | waiting for process exit instead of the line |
| | Owner absent: `not_started`. `--max-ms 500`: `paused`, and a reattach from the printed seq continues exactly | a follower that starts things; a segment that loses lines |
| `driver/claim` | 20 concurrent `claimTurn`: exactly one `claimed`. Two concurrent `start` against a fake agent bin: one agent spawn (counted by a marker file) | two drivers on one turn |
| `driver/log` | `seq` dense over 10 000 writes; `open` refuses a non-empty file | a second incarnation renumbering a log |
| `driver/core` (recorded fixtures) | the step 4 recording replays to `session.ready`, `prompt.sent`, tool pairs, `stage.reported`, `pr.requested`, `agent.message` parts whose concatenation equals the chunks, one `agent.usage`, and `driver.finished end_turn` | lost or reordered agent output |
| | a `session/load` replay emits nothing until the load response | history re-logged as new events |
| | a cancelled prompt's tokens come from `_meta.quota.model_usage`, not zeros | zero-token cancelled turns |
| | `stop` → `session/cancel`; a `tick` past `killAt` → `killAgent` then `driver.finished stopped`, with no `prompt.sent` after | a stop that never ends a hung agent |
| | a `set_mode` error → `driver.notice error`, `driver.finished error`, and no `session/prompt` | running unattended in `auto` on a broken snapshot |
| | an unknown update kind twice → one `driver.notice` | silent ACP drift |
| `driver/report-socket` | an invalid `report_stage` gets `{ ok: false }` and writes no line. A valid one gets `{ ok: true, seq }`, and line `seq` is that `stage.reported`, written before the reply | the agent told "recorded" for a dropped report |
| `driver/host` (local sandbox) | install twice uploads once; `putInput` twice gives the same bytes; `follow` maps every exit code; a dropped exec surfaces as `dropped`, not a throw | the host leaking exec semantics to callers |

### Step 5

| Unit | Test | Defect caught |
|---|---|---|
| `core/nextTurnStep` | one case per table row, plus adjacent pairs (`reserved` with `pending`, `attached` with `running` past the deadline, terminal `done` without `pr.requested` (still `dispatch_pr`), terminal `done` and dispatched) | a retry choosing a step that repeats a side effect |
| `core/decideRevive` | terminal → done; run `running` → alive; run `failed` or `canceled` → generation + 1; no dispatch → generation 1 | a revive starting a duplicate live run, or never resuming |
| `db/store` | `append` returns `inserted: false` for a repeated key and `true` otherwise. `append` on `turn:` throws and names `appendTurnLines`. A spec on the wrong stream kind throws | effects running twice; a second turn-stream writer |
| | a listener gets one `events` notify (the job id) for a committed 50-row batch and none for a rolled-back one | dashboards waking on events that don't exist |
| `db/turn-log` | seq 1..10, then 5..15: versions 1..15, each key once, `inserted: false` for 5..10 | duplicate rows on re-ingest |
| | 1..3, then 5: `VersionConflict`, head stays 3 | a silent gap |
| | two transactions ingest 1..50 concurrently with interleaved commits: the stream holds 1..50 once, and the union of their `inserted: true` sets is exactly 1..50 with no overlap | effects in both a zombie and its retry |
| | `line.rejected` stored at seq k, then a parsed event at seq k: `inserted: false`, no throw | two builds wedging each other |
| `db/stage` | apply, skip (already applied, stale, earlier attempt) and refuse each produce the right event or none. A replayed old report after a newer one moves nothing | the stage moving backwards |
| `db/turns` | each `recordTurnFact` twice → `already`, one row. A stale `attemptVersion` → `conflict`. `turn_ended failed_lost` moves the job to `failed` once | double lifecycle facts; double failure moves |
| `db/jobs` | `claimJob` twice, and concurrently, gives one job, one attempt and one turn with the same ids | a double submit creating two jobs |
| `db/projections` | a full turn's facts and lines, then `rebuild()`: the `turns` and `attempts` rows are equal before and after | projection logic that depends on the live path |
| `workflows/ingest` (PG) | the same batch twice: no new rows. A line naming `job.stage_changed` is stored as `line.rejected`. A transaction forced to fail after the append leaves no rows and the same head | duplicates; forged factory events |
| `workflows/runTurn` kill matrix (PG + local sandbox + real driver) | Run clean and record the event list. Then for each `CRASH_POINT` and k ∈ {1, 2}, throw at the k-th hit and call `runTurn` again until it returns. Assert: the same event list (types and seqs), no duplicate key, `turns.state` terminal, exactly 1 sandbox created (counted by the fake), exactly 1 agent spawned | **the brief's central requirement** |
| | Zombie: two `runTurn` calls concurrently to the end → the same assertions | a killed-but-alive task and its retry double-applying |
| | Duplicate create: both runs create before attaching → one `sandbox.attached`, the other sandbox terminated | a leaked sandbox |
| | Silent death: `SIGKILL` the driver mid-turn → `failed_lost`, job `failed` (`turn_failed`), the agent group reaped | a task waiting on a dead driver |
| | Deadline in the past → `control/deadline.json` uploaded once even across a crash, outcome `stopped_deadline` | a fresh deadline per retry |
| | Exec dropped at every chunk boundary (`FakeSandboxApi.failNext` plus the local sandbox) → the stream equals the log | lost events at reattach |

### Step 6

| Unit | Test | Defect caught |
|---|---|---|
| `db/feed` | every stored type parses into `StoredEvent`; internal rows stay included and typed | a timeline crashing on a new type |
| `web/live/timeline` | parts `m1#0`, `m1#1` and a replayed `m1#1` (same cursor, dropped by the client) → one message with the concatenated text. A tool start then finish → one tool item `completed` | duplicate text; split tool rows |
| | removing one `case` fails `tsc` (a type test) | a new event the dashboard silently ignores |
| `web/stream route` (PG + hub) | 30 events: connect, read 10, disconnect, reconnect with `Last-Event-ID` of the 10th, read to the end → 30 cursors once each, in order | duplicates or gaps across a reconnect |
| | a notify wakes within 100 ms; with LISTEN disabled, the 5 s poll delivers; an event committed while an older transaction stays open appears within 1 s of that transaction ending (the re-read schedule) | depending on notify delivery; the xmin gate stalling the feed |
| | no session → redirect to sign-in; a person who is not admitted → refused; an invalid cursor → 400 | a live feed that bypasses the admission check |
| `web/actions` | `createJob` with the same `submissionId` twice → one job, one dispatch key | a double submit |

### Step 7

| Unit | Test | Defect caught |
|---|---|---|
| `driver/changes` (local sandbox) | an add, a modify, a delete, an exec-bit change and a symlink against a base → the right modes and contents. Past `maxFiles` or `maxBytes`: `truncated: true` | a wrong tree pushed |
| `github/push` (fake GitHub) | a fresh branch creates the ref. A repeat with the same tree → no new commit. A ref whose head is unknown → refused. A collaborator's head carrying the set's own trailer (plain, claiming the bot, or signed by GitHub's web editor) → refused | overwriting human commits; duplicate commits; a forged trailer |
| `github/pulls` (fake GitHub) | a set touching any path under `.github`, in any case or spelling, written or deleted → `github_files` with no GitHub call; the fake rejects a workflow ref write | an agent editing CI or the repo's GitHub config |
| `openPr` stage | reported `waiting`, then a PR → `pr`; at `pr`, a later turn reverts everything → `waiting`; `decideStage` applies `pr_result` from every non-terminal stage | a PR outcome refused as an illegal move |
| `openPr` text | a blank requested title and body → the job's title and the factory's body; a 400-character job title → 256 | a PR that never opens because of its title |
| `openPr` | `pr.opened` exists → no GitHub calls. A crash after `openOrUpdate` and before `pr.opened` → a repeat finds the PR by head, with one PR | a second PR after a retry or deploy |
| `loadPrHandoff` | a `pr.requested` body naming another repo or branch changes nothing in the handoff | the agent choosing the push target (§9) |
| `ensure-sandbox` clone | after prepare, `.git/config` and the sandbox env hold no token | a credential left for the agent |

---

## Implementation reconciliation

*Record each accepted deviation from the signatures above, its acceptance source, and why the shared contract still holds, before closing the unit that made it.*

### Step 4 (driver, report MCP, event union)

Acceptance source for every row: the step 4 owner, checked by the unit's tests and the live check of 2026-11-24 (`packages/driver/scripts/live-turn.ts`). Each row keeps the §2 line contract and the §3 process model intact.

| Contract | Built | Why |
|---|---|---|
| `driver.js`, `report-mcp.js`, `FACTORY_ROOT` env | `driver.mjs`, `report-mcp.mjs`. The driver derives the root from its own path (`<root>/driver/<sha12>/driver.mjs`), so there is no root env | ESM without depending on a `package.json` above the bundle. The host decides the root once, at upload |
| `acp.ts` is "the ACP SDK connection"; both SDKs are bundled | `acp.ts` is newline-delimited JSON-RPC over the agent's stdio (`AcpConnection`, `classify`). `report-mcp` is a hand-written stdio MCP server (`initialize`, `ping`, `tools/list`, `tools/call`). The bundles carry only zod | The reducer already owns request ids and methods, so the SDK's typed builder would be a second id layer between it and the wire, and the raw frames are exactly what the fixtures record. The model API refuses a top-level `oneOf` in a tool's input schema, so the tool schemas are flat JSON Schema and `StageReport` checks the waiting-needs-a-question rule after the call; the MCP SDK's zod-shape registration doesn't fit that. Verified live: Claude Code found both tools through `ToolSearch` and called them |
| `report.sock` at `turns/<t>/report.sock` | Same path, but both ends `chdir` to the turn directory and use the relative name `report.sock` | `sun_path` holds 104 (macOS) to 108 (Linux) bytes, and a 200-character turn id overflows it |
| `tool_call` → `tool.started` | `tool.started` waits for the first update with a non-empty `rawInput`, or for the tool's end. Diffs from progress updates carry over to `tool.finished`, with paths relative to the checkout | Measured: Claude announces every tool with `rawInput: {}` and a placeholder title (`Terminal`, `Preparing file…`), streams the input in later updates, and sends the diff in a progress update, not the terminal one. Without this the timeline would show `Terminal {}` for every command and no diffs |
| `tool.finished.diffs[].path` max 1000 | `PATH_MAX = 300` | The largest legal `tool.finished` (50 diffs, every unit escaped to 6 bytes) must stay under `MAX_LINE_BYTES`; 1000 made it 300 KB. The registry test proves every spec's largest payload fits |
| `LineProtocolError` codes | Adds `bad_event`, thrown only by `encodeLine` when the driver builds an event that breaks its spec | `LogWriter` turns it into a `driver.notice` at the same seq (or a minimal `driver.finished error`), so the log stays dense |
| `DriverInput` | `now` on `acp.update` and `control`; `boot` carries `mcp` (the report server spec); `report` carries `replyTo`; new `control.rejected`; phase `booting`; `acp.permissionReply.optionId` is nullable (cancelled) | The coalescing timer and the kill deadline need the time of the input; the reducer can't know the bundle path or the socket connection; a control file that never parses must reach the log as a notice |
| "the agent's process group" for reap and `killAgent` | `agent.pid` is `{ pgid, uid }`. One function, `killAgentProcesses` in `bin/processes.ts`, owns "everything the agent started": the agent group, every descendant of it, and every process of the agent's uid. It SIGSTOPs them until no new one appears, then SIGKILLs them. `killAgent` runs it synchronously, so every agent process is dead before `driver.finished` is written. `reap` freezes the other-group processes, gives the agent group and the driver's group their 5 s SIGTERM grace, then runs it (`ReapResult.strays`) and stops Docker's unit (`stopContainers`), whose containers run as other uids. ESRCH from any signal means the group is already gone and never skips the sweep | Measured: Claude runs each Bash tool command in its own process group (`bash` pgid 901, `sleep` pgid 902 under agent pgid 827), so a group kill misses them. The agent user runs nothing but this sandbox's one turn. Without an agent user (local tests) only descendants are found, so a tool that the agent's exit orphaned before a reap is missed |
| `agent.exit` → `agent_exited` (§3 rule 9) | During `cancelling`, `agent.exit` finishes `stopped` with `stopped_by` set to the stop's control id | A stop or deadline that ends the agent is a cancellation, not a crash: `outcomeOf` reads `stopped_deadline` or `cancelled` |
| `DriverOutput` `exit`; `driver.finished` as an `emit` (§3 rules 7 to 9) | `exit` is `end { event }`, and `end` is the only output that carries `driver.finished`: `emit` takes every event but that one. On `end` the shell sweeps the agent first, then writes the line. An agent that is still alive gets `stopAgent` with its 2 s SIGTERM grace. One that has exited, or that `killAgent` killed, gets `killAgentProcesses` for its strays. Every ending sweeps, `end_turn` too | The sweep goes by uid, so once the host sees the terminal line it may start the next turn, and a sweep after the line would kill that turn's agent. Without it, a crash or an exit during `cancelling` left the agent's tools running, and so did a background server after `end_turn` |
| The report socket (§3) | A connection that hasn't sent its whole request line within 5 s is closed. A request over `REPORT_REQUEST_MAX_BYTES` is refused even when its newline arrives in the same chunk. Shutdown answers pending requests, then closes the server and destroys every open connection | A `runner` process could otherwise hold a silent connection open and keep the driver alive after its turn ended |
| Liveness: boot id + start ticks | Also dead when `/proc/<pid>/stat` shows state `Z` or `X` | A SIGKILLed driver whose parent never reaps it stays a zombie with the same start ticks |
| `StartResult` | `started` and `running` carry the owner's `pid` | The live check compares the two concurrent starts' pids, and a caller can name the driver it attached to |
| `DriverHost.follow` result | `FollowEnd` adds `gone` (404/410) and `dropped` (any other exec failure, never thrown) | §4.3 needs both; the host is where exec semantics end |
| `ControlMessage.control_id` max 100 | A file-name-safe id (`[A-Za-z0-9][A-Za-z0-9_.-]{0,99}`) | It names `control/<id>.json` |
| — | `TurnInput.cwd` keeps its `/workspace/<name>` rule. Tests move `/workspace` with `FACTORY_WORKSPACE_ROOT`, swap the agent with `FACTORY_AGENT_COMMAND`, and drop the user switch with `FACTORY_AGENT_USER=`, and shorten the 30 s cancel grace with `FACTORY_CANCEL_GRACE_MS`; all four are read only in `bin/main.ts`. `FACTORY_ACP_RECORD=1` (set by `DriverHostOptions.record`) records frames to `turns/<t>/acp.jsonl` | Production sets none of them |
| — | `DEADLINE_CONTROL_ID = "deadline"` lives in `core/turns.ts` | `outcomeOf` and step 5's deadline upload must agree on it |
| Fixtures `claude-0.110.1-*.jsonl` | `claude-0.110.1-turn.acp.jsonl` (raw frames plus `report` records), `claude-0.110.1-turn.events.jsonl` (that turn's live log), `claude-0.110.1-lost.events.jsonl` (the killed turn) | The reducer test replays the frames and must reproduce the live log; `FakeAcpAgent` replays them for the host tests |
| Open question: does `link(2)` misbehave on the sandbox filesystem? | Settled: two concurrent `start`s on Render gave exactly one `started` and one `running` with the same pid, and one driver process | Live check, 2026-11-24 |

### Step 5 (Workflow turn task, ingest, kill and retry)

Acceptance source for every row: the step 5 owner, checked by the unit's tests (`packages/core/src/turn-step.test.ts`, `packages/db/src/{store,turns}.test.ts`, `apps/workflows/src/turn/{ingest,run-turn}.test.ts`) and the live checks of 2026-11-24 ([spike 02, S6](archive/spikes/02-live-results.md)). Each row keeps the §4 invariants: the stream head is the only cursor, one writer per stream or fact, and effects only for inserted rows.

| Contract | Built | Why |
|---|---|---|
| `nextTurnStep(p, now)`; `turn.state`, `deadline` and `outcome` as separate fields | `nextTurnStep(p)`. `turn.life` is `{ phase: "pending" } \| { phase: "running"; deadline } \| { phase: "ended"; outcome }`, and `turnStateOf(life)` derives `TurnState` | No row of the table reads the clock: the deadline decides inside `streamTurn`. The union makes "running without a deadline" and "ended without an outcome" unrepresentable |
| `FACTORY_CRASH_AT` service env, self-kill "once" | A second `runTurn` argument `{ crashAt }`, passed only by `smokeTurn` through `dispatchTurn(…, { ops })`. `parseSelfKill` accepts only `ingest-after-commit@seq<N>` and the points a run reaches once, and `selfKillAt` fires at the ingest point only for the batch whose seq range holds N | A service env would kill every run on the service until another deploy, and "once" would need memory across a `SIGKILL`. The batch that holds seq N commits once, so a retry or a revive passes the point alive. A retry reaches `after-prepare`, `after-input`, `ingest-before-commit` (rolled back), `after-finished-ingested` and `after-pr-start` (the deduped start returns the same run) again, so those are refused |
| `dispatchTurn(db, tasks, turn, generation?)`; `reviveTurn` returns `{ dispatched }` | `dispatchTurn(db, tasks, turn, { generation, ops })`; `reviveTurn` returns `{ dispatched, runId }` | `ops` carries the argument above; the run id lets a caller watch the revived run |
| Migration `0005_turns` | `0007_turns` | Step 3 took 0005 and 0006 |
| `insertEvents` dedupes by key through `on conflict do nothing` | A keyed insert runs in a savepoint. A keyed insert that loses its race on the `(stream, stream_version)` index, rather than on the key, returns the winner's row | Measured: two concurrent `claimJob`s failed with `VersionConflict`, because Postgres checks the arbiter index before the insert and the other unique index after it. The same race exists between a zombie and its retry ingesting one line |
| `append` refuses turn streams | `append` also refuses the lifecycle facts (`sandbox.*`, `workspace.prepared`, `turn.started`, `turn.ended`, `pr.dispatched`: "written only by recordTurnFact") and `job.stage_changed` / `job.stage_refused` ("written only by moveStage") | The single writers are enforced at runtime, not by convention; `insertEvents` stays internal to `packages/db` |
| Stage keys `stage:<move_id>`, `stage-refused:<move_id>` | `stage:<job>:<move_id>`, `stage-refused:<job>:<move_id>` | Idempotency keys are global and a move id is unique only within its job |
| Ingest retries a batch 3 times on a job-stream `VersionConflict` | No retry: any failed commit stops the ingester, `streamTurn` throws, and the run retries from the stream head | `moveStage` holds the job row `FOR UPDATE` while it reads the job stream's head, so that conflict can't happen |
| A protocol error ends the turn `failed_protocol` | Lines before the bad line still commit before the turn ends, so `last_seq` covers every good line | The good lines are part of the turn |
| `prepare_workspace`: reuse an existing `.git` | The prepare script also takes a lock directory (stale after a minute) | Measured in the zombie test: two runs preparing one checkout at once failed `git init` ("File exists"), and two first commits would give two base shas |
| Adopt, then `waitUntilRunning` | `waitUntilRunning` only when the sandbox is `creating` | Polling never resumes a suspended sandbox; the next exec does |
| `DriverHost` with `install`, `putInput`, `start`, `follow`, `control`, `reap` | Adds `readLog(turn)` | `auditTurn` needs the whole file, and buffered exec keeps only 256 KiB |
| Workspace `/workspace/<name>` | `/workspace/<job key>`. `TurnDeps.workspace` names the sandbox's root and the agent user; tests move both | The driver already remaps `/workspace` with `FACTORY_WORKSPACE_ROOT` in tests |
| `turn.requested.prompt` holds the prompt | It holds the owner's task text; `turnPrompt(kind, task)` is applied when `input.json` is built | The factory preamble is code, not a fact; a retry before `turn.started` uploads the current build's preamble, which is what the driver will run |
| `render.yaml`: `FACTORY_DEMO_REPO` on the workflows service | Not added; `smokeTurn` defaults to the demo repo and takes `repo`. The workflow slug comes from `FACTORY_WORKFLOW_SLUG` or a lookup of the service named `factory-workflows` | Step 5 has no other reader. The deployed service also lacked `&& bun run build:driver` in its build command (it was not synced to `render.yaml`); step 5 set it through the API |
| `auditTurn` compares the log and the stream | It also checks one stage move per report, one `turn.ended`, exactly one generation 1 `pr.dispatched` for a done turn that opens a PR and none for a done turn whose last report is `waiting` (`turnOpensPr`; Retry PR generations are not counted), the `jobs` and `turns` projections, and that `ps -u runner` is empty once the turn has ended | The audit is the live checks' proof |
| `pr.opened` | Not added | Step 7 |
| `end_turn` reaps when the result was `lost` or the hard deadline | It reaps for every sandbox-side end except `sandbox_gone` | A protocol error or a refused start can leave a live driver and agent spending money after `turn.ended` (found in review) |
| `host.start`, then follow | `streamTurn` retries a `start_failed` up to 5 times with the reattach delay before ending the turn `failed_start` | `host.start` reports a dropped exec as `start_failed`, so one blip on a revive would fail a turn whose driver is running (found in review) |
| A failed commit stops the ingester | A failed commit replaces an earlier protocol stop | Otherwise a commit that failed after a protocol error ended the turn `failed_protocol` short of the good lines (found in review) |
| A line with an unknown type or a bad payload is stored as `line.rejected` | `parseLine` also replaces NUL and unpaired surrogates, in values and keys, with U+FFFD before anything is stored. The driver and `clip` cut at code-point boundaries (`codePointCut`), so an emoji across the 4,000-unit message split stays whole | Postgres `jsonb` refuses `\u0000` and lone surrogates, so one such string failed its batch on every retry and the turn stopped at that line. `auditTurn` reads the log through `parseLine`, so it compares the same text (found in review) |
| A gone sandbox (404 or 410) → `sandbox_gone` | `host.start` returns `{ kind: "gone" }` (type `HostStart`), and `runTurn` ends the turn `failed_sandbox` on a 404 or 410 from any step that names a sandbox: prepare, start, and follow with its reap and deadline stop. Other errors still throw | `host.start` folded a 404 into `start_failed`, so the run retried five times, then the reap threw the same 404 and every retry and revive repeated it while the turn stayed `running` (found in review) |
| A reap at `deadline + 2 min` → `stopped_deadline` | Past the hard deadline the run still makes one short follow from the committed head. A terminal line ends the turn with its real outcome; otherwise the turn ends `stopped_deadline` and is reaped | A run revived after the deadline recorded `stopped_deadline` over a driver that had already written `driver.finished end_turn`, and dropped its output and PR handoff (found in review) |
| `decideStage` skips a move older than the job's `stage_at` | Two reports of the same turn compare by line `seq` (`reportMoveId(turn, seq)`); other moves still compare `at` | `at` is the line's `created_at`, fixed when its transaction starts. With two followers overlapping, the transaction that started first can commit the later line, and its report was skipped as stale (found in review) |
| `prepare_workspace` runs `host.install()` | The host installs its bundle once per instance before its first `start`, `follow` or `reap`; `prepareWorkspace` and `streamTurn` don't install | The bundle path is its content hash, and a revive skips `prepare_workspace` once the workspace fact exists, so a run on a newer build invoked a bundle the sandbox never received (found in review) |
| `loadTurnProgress` reads the facts and the head | In one read-only repeatable-read transaction; it takes a `Db`, not a `Queryable` | A `driver.finished` another follower committed between the terminal-line read and the head read gave a head past an unseen terminal line, and the run followed empty segments until the hard deadline (found in review) |
| `claimJob(db, draft)` stores the task | `claimJob` parses `JobDraft`: the task is at most `TASK_MAX` (`TEXT_MAX` minus the longest preamble and opener) and the model at most `MODEL_MAX` (100, shared with the driver's `TurnInput`); a bad draft throws a `ZodError` and claims nothing. A stored turn whose input the driver would still refuse ends `failed_start` at `start_turn` (`turnInputIssue`) | `turn.requested` allowed 16,000 characters of task, the driver's limit for the whole prompt, so a long task was claimed and then every run threw while the turn stayed `pending`. The form in step 6 should bound its task with `TASK_MAX` (found in review) |

Guard breaks run once for this unit (each reverted at once):

- Without the per-line key, the re-ingest test fails: line 5 again is a `VersionConflict`, so a reattach would wedge the turn.
- Without the version fence, the gap test fails: a skipped line resolves instead of rejecting.
- Without "effects only for inserted rows", no test fails, because `moveStage`'s per-move key turns a replayed move into a no-op. With that key also removed, the re-ingest test fails with two extra `job.stage_changed` rows. The two guards back each other up.
- Without the single-writer check in `append`, the store test fails: `append(turn.ended)` reaches the projection instead of being refused.

Guard breaks for the review round of 2026-11-24 (each reverted at once):

- Without `storable` in `parseLine`, the ingest test fails with "unsupported Unicode escape sequence". Without `codePointCut` in the driver, the split test finds a lone surrogate.
- With `host.start` folding a 404 into `start_failed`, the host test gets `start_failed`. With `runTurn` catching a 404 only for prepare and start, the vanished-before-reap test throws `sandbox ... not found`.
- With the hard-deadline return back before the follow, the late-revival test ends `stopped_deadline` instead of `done`.
- With `decideStage` comparing `at` for same-turn reports, the overlapping-ingesters test leaves the job at `implementing`.
- Without the host's install before a driver command, the newer-build test fails with "Cannot find module".
- With `loadTurnProgress` outside the repeatable-read transaction, the concurrent-follower test sees head 3 with `finished` null.
- With `JobDraft` bounded by `TEXT_MAX`, the claim test claims a task too long to start. Without `turnInputIssue` in `start_turn`, the stored-long-task test throws a `ZodError`.

### Step 6 (dashboard form and live timeline)

Acceptance source for every row: the step 6 owner, checked by the unit's tests (`packages/core/src/cursor.test.ts`, `packages/db/src/feed.test.ts`, `apps/web/src/live/{stream,timeline}.test.ts`, `apps/web/src/jobs/start-job.test.ts`, `apps/web/src/proxy.test.ts`, `tests/lint-boundary.test.ts`) and the live checks of 2026-11-24 below. Each row keeps §5: a notify carries only the job id, every reader reads from its own cursor, and every rendered row folds from stored events.

| Contract | Built | Why |
|---|---|---|
| `app/jobs/new/page.tsx` and `app/jobs/actions.ts` | The form is on `/` (`app/(dashboard)/page.tsx`, `new-job-form.tsx`). The actions live in `src/jobs/actions.ts`, and `startJob` in `src/jobs/start-job.ts` | The operator's brief puts the form on the job list. The `(dashboard)` route group shares the header and the owner gate, and it owns the `/jobs` segment, so the actions sit outside `app/` |
| `createJob` calls `dispatchTurn` | `startJob` calls `claimJob`, then `reviveTurn`, which starts a run only when none is alive. A failed start is logged, and the page offers Resume | A second submit of the same form then starts nothing. Render's 24 h dedupe would cover it, but the local Workflows dev server does not dedupe, and a form resubmitted after 24 h would start a second generation-1 run |
| The task is bounded by `TEXT_MAX` | `NewJobForm` caps the trimmed task at `TASK_MAX`, which `claimJob` enforces since the step 5 review | An over-long task gets a form message, not a `ZodError` 500 |
| `FeedEvent.seq: number \| null`; `readJobFeed` returns `cursor: string` | `FeedEvent.streamVersion` on every event; `FeedPage.cursor` is a `JobCursor`. `JobCursor`, `JOB_START`, `formatCursor`, `parseCursor` and `isAfter` move from `db/read.ts` to `core/cursor.ts` | The browser compares cursors as integers and cannot import `packages/db` |
| `foldTimeline(items, event)` | `foldFeed(view: JobView, events)`. `JobView` carries the header (title, repo, prompt, stage, turns with state, outcome and cost) and the items; the fold drops an event at or before `view.cursor` | The header is live too, the browser folds one batch per animation frame, and the dedupe is tested where it lives |
| `TimelineItem` | Adds `queued` (from `job.claimed`); `turn` has a `mark` (`requested`, `started`, `resumed` for generation > 1, `ended`); `pr` carries the request. `job.stage_changed` with cause `report` moves the header but adds no row, because the report card is that row. `permission.decided` adds a row only on deny | Each row maps to one stored event; the duplicate stage row read as noise in the live check |
| SSE auth: no session → redirect to sign-in | The proxy and the route answer an API path with 401; pages still redirect | `EventSource` can't follow a redirect to an HTML page. A 401 ends the stream cleanly |
| Re-reads "at 250, 500 and 1 000 ms" | Absolute times after the wake: gaps of 250, 250 and 500 ms | As written |
| `JobHub` | Adds `close()` | Tests and shutdown |
| The Render adapter lives in each app's `services.ts` | `workflowSlug` and `renderTasks` live in `@factory/sandbox` (`src/workflows.ts`); the web resolves the slug on its first task start, not at boot | One status map for both apps |
| Resume shown at render | Also re-checked every 15 s by the `canResume` action while the turn is open | A run that dies while the page is open shows Resume without a reload |
| Dev-only console line for `receive − createdAt` | Every build keeps `window.__factoryFeedLag` (hand-to-React time minus `created_at`, per event); dev builds also log it | The operator can read the numbers on production |
| `eslint.config.js`: web may not import `append` | It may not import `append`, `appendTurnLines`, `recordTurnFact` or `moveStage`. A local rule, `factory/actions-require-principal`, makes the first statement of every exported function in a `"use server"` module `await requirePrincipal()` or `await requireCan("<action>")` (the sign-in action is exempt) | The action gate is enforced by the build. A request-level test would need module mocks that leak across bun's single test process |
| Stop | Not built | Phase 1 has no path from the web to a sandbox control; `host.control` is Workflow-side only |
| — | `revivalDecision(db, tasks, turn)` in `db/dispatch.ts` returns the decision `reviveTurn` acts on | The page needs the decision without the dispatch |
| — | `apps/workflows/src/dev/local.ts`: `render workflows dev -- bun apps/workflows/src/dev/local.ts` runs the real `runTurn` on a local database, with `LocalSandboxApi` and the recorded ACP fixture | The live check drives the dashboard end to end on a laptop; the web reaches it through the Render SDK with `RENDER_USE_LOCAL_DEV=true` |

Guard breaks run once for this unit (each reverted at once):

- Ignoring `Last-Event-ID` fails the reconnect test (40 cursors expected, duplicates received) and the malformed-cursor test.
- Without the re-reads after an empty wake, the xmin test times out: the event waits for the 5 s poll.
- Without the owner check in the route, the signed-out and refused-session tests get 200.
- Without the cursor check in `foldFeed`, a replayed message part doubles the text.
- Removing one `case` from the fold's switch fails `tsc` (`not assignable to type 'never'`).
- Claiming from a fresh id instead of `submissionId` fails both double-submit tests.
- Dropping `await requirePrincipal()` from `canResume` fails `bun run lint`.

**Live checks, 2026-11-24.**

- Production (`factory-web` and `factory-workflows` deployed from this branch): signed out, `/` and `/jobs/<id>` redirect 307 to `/sign-in`, the stream gets 401 with or without `?after=` and with a forged session cookie, and a server-action POST redirects 307. `workflowSlug` resolves `factory-workflows-6r0b` from the Render API. The signed-in flow on production is the operator's check.
- Local, end to end (Chrome through Playwright, `next start`, local Postgres 17, `render workflows dev` with the local service, fixture delay 700 ms): submit, land on the job page in 285 ms, first tool row 9.6 s after submit, two reloads mid-turn, a 4 s network cut under the open stream (Reconnecting shown, Live again 79 ms after the network returned). The final page held 14 rows from 42 events; the database held 42 events for the job; every row key is a stored cursor and none repeats; the 27 events received after the last reload had no duplicate cursor.
- Feed latency (hand-to-React time minus `created_at`), 25 live events after the last reload: p50 23 ms, p95 33 ms. It counts the commit, the NOTIFY, one `readJob` round trip, the SSE write and up to one animation frame of batching (16.7 ms), which is the largest part. It does not count the ingester's batching (up to 250 ms or 50 lines) before the transaction opens, because `created_at` is the transaction's start. The two events committed during the cut arrived 2.1 and 2.7 s late, which is the cut.
- Submit to first agent event, locally: the claim and dispatch took 184 ms and `turn.started` came at 445 ms; `session.ready` at 6.0 s and the first `tool.started` at 9.4 s are the fixture's replay delay (700 ms per recorded frame), not the factory. On production, sandbox create from the snapshot and Claude Code's boot bound it; unmeasured here.

Deviations from `docs/architecture.md` to reconcile there in the unit that builds them. Step 4 reconciled §3 (packages), §5.2 (the driver half of step 4 and the paragraph after it), §6.1, §6.2 and §7 (no live channel). Step 5 reconciled §1, §4 (`turns` has no log offset), §5.1 (`claimJob`, `attachSandbox` and `prepareWorkspace` are functions; `reviveTurn` and the ops tasks are added) and §5.2 (the step loop). Step 6 reconciled §7 (the hub, the re-reads and the 401) and §10 (the web resolves the slug on its first task start). The list as it stood:

- §1 and §5.2: the driver is detached, and the held exec is a pure viewer in 10-minute segments (`start` and `follow` replace `turn --from`).
- §4: there is no `turns.log_offset`. The cursor is the turn stream head.
- §5.1: `claimJob` and `ensureSandbox` are functions, not tasks. `reviveTurn` and the ops tasks are added.
- §6.1: turn directories are keyed by turn id under `/opt/factory/turns`.
- §6.2: the commands are `start`, `run`, `follow`, `reap` and `changes`.
- §3: `report-mcp` becomes a bundle entry inside `packages/driver`.
- §7: there is no `live` delta channel in Phase 1.

### Step 7 (GitHub App, push and PR)

Acceptance source for every row: the step 7 owner, checked by the unit's tests (`packages/github/src/{app,http,pulls,manifest}.test.ts`, `packages/db/src/github-app.test.ts`, `packages/driver/src/host.test.ts` (changes), `apps/workflows/src/turn/{ensure-sandbox,run-turn}.test.ts`, `apps/workflows/src/pr/open-pr.test.ts`, `apps/web/src/live/timeline.test.ts`, `apps/web/src/github-app.test.ts`) and the live checks of 2026-11-24 and 2026-11-25 below. Each row keeps §6: the push target comes only from rows, the sandbox never holds a write token, and the clone token is gone before the agent starts.

| Contract | Built | Why |
|---|---|---|
| The App's id and private key are written to both services' env through the Render API | The manifest callback seals the App's secrets into the one-row `github_app` table (migration `0008_github_app`; `0007` was taken by `0007_turns`). Web and workflows unseal them with the shared `FACTORY_ENCRYPTION_KEY` | The key is usable at once, with no env write and no redeploy. See architecture §8 |
| Permissions `contents: write`, `pull_requests: write`, `metadata: read` | The manifest also asks `checks: read`. Every token is minted per call for one repo and one grant: `clone` (`contents: read`), `push` (`contents: write`) and `pullRequests` (`pull_requests: write`, `contents: read`). A token GitHub grants wider than asked, at another level or with a permission the grant didn't name, is refused | Checks are read in Phase 2; a grant per call keeps each token to the permissions its call needs. GitHub's [permissions table for GitHub Apps](https://docs.github.com/en/rest/authentication/permissions-required-for-github-apps) lists `POST /repos/{owner}/{repo}/pulls` only under "Pull requests" (write), with no additional permissions, and [Create a pull request](https://docs.github.com/en/rest/pulls/pulls#create-a-pull-request) names none. Live on 2026-11-25, a `pull_requests: write` token got 422 `Validation Failed` with `errors [{"resource":"PullRequest","code":"custom","message":"not all refs are readable"}]` on the private demo repo; the same call with `contents: read` added opened PR #1 |
| (not in the contract) GitHub's error text | `GitHubError` carries the response's `message`, its `errors` array (`resource`, `field`, `code`, `message`, or a bare string) and its `documentation_url`, capped at 1 000 characters. It never carries the request's headers, so no token | The first live 422 read only "Validation Failed", which named neither the field nor the cause |
| (not in the contract) A change under `.github` | The App has no `workflows` permission, and GitHub rejects a ref write that changes a workflow without it. `openOrUpdate` refuses a set with any path whose first segment folds to `.github` (case, NFKD compatibility forms, combining marks, default-ignorable characters, trailing dots and spaces) as `github_files` before its first GitHub call; deletions count, and a rename is a delete plus a write. The detail lists the paths. `openPr` records `pr.failed github_files` and the job waits. `workflow_files` stays in `PR_FAILURES` only so stored rows still parse | Operator decisions, 2026-11-24 (no `workflows` permission) and the security review (option a: all of `.github`, which also holds CODEOWNERS, dependabot and action config). This does not stop an existing workflow from running agent code with secrets; architecture §9 "Target repo requirements" says how the repo must hold its secrets |
| `ensure-sandbox.ts`: clone mode through `fetchToken` | `TurnDeps.source` is a `WorkspaceSource`: `{ mode: "clone", access(repo) }` in production, `{ mode: "scratch" }` for tests and ops. `access` returns `granted` (the clone URL and token from `cloneAccess`) or `blocked` with a `GitHubBlock` outcome | The two modes are one union, so the scratch path can't reach GitHub and the clone path can't skip the token check |
| A missing App or installation (not in the contract) | Two new outcomes, `failed_no_github_app` and `failed_github_not_installed`, both `failsJob`. `attach_sandbox` asks `access` before it creates a sandbox, so a blocked turn ends without one. `prepare_workspace` returns the same outcome if the App went away between the two steps. The ended row reads "GitHub App not installed on <repo>" | A typed outcome the timeline names, no sandbox spent, and no retry loop: the turn ends, and a retry of an ended turn asks nothing |
| The clone token is removed and verified gone | The prepare script clones the attempt's base branch as the agent user with `credential.helper=` and `core.askPass=` into a temp dir, points `origin` at the URL without credentials, and moves the checkout into place. It then greps the workspace root, the agent's home, `/etc/gitconfig` and root's git config and credentials for the token. A trace removes the checkout and exits 3, which `prepareWorkspace` throws as `TokenLeft` | With helpers off, git can keep a credential only in config or the checkout; the scan proves it didn't. The token never enters the sandbox env. It is in the prepare exec's command line while that exec runs, before any agent process exists |
| `workspace.prepared { base_sha }` | Recorded with `mode: "clone"` or `"scratch"` | `openPr` refuses a scratch base, which exists only in the sandbox |
| `ChangeSet` and `ChangeLimits` in `packages/driver/src/host.ts` | `ChangeSet` (zod) lives in `@factory/github` (`changes.ts`), which `host.changes` parses with. `ChangeLimits` and `CHANGE_LIMITS` (2 000 files, 40 MiB, 20 MiB per file) live in the driver's `protocol.ts`. A truncated set carries no files | One schema for the producer's output and `openOrUpdate`'s input. The Workflow holds the whole set in memory as base64 inside JSON while it uploads |
| `host.changes(base.sha, limits)` | `host.changes(turn, baseSha, limits?)`. `driver.mjs changes <turn> <base>` reads the checkout from the turn's `input.json`, stages the working tree into a throwaway index (`git add -A`, so ignored files stay out and the agent's index is untouched), diffs it with `diff-index --raw -z --no-renames`, writes `turns/<t>/changes.json` and prints a summary line. The host downloads the file and checks it against the summary. Git runs as the agent user, with `core.fsmonitor` off and replace objects ignored. Gitlinks (nested repos) are skipped | Buffered exec keeps only 256 KiB. Running git as root in a checkout the agent controls would hand root to the agent's `.git/config` |
| `loadPrHandoff` in `packages/db/src/turns.ts` | `packages/db/src/pr.ts`: `loadPrHandoff` and `recordPrResult`. `PrHandoff` adds `mode`, `ownedHeads` (the attempt's `pr.pushing` and `pr.opened` head shas) and `settled` (this turn's `pr.opened`), and carries the title and body apart from the push target, as `text`; it has no workspace path, since the driver reads the checkout from `input.json`. `text` trims the agent's title and body; a blank title falls back to the job's title and a blank body to the factory's, clipped to GitHub's limits (`PR_TITLE_MAX` 256, `PR_BODY_MAX` 65 536). `claimJob` refuses a task with no text, so the job's title is never blank. The title is folded to one line (whitespace and control characters become one space), and `PrTarget` refuses a title with a control character or line separator. `openOrUpdate` neutralizes mentions and closing keywords in the title and body and frames the body with a note and a footer, clipped to fit | `recordPrResult` is the single writer of `pr.opened` and `pr.failed`, and `recordPrHead` of `pr.pushing`; `append` refuses all three. `PrRequest` accepts a whitespace-only title, and `PrTarget` trims it to nothing, so without the fallback every retry failed |
| `PullRequests.openOrUpdate(handoff, changes)` returns `{ number, url, headSha }` | `openOrUpdate(target, changes, heads)` returns `{ kind: "pr", … }` or `{ kind: "refused", reason: "empty" \| "truncated" \| "github_files" \| "secret_in_changes" \| "head_unknown" }`. All but `head_unknown` and the blob budget (`truncated`) are decided before any GitHub call; the secret scan runs before the `.github` check, so no detail repeats a secret. `heads` is `{ owned, record }`: `owned` is the attempt's `pr.pushing` and `pr.opened` shas, and `record(sha)` writes `pr.pushing` (key `pr-pushing:<turn>:<sha>`, through `recordPrHead` in `packages/db/src/pr.ts`, the module that also writes `pr.opened` and `pr.failed`) after the commit exists and before the ref moves. The commit carries a `Factory-Changes: <digest>` trailer as its last line, which counts only on a head GitHub reports as this App's: `verification.verified` with reason `valid`, the author `<slug>[bot]` at `<id>+<slug>[bot]@users.noreply.github.com` (the slug from `GET /app`), and the committer that bot or exactly `GitHub <noreply@github.com>`. Such a head must also have one parent that is owned or the base, and the tree the change set builds. Any other head not owned or at the base is `head_unknown` | A repeat with the same set finds its own commit by the trailer even when the earlier head was never recorded, so a run that died after the push converges without a second commit. A collaborator who can push to the branch writes the trailer too; only GitHub can sign for the App's bot. GitHub signs an App's API commit that carries no custom author, committer or signature ([About commit signature verification](https://docs.github.com/en/authentication/managing-commit-signature-verification/about-commit-signature-verification), "Signature verification for bots"), and the author defaults to the authenticated App ([Git commits API](https://docs.github.com/en/rest/git/commits)). The noreply address ties a valid signature to the bot, so the check doesn't pin GitHub's signing key, which rotates. GitHub commits an App's API commit as `GitHub <noreply@github.com>` (login `web-flow`): the live commit `4b95343` has the bot as author and GitHub as committer, so a check that wanted the bot as both refused the factory's own head as `head_unknown`. A human's web-editor commit has the human as author and GitHub as committer, so it stays refused |
| (not in the contract) A run that dies after the ref write | `pr.pushing` is a write-ahead fact: the head is owned before any branch points at it, so a later turn's different change set fast-forwards it instead of failing `head_unknown`. It is not a turn fact, so it goes through `recordPrHead`, not `recordTurnFact`: `openPr` is a separate task with no `TurnProgress` fence. The timeline ignores it | Security review G5: before, only `pr.opened` made a head owned, so an `openPr` that pushed and then failed on every attempt left the branch refused for every later turn |
| (not in the contract) GitHub rate limits and large sets | `gitHubCall` waits out a 429, or a 403 with `retry-after`, `x-ratelimit-remaining: 0` or a "rate limit" message: `retry-after` seconds, else until `x-ratelimit-reset`, else one minute doubling; at most 6 attempts and 5 minutes per wait. A 403 without those signs fails at once. Text files up to 128 KiB go inside the tree request as `content`, in batches of 4 MiB chained through `base_tree`; other files go up as blobs unless the branch's tree (`GET /git/trees/<sha>?recursive=1`) already holds that blob. More than 200 distinct blobs the branch lacks is refused as `truncated`, after the tree read and before any write | GitHub allows about 80 content-creating requests a minute and 500 an hour. One blob per file hit the limit at a few hundred files, and an `openPr` retry started over. The fake GitHub answers queued 403 and 429 throttles |
| (not in the contract) Change limits on the host | `CHANGE_LIMITS` moved to `@factory/core`. The driver truncates past it, and the `ChangeSet` schema refuses more files, a larger file or more bytes than it allows, whatever `truncated` says | The host parsed paths and modes but trusted the sandbox for sizes |
| `openPr` step 1: return if `pr.opened` exists | Returns `{ kind: "already" }` when the turn has `pr.opened`. A recorded `pr.failed` does not settle the turn, so a rerun tries again | A refusal returns rather than throws, so the task never retries it on its own. A rerun is an operator's, after the cause changed: an App installed, a branch reset, or a factory fix. On 2026-11-25 the turn had `pr.failed head_unknown` from the committer bug, and with `pr.failed` settling no fix could open its PR |
| Step 3: an empty set moves the job to `waiting`; step 4 uses the `inferred` cause | Also every refusal: `scratch_workspace`, `no_github_app`, `not_installed` (a 404 on `/installation`), `truncated`, `workflow_files`, `head_unknown` and, from P2-4, an empty set (`no_changes`) record `pr.failed { reason, detail }` and move the job to `waiting` (`pr_result:waiting:<turn>`). A PR records `pr.opened` and moves it to `pr` (`pr_result:pr:<turn>`). `pr_result` replaces `inferred`, which had no other caller, and `STAGE_TRANSITIONS` allows it to `pr` and `waiting` from every stage but `merged` and `failed`. The move is skipped when the job is already at that stage | Each is an operator decision. `inferred` was allowed only from the working stages, so a turn that reported `waiting` and opened a PR stayed `waiting`, and a job at `pr` whose turn left nothing to push stayed at `pr`, each with a `job.stage_refused` row. The PR result is the newer fact about the turn, so it sets the stage; a stop or a merge still wins |
| `openPr` is dispatched after every `done` turn | A `done` turn whose last `stage.reported` is `waiting` gets no `dispatch_pr`: `TurnProgress.turn.lastReport` folds that stage and `nextTurnStep` dispatches only when `turnOpensPr(turn)`. `revivePr` refuses such a turn (`"waiting"`), so neither Retry PR nor the ops task opens its PR | Phase 2 contract §2, grounding finding 10: a turn that edited files and then asked the owner a question opened a PR before the owner answered |
| `pr.opened` only | Adds the attempt fact `pr.failed` (`PrFailure` enum, detail ≤ 500), keyed `pr-failed:<turn>:<run>:<reason>` by the openPr run that settled (`pr-failed:<turn>:<reason>` when `runTurn` could not start one). A Render retry of the same run adds nothing; every Retry PR run adds its own row, so a retry that fails the same way shows that reason again | The timeline shows why a done turn has no PR, including the latest run's reason |
| Kill matrix (§7) | `openPr` has its own crash points, `PR_CRASH_POINTS` in `apps/workflows/src/pr/open-pr.ts`: `after-changes` (the set collected, nothing on GitHub), `after-screenshots` (the claimed screenshots read, nothing on GitHub) and `after-push` (commit, evidence ref and PR exist, no `pr.opened`). Each converges to one commit, one evidence commit, one PR and one `pr.opened` | `crash.ts` lists `runTurn`'s points; `openPr` is another task with other state |
| Timeline | `pr.opened` adds a `pr_opened` row with a link and sets `JobView.pr`, which the header shows as "PR #n". `pr.failed` is an error row; `github_files` reads "No PR: the change edits files under .github (workflows and the repo's GitHub config), which the factory never pushes. Files under .github: <paths>", and `secret_in_changes` names the secret and where it appeared. The ended mark carries `text`, from `outcomeText(outcome, repo)` | The not-installed text names the repo, which only the view knows |
| A setup link from `app/page.tsx` | "GitHub App" in the sidebar, on every dashboard page | Step 6 made `/` the job list; the sidebar is where the owner looks |
| — | `controlTurn` (ops task): SIGKILL the turn's driver or send it a stop, then list `ps -u runner` the moment `driver.finished` and `turn.ended` are stored | The step 5 live check of a turn that ends in the sandbox |
| — | `auditTurn` expects the job at the stage of the turn's last applied `pr_result` move, or else at its last applied report | `pr_result` sets the stage after the reports. The live audit of the turn that opened PR #1 failed "the job's stage is pr, the last applied report verifying" |
| — | `bunfig.toml` preloads `tests/hermetic-git.ts`, which drops `GIT_DIR` and the other repository variables; the test git helpers pass `env: { ...process.env }` | Found in the rebase: under `git rebase --exec`, git exports `GIT_DIR`, and the changes test's `git init` reinitialized this repository (setting `core.bare = true`) and committed into it. Bun's spawn reads the startup environment unless given one |

Guard breaks run once for this unit (each reverted at once):

- Without the per-file size check in `collectChanges`, the truncation test gets the files instead of a truncated set. Staging in the agent's index instead of the throwaway one fails "the agent's own index is untouched".
- Without `git remote set-url`, the scan finds the token in `.git/config` and both clone tests fail with `TokenLeft`. Without the set-url and the scan, the test's own grep finds the token in `.git/config`, and the planted-token test no longer throws.
- Without the digest trailer check in `pushChanges`, the `after-push` crash test fails: the rerun is refused `head_unknown`. Without the settled check in `openPr`, a repeat no longer returns `already`: the clean test, both crash tests and the not-installed test fail. Without the stage move for an empty set, the empty test finds the job at its last reported stage instead of `waiting`.
- Without the test preload, `GIT_DIR=/nonexistent bun test packages/driver/src/host.test.ts` fails three tests.
- First live PR, 2026-11-25: with the committer required to be the bot, the 4b95343 replay test, the repeat test, the `after-push` crash test and the new PR-create-fails-after-push test fail (`head_unknown`). With `pr.failed` settling the turn again, the not-installed test gets `already` instead of a PR after the install. With `pr-failed:<turn>` as the key, the rerun-for-another-reason test finds one `pr.failed`. Without `contents: read` on the `pullRequests` grant, the fake GitHub answers 422 "not all refs are readable" and 16 PR tests fail. Without the extra-permission check in `assertGranted`, both widened-grant tests (now widened by `workflows: write`) pass the token; before, they widened `contents` to `write`, which the level check also caught. With only `message` in `GitHubError`, the error-text test misses the errors array. With the old audit check, the clean PR test's audit fails on the stage.
- Review round on PR #10: without the workflow refusal, the fake GitHub's ref write answers 422 "refusing to allow a GitHub App to create or update workflow" and both workflow tests fail. Without `pr_result` from `pr` and `waiting`, the waiting-then-PR test ends at `waiting`, the revert test ends at `pr`, and eight table and `decideStage` cases fail. With `??` instead of the trim fallback, both title tests fail `PrTarget`; with `PR_TITLE_MAX` at 300, the fake GitHub refuses the title. Without the App check on the trailer, all three forged-trailer heads are taken as the factory's; without the verification half, the head claiming the bot's identity is; with the wrong bot login, the `after-push` crash test is refused `head_unknown`.

**Live checks, 2026-11-24** (both services deployed from `phase-1-github` on `phase-1-timeline` at `89c63bf`).

- `/api/health` returned 200 with `{"db":"ok","kv":"ok"}`, after the pre-deploy migration applied `0008_github_app`. Signed out, `/setup/github-app` and its callback redirect 307 to `/sign-in`.
- `smokeTurn` against `ski043/marshal-factory-demo` in clone mode, with no App stored yet: the run completed in 1.1 s with no retries, outcome `failed_no_github_app`, and no sandbox was created (the list of live sandboxes was empty before and after).
- Driver killed mid-turn (scratch workspace, Haiku, a 300 s foreground tool call): `controlTurn kill_driver` SIGKILLed the driver (pid 698) while `ps -u runner` showed the agent, its Claude process, `report-mcp` and the tool's `bash` and `sleep`. `turn.ended failed_lost` was stored 2.8 s later, and `ps -u runner` was empty at that moment. `runTurn` returned `failed_lost` with no retries; the audit passed (8 lines in the file and the stream) and terminated the sandbox.
- Stop: `controlTurn stop` sent a stop control during the same kind of tool call. `driver.finished` was stored 1.06 s later with `ps -u runner` already empty, and `turn.ended cancelled` at 1.19 s. The audit passed (12 lines) and terminated the sandbox.
- Cost: no sandbox for the blocked turn; two `1c-2g` sandboxes for about 3.5 sandbox-minutes (about $0.002); Anthropic $0.0015 reported for the stopped turn and none for the killed one, which died before its first usage line. No sandbox was left running.

**Live checks, 2026-11-25** (App `marshal-factory-9f4514` installed on `ski043/marshal-factory-demo`, private, `main` at `1e08bd7`).

- `smokeTurn` ran a Haiku turn in clone mode that ended `done` (turn `turn_k7rejx2ixgj7ysoclr4uaebw`). Its `openPr` run `trn-09t4gdc3an6f3tbn000bnovkg` pushed `4b95343` to `factory/d-zjz6mfwm`, got 422 from `POST /pulls`, and on its retry recorded `pr.failed head_unknown` for its own commit.
- At `a4aa836` (error text, committer fix, `pr.failed` not settling), the rerun `trn-09t4gdc3b0ioba9dg00flbp6g` adopted `4b95343` without a write and failed all five attempts with 422 `errors [{"resource":"PullRequest","code":"custom","message":"not all refs are readable"}]`.
- At `dffa4b6` (`contents: read` on the PR grant), the rerun `trn-09t4gdc3b6f21vrg000bungr0` returned `{ kind: "opened", number: 1, headSha: "4b95343…" }` with no retries: [PR #1](https://github.com/ski043/marshal-factory-demo/pull/1) from `factory/d-zjz6mfwm` to `main`, titled by the agent's `request_pr` ("Add hello.txt containing "hi""), whose diff is only `hello.txt`. Another rerun, `trn-09t4gdc3b788ba9dg00flbpq0`, returned `already`, and the branch still holds one commit on top of `main`.
- `auditTurn` with `terminate: true` (`trn-09t4gdc3b7rf3tbn000bnp0m0`) showed the job at `pr`, the facts `pr.failed` then `pr.opened`, 22 lines in the file and the stream, and no `runner` process, and terminated the sandbox. Its one failure was the stale stage check fixed in the next commit. No sandbox was left running.

## Open questions and risks

- **Settled (step 5 live check, 2026-11-24):** Render retries a task attempt whose process was `SIGKILL`ed. The next attempt starts 3 to 4 s after the kill and resumes the turn from the stream head about 10 s after it. Correctness never depended on it; `reviveTurn` covers a run that is gone for any other reason. ([spike 02, S6](archive/spikes/02-live-results.md))
- **Settled (step 5 live check):** a run cancelled with `DELETE /task-runs/{id}` is not retried. `reviveTurn` resumes it as the next generation from the stream head.
- **Settled (step 5 live check), with one observation:** a deploy leaves a running attempt on its old code to the end (2 min 9 s after the new version was ready, no kill, no retry). One long run per turn stays; hops are not needed. Unmeasured: whether Render drains old-version attempts near their timeout.
- **Settled (operator, 2026-11-24):** a `done` turn with a non-empty diff opens a PR even without `request_pr`. An empty diff moves the job to `waiting`.
- **Settled (operator, 2026-11-24):** a dead driver, and every other failing outcome, moves the job with the new `turn_failed` cause (working stages → `failed`). `watchdog` stays for the reconcile cron.
- **Settled (step 4 live check):** `link(2)` claims work on the sandbox filesystem: two concurrent `start`s gave one `started` and one `running` with the same pid.
- **Settled (operator, 2026-11-24):** an empty diff at `openPr` moves the job to `waiting`.
- Suspended-agent API failures: if a sandbox freezes mid-request (no task and no revive for more than 25 minutes), Claude Code's request may fail after the resume. Is "the turn may end `failed_agent` after a long outage" acceptable for Phase 1?
- **Settled (operator, 2026-11-24):** the timeline uses coalesced message parts of about 1 s. There is no live token channel in Phase 1. It stays additive later: a new line kind that isn't stored, plus one NOTIFY channel.

## Next implementation step

Write `packages/events` (`define`, `limits`, `agent`, `registry`, `line`) with its codec and registry tests, and move the existing catalog into it. Every later unit, from the driver to the timeline, is built against that file.
