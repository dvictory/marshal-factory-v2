import { ActorId, AttemptNumber, awakeSeconds, CommandId, jobAwake, NO_SANDBOX_CLOCK, controlIdOf, EffectId, jobActions, QuestionId, RepoFullName, TurnId } from "@factory/core";
import type { FeedEvent } from "@factory/db";
import { parseLine, PrEvidence } from "@factory/events";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { actsOf, attemptsOf, canInterrupt, EMPTY_VIEW, foldFeed, isStopping, attemptModel, jobComputeSeconds, jobModel, latestTurn, messageRoute, MESSAGE_TEXT_MAX, type OlderRows, openQuestion, retriablePrTurn, retryAnswered, withOlder } from "./timeline";

const TURN = TurnId.parse("turn_a");
const FIXTURE = fileURLToPath(new URL("../../../../packages/testing/fixtures/acp/claude-0.110.1-turn.events.jsonl", import.meta.url));

let seq = 0;
const at = (event: FeedEvent["event"], stream: FeedEvent["stream"] = "turn", attempt = 1): FeedEvent => {
  seq++;
  return { cursor: `100-${seq}`, at: new Date(1_700_000_000_000 + seq).toISOString(), stream, attempt: stream === "attempt" || stream === "command" ? attempt : null, turn: stream === "job" ? null : TURN, streamVersion: seq, source: "web", event };
};
const claimed = () => [
  at({ type: "job.claimed", payload: { key: "d-abc", title: "Create hello.txt", repo: RepoFullName.parse("acme/web"), harness: "claude", model: null, harness_from: null } }, "job"),
  at({ type: "turn.requested", payload: { turn_id: TURN, n: 1, kind: "start", prompt: "Create hello.txt\nwith a greeting", model: null } }, "attempt"),
];
const part = (id: string, n: number, text: string) => at({ type: "agent.message", payload: { message_id: id, part: n, role: "assistant", text } });

describe("spend", () => {
  const T0 = 1_800_000_000_000;
  const MIN = 60_000;
  const when = (event: FeedEvent["event"], stream: FeedEvent["stream"], ms: number): FeedEvent => ({ ...at(event, stream), at: new Date(T0 + ms).toISOString() });
  const finished = (input: number, output: number) => when({ type: "driver.finished", payload: { stop: "end_turn", stopped_by: null, tokens: { input, output, cache_read: 0, cache_write: 0 }, error: null } }, "turn", 5 * MIN);
  const run = (tokens: [number, number] | null) => [
    ...claimed(),
    when({ type: "sandbox.attached", payload: { name: "fx-a", sandbox_id: "sbx-a" as never, snapshot_id: "snp-a" as never } }, "attempt", 0),
    when({ type: "turn.started", payload: { turn_id: TURN, run_id: "trn-1", sandbox_id: "sbx-a" as never, deadline: new Date(T0).toISOString() } }, "attempt", MIN),
    ...(tokens ? [finished(...tokens)] : []),
    when({ type: "turn.ended", payload: { turn_id: TURN, outcome: "done", last_seq: 1, cost_usd: null } }, "attempt", 5 * MIN),
  ];
  const endedMark = (view: ReturnType<typeof foldFeed>) => view.items.find((i) => i.kind === "turn" && i.mark.phase === "ended");

  test("a turn with tokens and no price shows its tokens, on the turn and in the attempt's spend", () => {
    const view = foldFeed(EMPTY_VIEW, run([1200, 40]));
    const tokens = { input: 1200, output: 40, cacheRead: 0, cacheWrite: 0 };
    expect(attemptModel(view)).toEqual({ usd: null, tokens, unpricedTokens: tokens, unmeteredTurns: 0 });
    expect(endedMark(view)).toMatchObject({ mark: { metering: { kind: "tokens", tokens } } });
  });

  test("a turn that ran and reported zero tokens and no price is not metered", () => {
    const view = foldFeed(EMPTY_VIEW, run([0, 0]));
    expect(attemptModel(view)).toEqual({ usd: null, tokens: null, unpricedTokens: null, unmeteredTurns: 1 });
    expect(endedMark(view)).toMatchObject({ mark: { metering: { kind: "not_metered" } } });
  });

  test("a subscription turn drops the harness's price estimate, shows its tokens or not metered, and names its credential", () => {
    const subscription = (tokens: [number, number]) => [
      ...claimed(),
      when({ type: "turn.started", payload: { turn_id: TURN, run_id: "trn-1", sandbox_id: "sbx-a" as never, deadline: new Date(T0).toISOString(), credential: "subscription" } }, "attempt", MIN),
      { ...when({ type: "agent.usage", payload: { session_cost_usd: 0.7, context_used: 1, context_size: 2 } }, "turn", 2 * MIN), turn: TURN },
      finished(...tokens),
      when({ type: "turn.ended", payload: { turn_id: TURN, outcome: "done", last_seq: 1, cost_usd: null } }, "attempt", 5 * MIN),
    ];
    const view = foldFeed(EMPTY_VIEW, subscription([1200, 40]));
    const tokens = { input: 1200, output: 40, cacheRead: 0, cacheWrite: 0 };
    expect(latestTurn(view)).toMatchObject({ credential: "subscription" });
    expect(attemptModel(view), "the 0.7 estimate is not a price").toEqual({ usd: null, tokens, unpricedTokens: tokens, unmeteredTurns: 0 });
    expect(view.items.find((i) => i.kind === "turn" && i.mark.phase === "started")).toMatchObject({ mark: { credential: "subscription" } });
    expect(attemptModel(foldFeed(EMPTY_VIEW, subscription([0, 0])))).toEqual({ usd: null, tokens: null, unpricedTokens: null, unmeteredTurns: 1 });
  });

  test("compute runs from the attach to the turn's end plus the idle tail, never past now", () => {
    const view = foldFeed(EMPTY_VIEW, run(null));
    expect(jobComputeSeconds(view, T0 + 60 * MIN)).toBe(20 * 60);
    expect(jobComputeSeconds(view, T0 + 2 * MIN)).toBe(2 * 60);
  });
});

test("an attempt off another branch than main says so, and one on main stays quiet", () => {
  const reserved = (payload: { name: string; base_branch?: string }) => foldFeed(EMPTY_VIEW, [...claimed(), at({ type: "sandbox.reserved", payload }, "attempt")]).items.at(-1);
  expect(reserved({ name: "fx-a", base_branch: "develop" })).toMatchObject({ kind: "notice", level: "info", text: "This attempt works from develop." });
  expect(reserved({ name: "fx-a" })).not.toMatchObject({ kind: "notice" });
});

test("job.claimed gives the view the job's harness, model and where they came from, and a view before it reads Claude on its default from nowhere", () => {
  expect(EMPTY_VIEW).toMatchObject({ harness: { harness: "claude", model: null }, harnessFrom: null });
  const codex = at({ type: "job.claimed", payload: { key: "d-abc", title: "Create hello.txt", repo: RepoFullName.parse("acme/web"), harness: "codex", model: "gpt-6.2-sol", harness_from: "repo" } }, "job");
  expect(foldFeed(EMPTY_VIEW, [codex])).toMatchObject({ harness: { harness: "codex", model: "gpt-6.2-sol" }, harnessFrom: "repo" });
});

describe("questions", () => {
  const move = (from: "triage" | "implementing" | "waiting", to: "implementing" | "waiting" | "queued", cause: "report" | "pr_result" | "resume", moveId = `${cause}:x`) =>
    at({ type: "job.stage_changed", payload: { from, to, cause, move_id: moveId, at: new Date().toISOString() } }, "job");

  test("an agent's waiting report opens its question until the job leaves waiting, and the answer is a row with the option's label", () => {
    const start = claimed();
    const working = at({ type: "stage.reported", payload: { stage: "implementing", summary: "renaming" } });
    const report = at({ type: "stage.reported", payload: { stage: "waiting", summary: "two names fit", question: { text: "Which name?", options: ["max_items", "limit"] } } });
    const batch = [working, report, move("triage", "implementing", "report", `report:${TURN}:${working.streamVersion}`), move("implementing", "waiting", "report", `report:${TURN}:${report.streamVersion}`)];
    const asked = foldFeed(EMPTY_VIEW, [...start, ...batch]);
    const id = QuestionId.parse(`q:${TURN}:${report.streamVersion}`);
    expect(openQuestion(asked)).toEqual({ id, source: "agent", text: "Which name?", options: ["max_items", "limit"], turn: TURN });

    const requestId = crypto.randomUUID();
    const answered = foldFeed(asked, [at({ type: "answer.recorded", payload: { question_id: id, option: 1, text: "keep it short", by: "owner", request_id: requestId } }, "job")]);
    expect(answered.answers[id], "the answering intent's request id says whose answer closed the question").toEqual({ option: 1, text: "keep it short", by: "owner", requestId });
    expect(answered.items.at(-1)).toMatchObject({ kind: "answer", by: "owner", text: "limit: keep it short" });
    expect(openQuestion(foldFeed(answered, [move("waiting", "queued", "resume")]))).toBeNull();
  });

  test("a PR failure a retry cannot fix is the factory's question, and one Retry PR can fix asks nothing", () => {
    const failed = (reason: "no_changes" | "not_installed") => [...claimed(), at({ type: "pr.failed", payload: { turn_id: TURN, reason, detail: "d" } }, "attempt"), move("implementing", "waiting", "pr_result")];
    const refused = foldFeed(EMPTY_VIEW, failed("no_changes"));
    expect(openQuestion(refused)).toMatchObject({ id: `q:${TURN}:pr`, source: "factory", options: [], text: expect.stringContaining("Tell it what to change.") });
    expect(openQuestion(foldFeed(EMPTY_VIEW, failed("not_installed")))).toBeNull();
  });
});

describe("foldTimeline", () => {
  test("message parts m1#0 and m1#1 become one message; a replayed m1#1 with the same cursor is dropped", () => {
    const events = [...claimed(), part("m1", 0, "Hello, "), part("m1", 1, "world.")];
    const view = foldFeed(EMPTY_VIEW, events);
    const again = foldFeed(view, [events.at(-1)!]);
    expect(again).toBe(view);
    expect(view.items.filter((i) => i.kind === "message")).toEqual([expect.objectContaining({ messageId: "m1", text: "Hello, world." })]);
  });

  test("a row the server could not read is a warning notice in its place, and later events still fold", () => {
    const view = foldFeed(EMPTY_VIEW, [
      ...claimed(),
      at({ type: "feed.unreadable", payload: { type: "job.renamed", stream: "job:d-abc", reason: "its type has no spec in this build" } }, "job"),
      part("m1", 0, "after"),
    ]);
    expect(view.items.map((i) => i.kind)).toEqual(["queued", "turn", "notice", "message"]);
    expect(view.items[2]).toMatchObject({ kind: "notice", level: "warn", text: expect.stringContaining("job.renamed") });
  });

  test("a tool's start and finish are one row, completed with its output and diffs", () => {
    const view = foldFeed(EMPTY_VIEW, [
      ...claimed(),
      at({ type: "tool.started", payload: { call_id: "c1", title: "Write hello.txt", kind: "edit", input: "hello.txt" } }),
      at({ type: "tool.finished", payload: { call_id: "c1", status: "completed", output: "ok", diffs: [{ path: "hello.txt", added: 1, removed: 0 }] } }),
    ]);
    expect(view.items.filter((i) => i.kind === "tool")).toEqual([
      expect.objectContaining({ callId: "c1", title: "Write hello.txt", status: "completed", output: "ok", diffs: [{ path: "hello.txt", added: 1, removed: 0 }] }),
    ]);
  });

  test("the recorded live turn folds into one row per tool call and one per report, and the header follows the turn", () => {
    const lines = readFileSync(FIXTURE, "utf8").trim().split("\n").map(parseLine);
    const events = [
      ...claimed(),
      at({ type: "turn.started", payload: { turn_id: TURN, run_id: "trn-1", sandbox_id: "sbx-a" as never, deadline: new Date().toISOString() } }, "attempt"),
      ...lines.map((line) => at(line.kind === "event" ? line.event : (null as never))),
      at({ type: "turn.ended", payload: { turn_id: TURN, outcome: "done", last_seq: lines.length, cost_usd: 0.25 } }, "attempt"),
    ];
    const starts = lines.filter((l) => l.kind === "event" && l.event.type === "tool.started").length;
    const view = foldFeed(EMPTY_VIEW, events);
    const kinds = view.items.map((i) => i.kind);
    expect(kinds.filter((k) => k === "tool")).toHaveLength(starts);
    expect(view.items.filter((i) => i.kind === "tool").every((i) => i.kind === "tool" && i.status === "completed")).toBe(true);
    expect(kinds.filter((k) => k === "report")).toHaveLength(2);
    expect(kinds.filter((k) => k === "pr")).toHaveLength(1);
    expect(view.items.map((i) => i.key)).toEqual([...new Set(view.items.map((i) => i.key))]);
    expect(latestTurn(view)).toMatchObject({ state: "done", outcome: "done", costUsd: 0.25 });
    expect(attemptModel(view).usd).toBe(0.25);
    expect(view.events).toBe(events.length);
    expect(view.prompt).toBe("Create hello.txt\nwith a greeting");
  });

  test("a stage move the agent reported moves the header without a second row; a factory move gets its own row", () => {
    const move = (to: "implementing" | "failed", cause: "report" | "turn_failed") =>
      at({ type: "job.stage_changed", payload: { from: "queued", to, cause, move_id: `${cause}:${to}`, at: new Date().toISOString() } }, "job");
    const reported = foldFeed(EMPTY_VIEW, [...claimed(), at({ type: "stage.reported", payload: { stage: "implementing", summary: "Adding it" } }), move("implementing", "report")]);
    expect(reported.stage).toBe("implementing");
    expect(reported.items.map((i) => i.kind)).toEqual(["queued", "turn", "report"]);
    const failed = foldFeed(reported, [move("failed", "turn_failed")]);
    expect([failed.stage, failed.items.at(-1)?.kind]).toEqual(["failed", "stage"]);
  });

  test.each(["failed_sandbox", "failed_start"] as const)("a turn that ends %s fails the header's turn and gets an ended row naming it", (outcome) => {
    const view = foldFeed(EMPTY_VIEW, [...claimed(), at({ type: "turn.ended", payload: { turn_id: TURN, outcome, last_seq: 0, cost_usd: null } }, "attempt")]);
    expect(latestTurn(view)).toMatchObject({ state: "failed", outcome });
    expect(view.items.at(-1)).toMatchObject({ kind: "turn", mark: { phase: "ended", outcome } });
  });

  test("a turn blocked by a missing installation names the repo in its ended row and the header", () => {
    const view = foldFeed(EMPTY_VIEW, [...claimed(), at({ type: "turn.ended", payload: { turn_id: TURN, outcome: "failed_github_not_installed", last_seq: 0, cost_usd: null } }, "attempt")]);
    expect(view.items.at(-1)).toMatchObject({ kind: "turn", mark: { phase: "ended", text: "GitHub App not installed on acme/web" } });
  });

  test("pr.opened adds a PR row and puts the PR in the header; pr.failed is a PR failure row with its reason and detail", () => {
    const view = foldFeed(EMPTY_VIEW, [
      ...claimed(),
      at({ type: "pr.opened", payload: { turn_id: TURN, number: 12, url: "https://github.com/acme/web/pull/12", head_sha: "a".repeat(40) } }, "attempt"),
    ]);
    expect(view.pr).toEqual({ number: 12, url: "https://github.com/acme/web/pull/12" });
    expect(view.items.at(-1)).toMatchObject({ kind: "pr_opened", number: 12, url: "https://github.com/acme/web/pull/12", evidence: null });
    const failed = foldFeed(EMPTY_VIEW, [...claimed(), at({ type: "pr.failed", payload: { turn_id: TURN, reason: "head_unknown", detail: "refs/heads/factory/d-abc moved" } }, "attempt")]);
    expect(failed.pr).toBeNull();
    expect(failed.items.at(-1)).toMatchObject({ kind: "pr_failed", reason: "head_unknown", detail: "refs/heads/factory/d-abc moved" });
    const workflows = foldFeed(EMPTY_VIEW, [
      ...claimed(),
      at({ type: "pr.failed", payload: { turn_id: TURN, reason: "workflow_files", detail: "Workflow files: .github/workflows/ci.yml" } }, "attempt"),
    ]);
    expect(workflows.items.at(-1)).toMatchObject({ kind: "pr_failed", reason: "workflow_files" });
  });

  test("pr.opened carries its screenshot evidence into the PR row", () => {
    const evidence = PrEvidence.parse({
      ref: `refs/factory/evidence/${TURN}/${"c".repeat(40)}`,
      commit_sha: "c".repeat(40),
      shots: [{ file: "home.png", caption: "The home page after the change", blob_sha: "b".repeat(40), sha256: "d".repeat(64), bytes: 70, width: 1280, height: 800 }],
      rejected: [{ file: "broken.png", reason: "corrupt_png" }],
    });
    const view = foldFeed(EMPTY_VIEW, [...claimed(), at({ type: "pr.opened", payload: { turn_id: TURN, number: 12, url: "https://github.com/acme/web/pull/12", head_sha: "a".repeat(40), evidence } }, "attempt")]);
    expect(view.items.at(-1)).toMatchObject({ kind: "pr_opened", number: 12, evidence });
  });

  describe("Retry PR", () => {
    const ended = () => at({ type: "turn.ended", payload: { turn_id: TURN, outcome: "done", last_seq: 0, cost_usd: null } }, "attempt");
    const dispatched = (generation?: number) => at({ type: "pr.dispatched", payload: { turn_id: TURN, request_seq: null, run_id: `trn-${generation ?? 1}`, ...(generation ? { generation } : {}) } }, "attempt");
    const failed = (reason: "not_installed" | "github_files" | "no_changes") => at({ type: "pr.failed", payload: { turn_id: TURN, reason, detail: "d" } }, "attempt");

    test("a done turn whose PR failed not_installed keeps Retry PR while generation 2 runs, so a run that dies without a result can be replaced", () => {
      expect(actsOf(foldFeed(EMPTY_VIEW, [...claimed(), ended(), dispatched()])).pushing, "an openPr in flight holds the Command box").toBe(true);
      const view = foldFeed(EMPTY_VIEW, [...claimed(), ended(), dispatched(), failed("not_installed")]);
      expect(actsOf(view).pushing).toBe(false);
      expect(actsOf(foldFeed(EMPTY_VIEW, [...claimed(), ended(), failed("not_installed"), dispatched()])).pushing, "a run that settled before its dispatch was recorded is not in flight").toBe(false);
      expect(retriablePrTurn(view)).toBe(TURN);
      expect(latestTurn(view)?.pr).toEqual({ result: { kind: "failed", reason: "not_installed" }, retrying: false, dispatches: 1, failures: 1 });
      const retrying = foldFeed(view, [dispatched(2)]);
      expect(retriablePrTurn(retrying)).toBe(TURN);
      expect(latestTurn(retrying)?.pr).toEqual({ result: { kind: "failed", reason: "not_installed" }, retrying: true, dispatches: 2, failures: 1 });
      expect(retrying.items.at(-1)).toMatchObject({ kind: "notice", level: "info", text: "Retrying the PR." });
      expect(latestTurn(foldFeed(retrying, [failed("not_installed")]))?.pr?.retrying).toBe(false);
    });

    test("a PR that opened, a reason a retry cannot fix, and a turn that is not done offer no Retry PR", () => {
      const opened = () => at({ type: "pr.opened", payload: { turn_id: TURN, number: 3, url: "https://github.com/acme/web/pull/3", head_sha: "b".repeat(40) } }, "attempt");
      expect(retriablePrTurn(foldFeed(EMPTY_VIEW, [...claimed(), ended(), dispatched(), failed("not_installed"), dispatched(2), opened()]))).toBeNull();
      expect(retriablePrTurn(foldFeed(EMPTY_VIEW, [...claimed(), ended(), dispatched(), failed("github_files")]))).toBeNull();
      expect(retriablePrTurn(foldFeed(EMPTY_VIEW, [...claimed(), ended(), dispatched(), failed("no_changes")]))).toBeNull();
      expect(retriablePrTurn(foldFeed(EMPTY_VIEW, [...claimed(), failed("not_installed")]))).toBeNull();
    });
  });

  test("folding the server's first page, then the live rest, gives the same view as folding it all at once", () => {
    const events = [...claimed(), part("m2", 0, "a"), at({ type: "agent.usage", payload: { session_cost_usd: 0.1, context_used: 1, context_size: 2 } }), part("m2", 1, "b")];
    const split = foldFeed(foldFeed(EMPTY_VIEW, events.slice(0, 3)), events.slice(2));
    expect(split).toEqual(foldFeed(EMPTY_VIEW, events));
    expect(attemptModel(split).usd).toBe(0.1);
  });

  test("a live turn of a resumed session costs its share of the session's report, and a new session starts from 0", () => {
    const second = TurnId.parse("turn_b");
    const third = TurnId.parse("turn_c");
    const of = (turn: TurnId, event: FeedEvent["event"]) => ({ ...at(event), turn });
    const ready = (turn: TurnId, sessionId: string) => of(turn, { type: "session.ready", payload: { harness: "codex", harness_version: "1", session_id: sessionId, resumed: true, mode: "full-access" } });
    const usage = (turn: TurnId, usd: number) => of(turn, { type: "agent.usage", payload: { session_cost_usd: usd, context_used: 1, context_size: 2 } });
    const requested = (turn: TurnId, n: number) => at({ type: "turn.requested", payload: { turn_id: turn, n, kind: "steer", prompt: "go on", model: null } }, "attempt");
    const ended = (turn: TurnId, usd: number) => at({ type: "turn.ended", payload: { turn_id: turn, outcome: "done", last_seq: 3, cost_usd: usd } }, "attempt");
    const first = foldFeed(EMPTY_VIEW, [...claimed(), ready(TURN, "sess-a"), usage(TURN, 0.2), usage(TURN, 0.5), ended(TURN, 0.5)]);
    const resumed = foldFeed(first, [requested(second, 2), ready(second, "sess-a"), usage(second, 0.8)]);
    expect(attemptModel(resumed).usd).toBeCloseTo(0.8, 10);
    const fresh = foldFeed(resumed, [ended(second, 0.3), requested(third, 3), ready(third, "sess-b"), usage(third, 0.25)]);
    expect(attemptModel(fresh).usd).toBeCloseTo(1.05, 10);
  });

  test("a message stops growing at its cap and says so", () => {
    const chunk = "x".repeat(10_000);
    const events = [...claimed(), ...Array.from({ length: 8 }, (_, n) => part("m3", n, chunk))];
    const view = foldFeed(EMPTY_VIEW, events);
    const messageOf = (v: typeof view) => v.items.find((i) => i.kind === "message");
    expect(messageOf(view)).toMatchObject({ kind: "message", clipped: true });
    const shown = messageOf(view);
    expect(shown?.kind === "message" ? shown.text.length : 0).toBe(MESSAGE_TEXT_MAX);
    expect(messageOf(foldFeed(view, [part("m3", 9, "more")]))).toEqual(messageOf(view)!);
  });
});

describe("the timeline window", () => {
  const tool = (id: string) => at({ type: "tool.started", payload: { call_id: id, title: `Run ${id}`, kind: "execute", input: id } });
  const done = (id: string) => at({ type: "tool.finished", payload: { call_id: id, status: "completed", output: `${id} ok`, diffs: [] } });
  const feed = () => [...claimed(), tool("c1"), part("m1", 0, "Thinking"), tool("c2"), part("m1", 1, " more"), done("c2"), tool("c3"), tool("c4"), done("c1"), tool("c5")];
  const server = (events: FeedEvent[], view: { items: { key: string }[]; cursor: string }): OlderRows => {
    const before = view.items[0]!.key;
    const through = Number(view.cursor.split("-")[1]);
    const folded = foldFeed(EMPTY_VIEW, events.filter((e) => Number(e.cursor.split("-")[1]) <= through), { keepNewest: 3, onlyBefore: before });
    return { before, through: view.cursor, items: folded.items, hasOlder: folded.hasOlder, windowStage: folded.windowStage };
  };

  test("keeps the newest rows exactly as the whole fold has them, and a late update to an older row adds no row", () => {
    const events = feed();
    const whole = foldFeed(EMPTY_VIEW, events);
    const windowed = foldFeed(EMPTY_VIEW, events, { keepNewest: 3 });
    expect(windowed.items).toEqual(whole.items.slice(-3));
    expect(windowed.hasOlder).toBe(true);
    expect([windowed.stage, windowed.turns, windowed.events]).toEqual([whole.stage, whole.turns, whole.events]);
    expect(whole.hasOlder).toBe(false);
  });

  test("loading older rows page by page, while live updates reach rows not yet loaded, ends with the whole fold's rows", () => {
    const events = feed();
    const initial = foldFeed(EMPTY_VIEW, events.slice(0, 9), { keepNewest: 3 });
    const page = server(events, initial);
    const live = foldFeed(initial, events.slice(9));
    expect(live.items.map((i) => i.key)).toEqual([...initial.items.map((i) => i.key), ...live.items.slice(3).map((i) => i.key)]);
    expect(live.unloadedUpdates.length).toBeGreaterThan(0);

    let view = withOlder(live, page);
    while (view.hasOlder) view = withOlder(view, server(events, view));
    const whole = foldFeed(EMPTY_VIEW, events);
    expect(view.items).toEqual(whole.items);
    expect(view.unloadedUpdates).toEqual([]);
    expect(view.items.find((i) => i.kind === "tool" && i.callId === "c1")).toMatchObject({ status: "completed", output: "c1 ok" });
  });

  test("a page for a window the view has since moved past is ignored", () => {
    const events = feed();
    const view = foldFeed(EMPTY_VIEW, events, { keepNewest: 3 });
    const page = server(events, view);
    const loaded = withOlder(view, page);
    expect(withOlder(loaded, page)).toBe(loaded);
  });
});

describe("controls", () => {
  const steerId = controlIdOf("steer", new Date(1_700_000_000_000), "r1");
  const stopId = controlIdOf("stop", new Date(1_700_000_001_000), "r2");
  const requested = (control_id: typeof steerId, kind: "steer" | "stop") =>
    at({ type: "control.requested", payload: { control_id, kind, text: kind === "steer" ? "Use two spaces." : null, reason: "owner", by: "owner", request_id: crypto.randomUUID() } }, "job");
  const phaseOf = (view: ReturnType<typeof foldFeed>, id: string) => view.items.find((i) => i.kind === "control" && i.control.id === id);
  const stage = (to: "pr" | "failed", cause: "pr_result" | "stop") => at({ type: "job.stage_changed", payload: { from: "implementing", to, cause, move_id: `${cause}:x`, at: new Date().toISOString() } }, "job");

  test("a steer shows recorded, delivered, then applied once a steer prompt follows its control.received", () => {
    const started = at({ type: "turn.started", payload: { turn_id: TURN, run_id: "trn-1", sandbox_id: "sbx-1" as never, deadline: new Date().toISOString() } }, "attempt");
    let view = foldFeed(EMPTY_VIEW, [...claimed(), started, requested(steerId, "steer")]);
    expect(phaseOf(view, steerId)).toMatchObject({ control: { phase: "recorded", text: "Use two spaces." } });
    view = foldFeed(view, [at({ type: "control.delivered", payload: { control_id: steerId, turn_id: TURN } }, "job")]);
    expect(phaseOf(view, steerId)).toMatchObject({ control: { phase: "delivered" } });
    view = foldFeed(view, [at({ type: "control.received", payload: { control_id: steerId, control: "steer" } })]);
    expect(phaseOf(view, steerId), "received is not yet applied").toMatchObject({ control: { phase: "delivered" } });
    expect(view.items.filter((i) => i.kind === "notice"), "a control the page knows gets no notice row").toEqual([]);
    view = foldFeed(view, [at({ type: "prompt.sent", payload: { input_id: steerId, source: "steer", text: "frame" } })]);
    expect(phaseOf(view, steerId)).toMatchObject({ control: { phase: "applied", appliedAs: "prompt" } });
  });

  test("an agent too slow to obey a stop ends in a neutral sentence that keeps the driver's words as its detail; any other driver error stays an error", () => {
    const finished = (stop: "stopped" | "agent_exited", error: string) => at({ type: "driver.finished", payload: { stop, stopped_by: null, tokens: { input: 0, output: 0, cache_read: 0, cache_write: 0 }, error } });
    const notices = (view: ReturnType<typeof foldFeed>) => view.items.filter((i) => i.kind === "notice");
    const raw = "the agent did not stop within 30 s of session/cancel";
    expect(notices(foldFeed(EMPTY_VIEW, [...claimed(), requested(stopId, "stop"), finished("stopped", raw)]))).toMatchObject([{ level: "info", text: "The agent did not stop in time, so the factory ended the turn.", detail: raw }]);
    expect(notices(foldFeed(EMPTY_VIEW, [...claimed(), finished("agent_exited", "agent exited (code 1)")]))).toMatchObject([{ level: "error", text: "agent exited (code 1)" }]);
  });

  test("a steer its turn ended without is applied by a steer turn of its own", () => {
    const view = foldFeed(EMPTY_VIEW, [
      ...claimed(),
      requested(steerId, "steer"),
      at({ type: "turn.requested", payload: { turn_id: TurnId.parse("turn_b"), n: 2, kind: "steer", prompt: "frame", model: null, cause: { kind: "steer", control: steerId } } }, "attempt"),
    ]);
    expect(phaseOf(view, steerId)).toMatchObject({ control: { phase: "applied", appliedAs: "turn" } });
  });

  test("the message box label follows the reactor's routing, and a stop shows Stopping until the job fails", () => {
    const start = claimed();
    const running = at({ type: "turn.started", payload: { turn_id: TURN, run_id: "trn-1", sandbox_id: "sbx-1" as never, deadline: new Date().toISOString() } }, "attempt");
    const view = foldFeed(EMPTY_VIEW, [...start, running]);
    expect([messageRoute(view), canInterrupt(view)]).toEqual(["steer", true]);
    const interrupted = foldFeed(view, [at({ type: "turn.ended", payload: { turn_id: TURN, outcome: "interrupted", last_seq: 3, cost_usd: null } }, "attempt")]);
    expect([messageRoute(interrupted), canInterrupt(interrupted)]).toEqual(["continue", false]);
    expect(messageRoute(foldFeed(interrupted, [stage("pr", "pr_result")]))).toBe("send_back");

    const stopping = foldFeed(view, [requested(stopId, "stop")]);
    expect([isStopping(stopping), messageRoute(stopping), canInterrupt(stopping)]).toEqual([true, null, false]);
    const stopped = foldFeed(stopping, [stage("failed", "stop")]);
    expect(isStopping(stopped)).toBe(false);
    expect(phaseOf(stopped, stopId), "a stop that moved the job is applied, even with no driver to tell").toMatchObject({ control: { phase: "applied" } });
  });
});

describe("the job's activity", () => {
  test("is the same fold as /activity: the claim by its source, a steer by its actor, and no row for a pr_closed stop", () => {
    const [claim, request] = claimed();
    const steer = at({ type: "control.requested", payload: { control_id: controlIdOf("steer", new Date(), "r1"), kind: "steer", text: "Use tabs.", reason: "owner", by: "user:u1", request_id: crypto.randomUUID() } }, "job");
    const closed = at({ type: "control.requested", payload: { control_id: controlIdOf("interrupt", new Date(), "r2"), kind: "stop", text: null, reason: "pr_closed", by: "factory", request_id: null } }, "job");
    const view = foldFeed(EMPTY_VIEW, [{ ...claim!, source: "octocat" }, request!, steer, closed]);
    expect(view.activity.map((a) => [a.key, a.actor, a.action, a.detail])).toEqual([
      [claim!.cursor, "octocat", "filed", "Create hello.txt"],
      [steer.cursor, "user:u1", "steered", "Use tabs."],
    ]);
    expect(foldFeed(view, [steer]).activity, "a replayed event adds no row").toHaveLength(2);
  });
});

describe("attempts", () => {
  const TURN2 = TurnId.parse("turn_b");
  const ONE = AttemptNumber.parse(1);
  const requestId = crypto.randomUUID();
  const stopId = controlIdOf("stop", new Date("2026-11-30T02:00:00Z"), crypto.randomUUID());
  const move = (from: "implementing" | "failed", to: "failed" | "queued", cause: "stop" | "retry", moveId: string) =>
    at({ type: "job.stage_changed", payload: { from, to, cause, move_id: moveId, at: new Date().toISOString() } }, "job");
  const closeId = (number: number) => EffectId.parse(`close-pr:job:${number}:${requestId}`);
  const closeStarted = (number: number) =>
    at({ type: "effect.started", payload: { effect_id: closeId(number), args: { op: "close_pr", id: closeId(number), number, headSha: "d".repeat(40), reason: "superseded", byAttempt: AttemptNumber.parse(2) }, attempt: 1, run_id: "run_1", lease_until: new Date().toISOString() } }, "job");
  const attempt1Failed = () => [
    ...claimed(),
    at({ type: "turn.ended", payload: { turn_id: TURN, outcome: "cancelled", last_seq: 0, cost_usd: 0.4 } }),
    at({ type: "pr.opened", payload: { turn_id: TURN, number: 12, url: "https://github.com/acme/web/pull/12", head_sha: "a".repeat(40) } }, "attempt"),
    at({ type: "control.requested", payload: { control_id: stopId, kind: "stop", text: null, reason: "owner", by: "user:owner", request_id: crypto.randomUUID() } }, "job"),
    move("implementing", "failed", "stop", "stop:j"),
  ];
  const retried = () => [
    at({ type: "attempt.retry_requested", payload: { from: ONE, note: "Use the v2 API this time.", by: "user:owner", request_id: requestId } }, "job"),
    at({ type: "attempt.started", payload: { retry: {
      of: ONE, by: "user:owner", request_id: requestId, note: "Use the v2 API this time.",
      failure: { cause: "stop", outcome: "cancelled", at: "2026-11-30T02:00:00.000Z" },
      pr: { number: 12, url: "https://github.com/acme/web/pull/12", closedBy: "factory" },
      spendUsd: 0.4, keepSandboxUntil: "2026-12-03T02:00:00.000Z",
    } } }, "attempt"),
    move("failed", "queued", "retry", "retry:j#2"),
    { ...at({ type: "turn.requested", payload: { turn_id: TURN2, n: 1, kind: "start", prompt: "Create hello.txt\n\nThis is attempt 2 of this job.", model: null } }, "attempt"), turn: TURN2 },
  ];

  test("attempt.started starts a new attempt view: the note shows, the old stop does not read as stopping, Turn 1 appears once per attempt, and view.pr is the new attempt's", () => {
    const before = foldFeed(EMPTY_VIEW, attempt1Failed());
    expect(before.pr).toEqual({ number: 12, url: "https://github.com/acme/web/pull/12" });
    const view = foldFeed(before, retried());
    expect(view.attempt).toBe(2);
    expect(view.pr, "attempt 1's PR is not attempt 2's").toBeNull();
    expect(isStopping(view), "attempt 1's stop does not read as stopping").toBe(false);
    expect(messageRoute(view)).toBe("steer");
    expect(view.turns.map((t) => t.n)).toEqual([1]);
    expect(view.items.filter((i) => i.kind === "turn" && i.mark.phase === "requested").map((i) => i.kind === "turn" && i.n)).toEqual([1, 1]);
    const divider = view.items.find((i) => i.kind === "attempt");
    expect(divider).toMatchObject({ kind: "attempt", n: 2, note: "Use the v2 API this time.", by: "user:owner", failure: "stop", pr: { number: 12, closedBy: "factory" } });
    expect(view.items.findIndex((i) => i.kind === "attempt"), "the divider sits before attempt 2's first turn").toBeLessThan(view.items.findLastIndex((i) => i.kind === "turn"));
    expect(view.prompt, "the header shows the current attempt's prompt").toContain("This is attempt 2");
    expect(view.retry, "the request is spent").toBeNull();

    const opened = foldFeed(view, [at({ type: "pr.opened", payload: { turn_id: TURN2, number: 14, url: "https://github.com/acme/web/pull/14", head_sha: "c".repeat(40) } }, "attempt")]);
    expect(opened.pr).toEqual({ number: 14, url: "https://github.com/acme/web/pull/14" });
  });

  test("two views that each start attempt 2 share no state", () => {
    const first = foldFeed(foldFeed(EMPTY_VIEW, attempt1Failed()), retried());
    const second = foldFeed(foldFeed(EMPTY_VIEW, attempt1Failed()), retried());
    expect(first.turns.map((t) => t.id)).toEqual([TURN2]);
    expect(second.turns.map((t) => t.id), "the reset hands each view its own collections").toEqual([TURN2]);
    expect(second.turns).not.toBe(first.turns);
  });

  test("the Attempts list shows each earlier attempt's cause, PR, cost and sandbox window, and the job total counts every attempt", () => {
    const view = foldFeed(foldFeed(EMPTY_VIEW, attempt1Failed()), retried());
    const late = foldFeed(view, [{ ...at({ type: "turn.ended", payload: { turn_id: TURN2, outcome: "done", last_seq: 0, cost_usd: 0.25 } }), turn: TURN2 }]);
    expect(attemptsOf(late)).toEqual([
      { n: 1, cause: "stop", outcome: "cancelled", pr: { number: 12, url: "https://github.com/acme/web/pull/12", closedBy: "factory" }, model: { usd: 0.4, tokens: null, unpricedTokens: null, unmeteredTurns: 0 }, clock: NO_SANDBOX_CLOCK, keepSandboxUntil: "2026-12-03T02:00:00.000Z" },
      { n: 2, cause: null, outcome: null, pr: null, model: { usd: 0.25, tokens: null, unpricedTokens: null, unmeteredTurns: 0 }, clock: NO_SANDBOX_CLOCK, keepSandboxUntil: null },
    ]);
    expect(attemptModel(late).usd, "the current attempt").toBe(0.25);
    expect(jobModel(late).usd, "every attempt").toBe(0.65);
  });

  test("the Attempts list keeps each earlier attempt's sandbox clock, and a late release of it still cuts its tail", () => {
    const T0 = 1_800_000_000_000;
    const MIN = 60_000;
    const when = (event: FeedEvent["event"], stream: FeedEvent["stream"], ms: number): FeedEvent => ({ ...at(event, stream), at: new Date(T0 + ms).toISOString() });
    const attempt1 = [
      ...claimed(),
      when({ type: "turn.started", payload: { turn_id: TURN, run_id: "trn-1", sandbox_id: "sbx-a" as never, deadline: new Date(T0).toISOString() } }, "attempt", 0),
      when({ type: "turn.ended", payload: { turn_id: TURN, outcome: "cancelled", last_seq: 0, cost_usd: 0.4 } }, "attempt", 5 * MIN),
    ];
    const view = foldFeed(foldFeed(EMPTY_VIEW, attempt1), retried());
    expect(attemptsOf(view)[0]!.model.usd).toBe(0.4);
    expect(jobComputeSeconds(view, T0 + 60 * MIN), "five minutes of work and the idle tail").toBe(20 * 60);
    const released = foldFeed(view, [when({ type: "sandbox.released", payload: { attempt: ONE, sandbox_id: "sbx-a" as never } }, "job", 6 * MIN)]);
    expect(jobComputeSeconds(released, T0 + 60 * MIN)).toBe(6 * 60);
  });

  test("a late checks.finished of attempt 1 after the retry ends attempt 1's checks run, not attempt 2's", () => {
    const T0 = 1_800_000_000_000;
    const MIN = 60_000;
    const SHA = "c".repeat(40);
    const when = (event: FeedEvent["event"], ms: number): FeedEvent => ({ ...at(event, "attempt", 1), at: new Date(T0 + ms).toISOString() });
    const checks = { jobKey: "d-abc", attempt: 1, repo: RepoFullName.parse("acme/web"), sha: SHA, clean: true, producer: "runner" as const, source: "recipe" as const, checks: [], error: null };
    const view = foldFeed(foldFeed(EMPTY_VIEW, [...attempt1Failed(), when({ type: "checks.started", payload: { sha: SHA, run_id: "trn-c" } }, 0)]), retried());
    const late = foldFeed(view, [when({ type: "checks.finished", payload: checks }, 3 * MIN)]);
    expect(attemptsOf(late)[0]!.clock.spans[`checks:${SHA}`], "attempt 1's run").toEqual({ from: T0, to: T0 + 3 * MIN, sandbox: "checks" });
    expect(late.clock, "attempt 2 saw no checks").toEqual(NO_SANDBOX_CLOCK);
    expect(jobComputeSeconds(late, T0 + 60 * MIN), "the run stops counting at its end").toBe(3 * 60);
  });

  test("the job page rounds a two-attempt job's awake time once over every window, as the board does", () => {
    const T0 = 1_800_000_000_000;
    const MIN = 60_000;
    const checksRun = (attempt: number, sha: string, from: number): FeedEvent[] => {
      const when = (event: FeedEvent["event"], ms: number): FeedEvent => ({ ...at(event, "attempt", attempt), at: new Date(T0 + ms).toISOString() });
      const payload = { jobKey: "d-abc", attempt, repo: RepoFullName.parse("acme/web"), sha, clean: true, producer: "runner" as const, source: "recipe" as const, checks: [], error: null };
      return [when({ type: "checks.started", payload: { sha, run_id: `trn-${attempt}` } }, from), when({ type: "checks.finished", payload }, from + 1_400)];
    };
    const first = foldFeed(foldFeed(EMPTY_VIEW, [...attempt1Failed(), ...checksRun(1, "c".repeat(40), 0)]), retried());
    const view = foldFeed(first, checksRun(2, "d".repeat(40), 10 * MIN));
    const now = T0 + 60 * MIN;
    const board = awakeSeconds(jobAwake(attemptsOf(view).map((row) => row.clock)), now);
    expect(jobComputeSeconds(view, now), "2.8 s rounds to 3, not 1 + 1").toBe(3);
    expect(jobComputeSeconds(view, now)).toBe(board);
  });

  test("a retry request shows until the attempt starts, and a refusal shows GitHub's message and frees Retry again", () => {
    const failed = foldFeed(EMPTY_VIEW, attempt1Failed());
    expect(actsOf(failed)).toMatchObject({ stage: "failed", attempt: 1, retryOpen: false });
    const asked = foldFeed(failed, retried().slice(0, 1));
    expect(asked.retry).toEqual({ requestId, from: 1, note: "Use the v2 API this time.", by: "user:owner" });
    expect(actsOf(asked).retryOpen).toBe(true);
    expect(asked.items.at(-1)).toMatchObject({ kind: "notice", actor: "user:owner", text: "pressed Retry job." });

    const refused = foldFeed(asked, [
      closeStarted(12),
      at({ type: "attempt.retry_refused", payload: { from: ONE, request_id: requestId, reason: "close_refused", detail: "Pull request is locked" } }, "job"),
    ]);
    expect(refused.retry).toBeNull();
    expect(refused.retryRefused).toEqual({ requestId, reason: "close_refused", detail: "Pull request is locked", close: { number: 12, merged: false } });
    expect(refused.items.at(-1)).toMatchObject({ kind: "notice", level: "warn", text: "Retry job was refused. PR #12 was not closed: Pull request is locked. Close PR #12 on GitHub, then press Retry again." });
    expect(actsOf(refused).retryOpen).toBe(false);
  });

  test("a close of a PR openPr never recorded names that PR, one found merged reads as merged, and a refused close is not a refused merge", () => {
    const asked = foldFeed(EMPTY_VIEW, [...attempt1Failed().filter((e) => e.event.type !== "pr.opened"), ...retried().slice(0, 1)]);
    expect(asked.pr, "no PR is recorded").toBeNull();
    const effectId = closeId(40);
    const detail = "#40 was merged on GitHub before the factory could close it. Press Retry again to start a new attempt anyway.";
    const merged = foldFeed(asked, [
      closeStarted(40),
      at({ type: "effect.finished", payload: { effect_id: effectId, attempt: 1, result: { kind: "already_merged" } } }, "job"),
      at({ type: "attempt.retry_refused", payload: { from: ONE, request_id: requestId, reason: "close_refused", detail } }, "job"),
    ]);
    expect(merged.retryRefused).toEqual({ requestId, reason: "close_refused", detail, close: { number: 40, merged: true } });
    expect(merged.items.at(-1)).toMatchObject({ kind: "notice", text: expect.stringContaining("PR #40 was merged on GitHub before the factory could close it, so its work is on the base branch.") });

    const refused = foldFeed(asked, [closeStarted(40), at({ type: "effect.finished", payload: { effect_id: effectId, attempt: 1, result: { kind: "refused", reasons: ["The factory has not observed its own PR's author yet."] } } }, "job")]);
    expect(refused.items.at(-1)).toMatchObject({ kind: "notice", level: "warn", text: "PR #40 was not closed: The factory has not observed its own PR's author yet." });
  });

  test("a request refused in the same read it was recorded in still answers the press that made it", () => {
    const failed = foldFeed(EMPTY_VIEW, attempt1Failed());
    const detail = "#12 has commits the factory did not push (head c0a34ec). Close it on GitHub, then press Retry again.";
    const both = foldFeed(failed, [...retried().slice(0, 1), at({ type: "attempt.retry_refused", payload: { from: ONE, request_id: requestId, reason: "pr_not_owned", detail } }, "job")]);
    expect(both.retry, "the request never shows as under way").toBeNull();
    expect(retryAnswered(both, requestId), "the form stops waiting on this request").toBe(true);
    expect(retryAnswered(both, crypto.randomUUID()), "a later press waits on its own request").toBe(false);
  });
});

describe("takeover", () => {
  const ME = ActorId.parse("user:me");
  const OTHER = ActorId.parse("user:other");
  const ONE = AttemptNumber.parse(1);
  const changed = (how: "take_over" | "hand_back" | "force", driver: string | null, previous: string | null, by: string, note: string | null = null, attempt = ONE) =>
    at({ type: "driver.changed", payload: { attempt, how, driver, previous, note, by, request_id: crypto.randomUUID() } }, "job");
  const started = () => at({ type: "turn.started", payload: { turn_id: TURN, run_id: "trn-1", sandbox_id: "sbx-1" as never, deadline: new Date().toISOString() } }, "attempt");
  const owner = { actor: ME, role: "owner" } as const;

  test("a take over holds the job for its driver, and a hand back with a note releases it and leaves the note on its row", () => {
    const start = [...claimed(), started()];
    const taken = changed("take_over", ME, null, ME);
    const held = foldFeed(EMPTY_VIEW, [...start, taken]);
    expect(held.driver).toEqual({ by: ME, since: taken.at, how: "take_over" });
    expect(actsOf(held).driver).toBe(ME);
    expect(held.items.at(-1)).toMatchObject({ kind: "driver", how: "take_over", by: ME, driver: ME, previous: null, note: null });

    const back = foldFeed(held, [changed("hand_back", null, ME, ME, "Use the v2 API.")]);
    expect(back.driver).toBeNull();
    expect(actsOf(back).driver).toBeNull();
    expect(back.items.at(-1)).toMatchObject({ kind: "driver", how: "hand_back", by: ME, driver: null, previous: ME, note: "Use the v2 API." });
  });

  test("an owner's forced take over names the person it took the hold from, and a forced hand back ends the hold", () => {
    const forced = foldFeed(EMPTY_VIEW, [...claimed(), started(), changed("take_over", OTHER, null, OTHER), changed("force", ME, OTHER, ME)]);
    expect(forced.driver).toMatchObject({ by: ME, how: "force" });
    expect(forced.items.at(-1)).toMatchObject({ kind: "driver", how: "force", driver: ME, previous: OTHER });
    expect(foldFeed(forced, [changed("force", null, ME, OTHER)]).driver).toBeNull();
  });

  test("while another person holds the job, the page refuses steer, interrupt and Retry PR with held_by naming them, and offers an owner a forced take over and hand back", () => {
    const view = foldFeed(EMPTY_VIEW, [...claimed(), started(), changed("take_over", OTHER, null, OTHER)]);
    const can = jobActions(actsOf(view), owner);
    expect([can.steer, can.interrupt, can.retryPr]).toEqual([{ no: "held_by", by: OTHER }, { no: "held_by", by: OTHER }, { no: "held_by", by: OTHER }]);
    expect([can.takeOver, can.handBack, can.stop]).toEqual(["force", "force", true]);
    expect(jobActions(actsOf(view), { actor: OTHER, role: "owner" }).steer, "the driver may steer").toBe(true);
  });

  test("a hold never outlives the attempt: a failed job has no driver, and attempt 2 starts with none", () => {
    const held = foldFeed(EMPTY_VIEW, [...claimed(), started(), changed("take_over", ME, null, ME)]);
    const failed = foldFeed(held, [at({ type: "job.stage_changed", payload: { from: "implementing", to: "failed", cause: "stop", move_id: "stop:x", at: new Date().toISOString() } }, "job")]);
    expect(actsOf(failed).driver).toBeNull();
    const retry = foldFeed(failed, [
      at({ type: "attempt.started", payload: { retry: {
        of: ONE, by: ME, request_id: crypto.randomUUID(), note: null,
        failure: { cause: "stop", outcome: "cancelled", at: "2026-11-30T02:00:00.000Z" },
        pr: null, spendUsd: 0, keepSandboxUntil: "2026-12-03T02:00:00.000Z",
      } } }, "attempt"),
      at({ type: "job.stage_changed", payload: { from: "failed", to: "queued", cause: "retry", move_id: "retry:x#2", at: new Date().toISOString() } }, "job"),
    ]);
    expect([retry.attempt, retry.driver, actsOf(retry).driver]).toEqual([2, null, null]);
    expect(foldFeed(retry, [changed("take_over", OTHER, null, OTHER, null, ONE)]).driver, "a late attempt-1 change does not hold attempt 2").toBeNull();
  });

  test("commands count since the latest turn request and until a later turn's PR settles, and an unended command is open", () => {
    const C1 = CommandId.parse(`cmd_${"a".repeat(24)}`);
    const TURN2 = TurnId.parse("turn_b");
    const base = foldFeed(EMPTY_VIEW, [...claimed(), changed("take_over", ME, null, ME)]);
    const asked = foldFeed(base, [at({ type: "command.requested", payload: { id: C1, text: "bun test", by: ME, request_id: crypto.randomUUID() } }, "attempt")]);
    expect(actsOf(asked)).toMatchObject({ commandOpen: true, commandsUnpushed: 0 });
    const ended = foldFeed(asked, [at({ type: "command.ended", payload: { id: C1, outcome: "ok", exit_code: 0, bytes: 10, truncated: false } }, "attempt")]);
    expect(actsOf(ended)).toMatchObject({ commandOpen: false, commandsUnpushed: 1 });
    const turn = foldFeed(ended, [{ ...at({ type: "turn.requested", payload: { turn_id: TURN2, n: 2, kind: "steer", prompt: "push it", model: null } }, "attempt"), turn: TURN2 }]);
    expect(actsOf(turn), "requesting a turn does not push the edits").toMatchObject({ commandsUnpushed: 1 });
    const pushed = foldFeed(turn, [at({ type: "pr.opened", payload: { turn_id: TURN2, number: 7, url: "https://github.com/acme/web/pull/7", head_sha: "e".repeat(40) } }, "attempt")]);
    expect(actsOf(pushed)).toMatchObject({ commandsUnpushed: 0 });
  });
});

describe("commands", () => {
  const ME = ActorId.parse("user:me");
  const ONE = AttemptNumber.parse(1);
  const C1 = CommandId.parse(`cmd_${"a".repeat(24)}`);
  const C2 = CommandId.parse(`cmd_${"b".repeat(24)}`);
  const owner = { actor: ME, role: "owner" } as const;
  const requested = (id: CommandId, text: string, requestId: string = crypto.randomUUID()) => at({ type: "command.requested", payload: { id, text, by: ME, request_id: requestId } }, "attempt");
  const startedCmd = (id: CommandId) => at({ type: "command.started", payload: { id, run_id: `trn-${id.slice(-3)}` } }, "attempt");
  const output = (id: CommandId, seq: number, text: string, stream: "out" | "err" = "out"): FeedEvent => ({ ...at({ type: "command.output", payload: { id, seq, stream, text } }, "command"), turn: null });
  const ended = (id: CommandId, outcome: "ok" | "exit_nonzero" | "timeout" | "lost" | "refused", exitCode: number | null, truncated = false) =>
    at({ type: "command.ended", payload: { id, outcome, exit_code: exitCode, bytes: 42, truncated } }, "attempt");
  const attached = () => at({ type: "sandbox.attached", payload: { name: "factory-abc", sandbox_id: "sbx-1" as never, snapshot_id: "snp-1" as never } }, "attempt");
  const prepared = () => at({ type: "workspace.prepared", payload: { path: "/workspace/acme-web", base_sha: "a".repeat(40), mode: "clone" } }, "attempt");
  const released = (attempt = ONE) => at({ type: "sandbox.released", payload: { attempt, sandbox_id: "sbx-1" as never } }, "job");
  const held = () => at({ type: "driver.changed", payload: { attempt: ONE, how: "take_over", driver: ME, previous: null, note: null, by: ME, request_id: crypto.randomUUID() } }, "job");
  const fail = (moveId: string) => at({ type: "job.stage_changed", payload: { from: "implementing", to: "failed", cause: "stop", move_id: moveId, at: new Date().toISOString() } }, "job");
  const turnEnded = () => at({ type: "turn.ended", payload: { turn_id: TURN, outcome: "done", last_seq: 0, cost_usd: null } }, "attempt");
  const ready = () => foldFeed(EMPTY_VIEW, [...claimed(), attached(), prepared(), turnEnded(), held()]);

  test("a command folds from requested to running to ended, with its output in seq order whatever order the chunks arrive in", () => {
    const pressed = crypto.randomUUID();
    const asked = foldFeed(ready(), [requested(C1, "bun test", pressed)]);
    expect(asked.commands).toEqual([expect.objectContaining({ id: C1, text: "bun test", by: ME, requestId: pressed, phase: { kind: "requested" }, output: [] })]);
    const running = foldFeed(asked, [startedCmd(C1), output(C1, 2, "2 pass\n"), output(C1, 1, "bun test v1.3\n"), output(C1, 3, "oops\n", "err")]);
    expect(running.commands[0]!.phase).toEqual({ kind: "running", runId: "trn-aaa" });
    expect(running.commands[0]!.output).toEqual([
      { seq: 1, stream: "out", text: "bun test v1.3\n" },
      { seq: 2, stream: "out", text: "2 pass\n" },
      { seq: 3, stream: "err", text: "oops\n" },
    ]);
    const done = foldFeed(running, [ended(C1, "exit_nonzero", 1, true)]);
    expect(done.commands[0]!.phase).toEqual({ kind: "ended", outcome: "exit_nonzero", exitCode: 1, bytes: 42, truncated: true });
    expect(asked.commands[0]!.phase, "the fold never mutates an earlier view").toEqual({ kind: "requested" });
    expect(running.commands[0]!.phase.kind).toBe("running");
  });

  test("a command's text is display-sanitized, so a bidi override reads as a marker", () => {
    const asked = foldFeed(ready(), [requested(C1, "rm -rf build ‮# gnp")]);
    expect(asked.commands[0]!.text).toBe("rm -rf build ⟦U+202E⟧# gnp");
  });

  test("a chunk whose seq repeats under a new cursor is not doubled, and a chunk for a command the attempt never requested is dropped", () => {
    const running = foldFeed(ready(), [requested(C1, "ls"), startedCmd(C1), output(C1, 1, "a\n")]);
    const again = foldFeed(running, [output(C1, 1, "a\n"), output(C2, 1, "stray\n")]);
    expect(again.commands.map((c) => c.output)).toEqual([[{ seq: 1, stream: "out", text: "a\n" }]]);
  });

  test("earlier commands of the attempt stay in request order, and attempt 2 starts with none", () => {
    const two = foldFeed(ready(), [requested(C1, "ls"), ended(C1, "ok", 0), requested(C2, "git status")]);
    expect(two.commands.map((c) => [c.text, c.phase.kind])).toEqual([["ls", "ended"], ["git status", "requested"]]);
    const retried = foldFeed(two, [
      ended(C2, "lost", null),
      fail("stop:x"),
      at({ type: "attempt.started", payload: { retry: { of: ONE, by: ME, request_id: crypto.randomUUID(), note: null, failure: { cause: "stop", outcome: "cancelled", at: "2026-11-30T02:00:00.000Z" }, pr: null, spendUsd: 0, keepSandboxUntil: "2026-12-03T02:00:00.000Z" } } }, "attempt"),
    ]);
    expect(retried.commands).toEqual([]);
    expect(actsOf(retried)).toMatchObject({ commandOpen: false, sandbox: "none" });
    expect(foldFeed(retried, [output(C1, 2, "late\n")]).commands, "a late chunk of attempt 1's command is not attempt 2's").toEqual([]);
  });

  test("actsOf reads the sandbox as the board does: attached once it is attached and its workspace prepared, kept when the job failed, none once the attempt's sandbox is released", () => {
    expect(actsOf(foldFeed(EMPTY_VIEW, [...claimed(), attached()])).sandbox, "a workspace is not prepared yet").toBe("none");
    const live = ready();
    expect(actsOf(live).sandbox).toBe("attached");
    const failed = foldFeed(live, [fail("stop:y")]);
    expect(actsOf(failed).sandbox).toBe("kept");
    expect(actsOf(foldFeed(failed, [released(AttemptNumber.parse(2))])).sandbox, "another attempt's release").toBe("kept");
    expect(actsOf(foldFeed(failed, [released()])).sandbox).toBe("none");
  });

  test("an open command refuses another with command_open, a live turn refuses it with turn_live, and an ended one frees the box", () => {
    const idle = ready();
    expect(jobActions(actsOf(idle), owner).runCommand).toBe(true);
    const open = foldFeed(idle, [requested(C1, "sleep 5")]);
    expect(actsOf(open).commandOpen).toBe(true);
    expect(jobActions(actsOf(open), owner).runCommand).toEqual({ no: "command_open" });
    expect(jobActions(actsOf(foldFeed(open, [ended(C1, "timeout", 124)])), owner).runCommand).toBe(true);
    const turn = foldFeed(EMPTY_VIEW, [...claimed(), attached(), prepared(), held()]);
    expect(jobActions(actsOf(turn), owner).runCommand, "the first turn is still pending").toEqual({ no: "turn_live" });
  });
});

describe("the recipe's checks", () => {
  const HEAD = "a".repeat(40);
  const NEXT = "b".repeat(40);
  const check = (name: "test" | "lint", passed: boolean) => ({ name, command: `bun run ${name}`, exitCode: passed ? 0 : 1, startedAt: new Date(0).toISOString(), durationMs: 1_200, outputTail: passed ? "" : "error: lint failed", passed });
  const finished = (sha: string, checks: ReturnType<typeof check>[], error: string | null = null) =>
    at({ type: "checks.finished", payload: { jobKey: "d-abc", attempt: 1, repo: RepoFullName.parse("acme/web"), sha, clean: true, producer: "runner", source: "recipe", checks, error } }, "attempt");

  test("a start shows a running panel; the result replaces it and lands in the timeline with each check", () => {
    const running = foldFeed(EMPTY_VIEW, [...claimed(), at({ type: "checks.started", payload: { sha: HEAD, run_id: "trn-c" } }, "attempt")]);
    expect(running.checks).toMatchObject({ sha: HEAD, running: true });
    expect(running.items.at(-1)).toMatchObject({ kind: "notice", text: "Started the recipe's checks at aaaaaaa in a sandbox of their own." });
    const done = foldFeed(running, [finished(HEAD, [check("test", true), check("lint", false)])]);
    expect(done.checks).toMatchObject({ sha: HEAD, running: false, error: null, checks: [{ name: "test", passed: true }, { name: "lint", passed: false, outputTail: "error: lint failed" }] });
    expect(done.items.at(-1)).toMatchObject({ kind: "checks", sha: HEAD, error: null });
  });

  test("an older head's late result does not replace a newer head's finished checks", () => {
    const started = (sha: string, run: string) => at({ type: "checks.started", payload: { sha, run_id: run } }, "attempt");
    const view = foldFeed(EMPTY_VIEW, [...claimed(), started(HEAD, "trn-h"), started(NEXT, "trn-n"), finished(NEXT, [check("test", true)]), finished(HEAD, [check("lint", false)])]);
    expect(view.checks).toMatchObject({ sha: NEXT, running: false, checks: [{ name: "test", passed: true }] });
    expect(view.items.at(-1)).toMatchObject({ kind: "checks", sha: HEAD });
  });

  test("an older head's late result stays in the timeline but does not replace a newer head's running checks", () => {
    const view = foldFeed(EMPTY_VIEW, [
      ...claimed(),
      at({ type: "checks.started", payload: { sha: HEAD, run_id: "trn-h" } }, "attempt"),
      at({ type: "checks.started", payload: { sha: NEXT, run_id: "trn-n" } }, "attempt"),
      finished(HEAD, [check("test", true)]),
    ]);
    expect(view.checks).toMatchObject({ sha: NEXT, running: true });
    expect(view.items.at(-1)).toMatchObject({ kind: "checks", sha: HEAD });
  });
});
