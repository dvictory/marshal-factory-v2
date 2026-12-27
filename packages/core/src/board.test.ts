import type { EvidenceSummary } from "./evidence";
import { describe, expect, test } from "bun:test";
import { type ActionState, BOARD_COLUMNS, boardCard, type BoardRow, type DecisionRow, jobActions } from "./board";
import { ActorId, ROLES } from "./actors";
import { CommandId, NO_COMMANDS } from "./commands";
import { BUGBOT_LATE, BUGBOT_WAIT_MS, decideMerge } from "./merge-decision";
import { harnessLine } from "./harness";
import { MAX_ATTEMPTS } from "./retry";
import { NO_REACTOR_FAILURES } from "./reactor-failure";
import { JobId, RepoFullName, TurnId } from "./ids";
import { agentQuestionId } from "./questions";

const TURN = TurnId.parse("t-0000000000000001");
import { STAGES } from "./stages";

const row = (over: Partial<BoardRow> = {}): BoardRow => ({
  id: JobId.parse("dashboard:00000000-0000-4000-8000-000000000000"),
  key: "d-abcdefgh",
  title: "Create hello.txt",
  harness: "claude",
  model: null,
  repo: RepoFullName.parse("acme/web"),
  stage: "implementing",
  stageAt: new Date("2026-11-26T10:00:00Z"),
  claimedAt: new Date("2026-11-26T10:00:00Z"),
  claimTx: "1",
  lastActivityAt: new Date("2026-11-26T10:00:00Z"),
  stageCause: null,
  stageEventId: null,
  attempt: 1,
  spend: { model: { usd: 0.12, tokens: null, unpricedTokens: null, unmeteredTurns: 0 }, awake: [] },
  pr: null,
  turn: null,
  prFailure: null,
  question: null,
  stopRequested: false,
  prState: null,
  observed: null,
  decision: null,
  merging: null,
  watch: null,
  retry: null,
  dismissedItem: null,
  driver: null,
  turns: 1,
  commands: NO_COMMANDS,
  sandboxLive: true,
  prPushing: false,
  prDispatched: false,
  setupFailure: null,
  evidence: null,
  prHead: null,
  reactorFailure: NO_REACTOR_FAILURES,
  ...over,
});

const OWNER = { actor: ActorId.parse("user:owner"), role: "owner" } as const;

const state = (over: Partial<ActionState> = {}): ActionState => ({
  stage: "pr",
  attempt: 1,
  stopRequested: false,
  prState: "open",
  decision: null,
  merging: null,
  watch: null,
  retryOpen: false,
  dismissible: null,
  turns: 1,
  live: false,
  pushing: false,
  question: false,
  driver: null,
  commandOpen: false,
  commandsUnpushed: 0,
  sandbox: "attached",
  ...over,
});

const since = new Date("2026-11-26T09:59:00Z");

describe("the board", () => {
  test("BOARD_COLUMNS equals STAGES", () => {
    expect(BOARD_COLUMNS).toEqual(STAGES);
  });

  test("a pending or running turn is live; an ended one is not", () => {
    expect(boardCard(row({ turn: { id: TURN, kind: "start", state: "running", outcome: null, since } })).live).toEqual({ kind: "start", state: "running", since });
    expect(boardCard(row({ turn: { id: TURN, kind: "start", state: "pending", outcome: null, since } })).live).toEqual({ kind: "start", state: "pending", since });
    expect(boardCard(row({ turn: { id: TURN, kind: "start", state: "done", outcome: "done", since } })).live).toBeNull();
  });

  test("a failed job whose last turn failed needs attention with that outcome; a done turn or a working stage needs none", () => {
    expect(boardCard(row({ stage: "failed", turn: { id: TURN, kind: "start", state: "failed", outcome: "failed_sandbox", since } })).attention).toEqual({ kind: "failed", outcome: "failed_sandbox", setup: null });
    expect(boardCard(row({ stage: "failed", turn: { id: TURN, kind: "start", state: "done", outcome: "done", since } })).attention).toBeNull();
    expect(boardCard(row({ stage: "implementing", turn: { id: TURN, kind: "start", state: "failed", outcome: "failed_agent", since } })).attention).toBeNull();
  });

  test("a waiting job whose latest turn's PR failed needs attention with the reason; the same failure at another stage needs none", () => {
    const done = { id: TURN, kind: "start", state: "done", outcome: "done", since } as const;
    const noChanges = { id: agentQuestionId(TURN, 1), text: "No PR: the turn changed no files", options: [] };
    expect(boardCard(row({ stage: "waiting", turn: done, prFailure: "not_installed" })).attention).toEqual({ kind: "pr_failed", reason: "not_installed", turn: TURN });
    expect(boardCard(row({ stage: "pr", turn: done, prFailure: "not_installed" })).attention).toBeNull();
    expect(boardCard(row({ stage: "waiting", turn: done, prFailure: "no_changes", question: noChanges })).attention, "an open question wins over its PR failure").toEqual({ kind: "question", ...noChanges });
    expect(boardCard(row({ stage: "queued", turn: done, question: { ...noChanges, text: "Which name?" } })).attention, "a question shows only while the job waits").toBeNull();
    expect(boardCard(row({ stage: "waiting", turn: done })).attention).toBeNull();
  });

  test("the card carries no turn row, only live, attention, CI, evidence, whether the attempt dispatched a PR, and the state jobActions reads", () => {
    expect(Object.keys(boardCard(row())).sort()).toEqual(["acts", "attempt", "attention", "ci", "claimedAt", "claimTx", "evidence", "lastActivityAt", "id", "key", "live", "dismissedItem", "driver", "harness", "model", "pr", "prDispatched", "repo", "spend", "stage", "stageAt", "stageCause", "stageEventId", "title"].sort());
  });

  test("the card carries the job's harness and model, so it words them as the job page does", () => {
    expect(harnessLine(boardCard(row({ harness: "codex", model: "gpt-6.2-sol" })))).toBe("Codex · GPT-6.2 Sol");
    expect(harnessLine(boardCard(row())), "a job on the harness default").toBe("Claude Code · Default");
  });

  test("the card words the recipe's checks against the PR head, and shows nothing before any ran", () => {
    const sha = "a".repeat(40);
    const evidence: EvidenceSummary = { sha, attempt: 1, clean: true, producer: "runner", source: "recipe", at: "2026-11-26T10:00:00.000Z", checks: [] };
    const passing: EvidenceSummary = { ...evidence, checks: [{ name: "test", passed: true, exitCode: 0, durationMs: 5 }] };
    const failing: EvidenceSummary = { ...evidence, checks: [{ name: "test", passed: true, exitCode: 0, durationMs: 5 }, { name: "lint", passed: false, exitCode: 1, durationMs: 5 }] };
    expect(boardCard(row()).evidence).toBeNull();
    expect(boardCard(row({ evidence: passing, prHead: sha })).evidence).toEqual({ text: "Verified at aaaaaaa · 1/1 check", tone: "success" });
    expect(boardCard(row({ evidence: failing, prHead: sha })).evidence).toEqual({ text: "Checks failed at aaaaaaa · 1/2 checks", tone: "destructive" });
    expect(boardCard(row({ evidence: passing, prHead: "b".repeat(40) })).evidence, "a newer head").toEqual({ text: "Not verified at head", tone: "warning" });
    expect(boardCard(row({ evidence: { ...evidence, checks: [], error: "the commit could not be fetched" }, prHead: sha })).evidence).toEqual({ text: "Checks did not run at aaaaaaa", tone: "warning" });
  });

  test("a queued job with no turn is waiting for a slot; once it has a turn it is not", () => {
    expect(boardCard(row({ stage: "queued" })).attention).toEqual({ kind: "slot" });
    expect(boardCard(row({ stage: "queued", turn: { id: TURN, kind: "start", state: "pending", outcome: null, since } })).attention).toBeNull();
  });

  test("a stop shows Stopping until the job is terminal, and an interrupted turn of a working job shows Interrupted", () => {
    const interrupted = { id: TURN, kind: "start", state: "cancelled", outcome: "interrupted", since } as const;
    expect(boardCard(row({ stopRequested: true, turn: { ...interrupted, state: "running", outcome: null } })).attention).toEqual({ kind: "stopping" });
    expect(boardCard(row({ stopRequested: true, stage: "failed", turn: { ...interrupted, outcome: "cancelled" } })).attention).toEqual({ kind: "failed", outcome: "cancelled", setup: null });
    expect(boardCard(row({ turn: interrupted })).attention).toEqual({ kind: "interrupted", turn: TURN });
    expect(boardCard(row({ stage: "merged", turn: interrupted })).attention).toBeNull();
  });

  test("an open PR's checks show on the card, and its attention is the recorded decision: blockers first, then reasons", () => {
    const pr = { number: 7, url: "https://github.com/acme/web/pull/7" };
    const observed = (checks: NonNullable<BoardRow["observed"]>["checks"]) => ({ state: "open" as const, checks, headOwned: true, mergeable: "mergeable" as const });
    const at = (checks: NonNullable<BoardRow["observed"]>["checks"], decision: DecisionRow | null = null) => boardCard(row({ stage: "pr", pr, observed: observed(checks), decision }));
    expect(at({ kind: "read", value: { kind: "pending", names: ["test"] } }).ci).toEqual({ state: "running" });
    expect(at({ kind: "read", value: { kind: "success", names: ["test"] } }).ci).toEqual({ state: "passed" });
    expect(at({ kind: "read", value: { kind: "failure", failed: [{ name: "test", runId: 3 }] } }).ci).toEqual({ state: "failed", names: ["test"] });
    expect(at({ kind: "read", value: { kind: "none" } }).ci).toEqual({ state: "none" });
    type Checks = NonNullable<BoardRow["observed"]>["checks"];
    const missing: Checks = { kind: "missing_permission", grant: "checksRead", needs: ["statuses"], detail: "422" };
    const handover: DecisionRow = { headSha: "a".repeat(40), outcome: "handover", blockers: ["The App needs Commit statuses read."], reasons: ["The agent didn't report an assessment."] };
    expect([at(missing).ci, at(missing, handover).attention]).toEqual([null, { kind: "handover", reason: "The App needs Commit statuses read.", headSha: "a".repeat(40) }]);
    const green: Checks = { kind: "read", value: { kind: "success", names: ["test"] } };
    expect(at(green, { headSha: "a".repeat(40), outcome: "handover", blockers: [], reasons: ["No CI ran on this repo. A human must review."] }).attention).toEqual({ kind: "handover", reason: "No CI ran on this repo. A human must review.", headSha: "a".repeat(40) });
    expect(at(green, { headSha: "a".repeat(40), outcome: "would_merge", blockers: [], reasons: [] }).attention).toEqual({ kind: "would_merge", headSha: "a".repeat(40) });
    expect(at(green, { headSha: "a".repeat(40), outcome: "pending", blockers: ["Checks are still running on the latest commit."], reasons: [] }).attention, "pending is no handover").toBeNull();
    expect(boardCard(row({ stage: "pr", pr, observed: observed(green), decision: { headSha: "a".repeat(40), outcome: "would_merge", blockers: [], reasons: [] }, merging: "merge:j:a:r1" })).attention).toEqual({ kind: "merging" });
    expect(boardCard(row({ stage: "implementing", pr, observed: observed(green), decision: handover })).attention, "a loop turn at work shows no handover").toBeNull();
  });

  test("a handover for a required Bugbot names Bugbot on the card and still offers the owner's Merge", () => {
    const head = "a".repeat(40);
    const { outcome, blockers, reasons } = decideMerge({
      pr: { headSha: head, draft: false, mergeable: "mergeable", checks: { kind: "read", value: { kind: "success", names: ["test"] } }, bugbot: { state: "pending" }, baseRef: "main", author: "marshal-factory[bot]", reviews: [], files: [], filesTruncated: false },
      baseBranch: "main",
      headOwned: true,
      purpose: "work",
      assessment: { recommendation: "merge", interpretation: "Rename it.", assumptions: [], confidence: { confident: true } },
      limits: [],
      refused: null,
      autonomy: "auto",
      requireBugbot: true,
      waitedMs: BUGBOT_WAIT_MS,
    });
    const card = boardCard(row({ stage: "pr", prState: "open", pr: { number: 7, url: "https://github.com/acme/web/pull/7" }, observed: { state: "open", checks: { kind: "read", value: { kind: "success", names: ["test"] } }, headOwned: true, mergeable: "mergeable" }, decision: { headSha: head, outcome, blockers, reasons } }));
    expect(card.attention).toEqual({ kind: "handover", reason: BUGBOT_LATE, headSha: head });
    expect(jobActions(card.acts, OWNER).merge).toEqual({ headSha: head });
  });

  test("jobActions keeps Phase 2's Merge answer for every Phase 2 fixture, and names the reason it is not offered", () => {
    const head = "a".repeat(40);
    const offer = (over: Partial<ActionState> = {}) => jobActions(state({ decision: { headSha: head, blockers: [] }, ...over }), OWNER).merge;
    expect(offer()).toEqual({ headSha: head });
    expect(offer({ decision: { headSha: head, blockers: ["Checks are still running on the latest commit."] } })).toEqual({ no: "not_offered" });
    expect(offer({ merging: `merge:dashboard:j1:${head}:r1` }), "an open approval or merge effect").toEqual({ no: "merging" });
    expect(offer({ decision: null })).toEqual({ no: "not_offered" });
    expect(offer({ prState: "merged" })).toEqual({ no: "not_offered" });
    expect(offer({ stage: "implementing" })).toEqual({ no: "not_offered" });
    expect(offer({ stopRequested: true })).toEqual({ no: "stopping" });
  });

  test("a job the PR-closed ladder failed shows Closed on GitHub, and a merged job shows no CI", () => {
    const closed = boardCard(row({ stage: "failed", stageCause: "closed", turn: { id: TURN, kind: "start", state: "done", outcome: "interrupted", since } }));
    expect(closed.attention).toEqual({ kind: "closed" });
    expect(boardCard(row({ stage: "merged", observed: { state: "merged", checks: { kind: "read", value: { kind: "success", names: [] } }, headOwned: true, mergeable: "unknown" } })).ci).toBeNull();
  });

  test("a factory merge shows its watch on the card: Watching until the window ends, Reverted #n, or the failed revert, and Retry revert is offered once", () => {
    const at = new Date("2026-11-27T10:00:00Z");
    const merged = (watch: BoardRow["watch"], now = new Date("2026-11-27T10:05:00Z")) => boardCard(row({ stage: "merged", watch }), now).attention;
    const watch = { at, state: null, detail: null, revertNumber: null, retried: false };
    expect(merged(watch)).toEqual({ kind: "watching", until: new Date("2026-11-27T11:00:00Z") });
    expect(merged(watch, new Date("2026-11-27T11:00:00Z")), "a watch that never ended shows nothing past its window").toBeNull();
    expect(merged({ ...watch, state: "reverting" })).toEqual({ kind: "reverting" });
    expect(merged({ ...watch, state: "reverted", revertNumber: 14 })).toEqual({ kind: "reverted", number: 14 });
    expect(merged({ ...watch, state: "revert_failed", detail: "FORBIDDEN" })).toEqual({ kind: "revert_failed", reason: "FORBIDDEN", retried: false });
    expect(merged({ ...watch, state: "retrying", retried: true })).toEqual({ kind: "reverting" });
    expect(merged({ ...watch, state: "red_preexisting" })).toEqual({ kind: "red_preexisting" });
    expect(merged({ ...watch, state: "green" })).toBeNull();
    expect(merged(null), "a human merge has no watch").toBeNull();

    const retry = (over: Partial<ActionState>) => jobActions(state({ stage: "merged", prState: "merged", watch: { state: "revert_failed", retried: false }, ...over }), OWNER).retryRevert;
    expect(retry({})).toBe(true);
    expect(retry({ watch: { state: "revert_failed", retried: true } })).toEqual({ no: "not_offered" });
    expect(retry({ watch: { state: "reverted", retried: false } })).toEqual({ no: "not_offered" });
    expect(retry({ watch: null })).toEqual({ no: "not_offered" });
  });

  test("retryJob is offered only on a failed job with no open request, and each refusal names its reason", () => {
    const retry = (over: Partial<ActionState>) => jobActions(state({ stage: "failed", prState: "closed", ...over }), OWNER).retryJob;
    expect(retry({})).toBe(true);
    expect(retry({ attempt: MAX_ATTEMPTS - 1 })).toBe(true);
    for (const stage of ["queued", "triage", "implementing", "waiting", "pr", "merged"] as const) expect(retry({ stage }), stage).toEqual({ no: "not_failed" });
    expect(retry({ attempt: MAX_ATTEMPTS })).toEqual({ no: "too_many_attempts" });
    expect(retry({ retryOpen: true })).toEqual({ no: "retry_open" });
    expect(retry({ stage: "merged", retryOpen: true }), "a merged job's open request is void").toEqual({ no: "not_failed" });
  });

  test("every role the contract lets act is offered the same answers, so no role refusal hides a state refusal", () => {
    for (const role of ROLES) {
      expect(jobActions(state({ stage: "failed" }), { actor: ActorId.parse(`user:${role}`), role }).retryJob, role).toBe(true);
      expect(jobActions(state({ decision: { headSha: "b".repeat(40), blockers: [] } }), { actor: ActorId.parse(`user:${role}`), role }).merge, role).toEqual({ headSha: "b".repeat(40) });
    }
  });

  test("the card of a retried job shows attempt 2 and the job total, and carries the state jobActions reads", () => {
    const spend = { model: { usd: 1.75, tokens: null, unpricedTokens: null, unmeteredTurns: 0 }, awake: [{ from: 0, to: 1_200_000 }] };
    const card = boardCard(row({ stage: "queued", attempt: 2, spend, stopRequested: true, retry: null, turn: null }));
    expect(card.attempt).toBe(2);
    expect(card.spend, "the spend of every attempt").toEqual(spend);
    expect(card.acts).toEqual({ stage: "queued", attempt: 2, stopRequested: true, prState: null, decision: null, merging: null, watch: null, retryOpen: false, dismissible: null, turns: 1, live: false, pushing: false, question: false, driver: null, commandOpen: false, commandsUnpushed: 0, sandbox: "attached" });
    const open = boardCard(row({ stage: "failed", retry: { requestId: crypto.randomUUID(), from: 1, note: "use the v2 API", by: "user:owner" } }));
    expect(open.acts.retryOpen).toBe(true);
    expect(jobActions(open.acts, OWNER).retryJob).toEqual({ no: "retry_open" });
  });
});

describe("takeover in jobActions", () => {
  const ALICE = { actor: ActorId.parse("user:alice"), role: "member" } as const;
  const BOB = { actor: ActorId.parse("user:bob"), role: "member" } as const;
  const BOSS = { actor: ActorId.parse("user:boss"), role: "owner" } as const;
  const heldBy = (over: Partial<ActionState> = {}) => state({ stage: "implementing", prState: null, driver: ALICE.actor, ...over });

  test("jobActions for a member, for the driver and for an owner", () => {
    const free = state({ stage: "implementing", prState: null });
    for (const me of [ALICE, BOB, BOSS]) {
      const can = jobActions(free, me);
      expect(can.takeOver, me.actor).toBe(true);
      expect(can.handBack, me.actor).toEqual({ no: "not_held" });
      expect([can.steer, can.interrupt, can.stop, can.retryPr], me.actor).toEqual([true, true, true, true]);
    }

    const driver = jobActions(heldBy(), ALICE);
    expect([driver.takeOver, driver.handBack, driver.steer, driver.interrupt, driver.stop, driver.retryPr], "the driver keeps every control").toEqual([true, true, true, true, true, true]);

    const member = jobActions(heldBy(), BOB);
    expect(member.takeOver).toEqual({ no: "held_by", by: ALICE.actor });
    expect(member.handBack).toEqual({ no: "not_driver", by: ALICE.actor });
    for (const name of ["steer", "interrupt", "retryPr"] as const) expect(member[name], name).toEqual({ no: "held_by", by: ALICE.actor });
    expect(member.stop, "Stop stays open to every role while held").toBe(true);

    const owner = jobActions(heldBy(), BOSS);
    expect(owner.takeOver, "an owner may force a take over").toBe("force");
    expect(owner.handBack, "an owner may force a hand back").toBe("force");
    expect(owner.steer, "an owner is not the driver either").toEqual({ no: "held_by", by: ALICE.actor });
    expect(owner.stop).toBe(true);

    const waiting = (over: Partial<ActionState>) => state({ stage: "waiting", prState: null, question: true, ...over });
    expect(jobActions(waiting({}), BOB).answer).toBe(true);
    expect(jobActions(waiting({ driver: ALICE.actor }), BOB).answer).toEqual({ no: "held_by", by: ALICE.actor });
    expect(jobActions(waiting({ driver: ALICE.actor }), ALICE).answer).toBe(true);
    expect(jobActions(waiting({ question: false }), BOB).answer).toEqual({ no: "not_offered" });
    expect(jobActions(state({ stage: "implementing", question: true }), BOB).answer, "an answer needs stage waiting").toEqual({ no: "not_offered" });
    expect(jobActions(waiting({}), BOB).stop, "a waiting job can be stopped").toBe(true);
    expect(jobActions(waiting({}), BOB).interrupt).toEqual({ no: "no_control" });

    const pr = state({ decision: { headSha: "b".repeat(40), blockers: [] }, driver: ALICE.actor });
    expect(jobActions(pr, ALICE).merge, "Merge is the driver's while held").toEqual({ headSha: "b".repeat(40) });
    expect(jobActions(pr, BOB).merge).toEqual({ no: "held_by", by: ALICE.actor });
    expect(jobActions(pr, BOSS).merge).toEqual({ no: "held_by", by: ALICE.actor });
  });

  test("a take over is refused on a terminal job, while stopping or merging, and on an attempt with no turn", () => {
    for (const stage of ["failed", "merged"] as const) expect(jobActions(state({ stage }), ALICE).takeOver, stage).toEqual({ no: "terminal" });
    expect(jobActions(state({ stopRequested: true }), ALICE).takeOver).toEqual({ no: "stopping" });
    expect(jobActions(state({ merging: "merge:x" }), ALICE).takeOver).toEqual({ no: "merging" });
    expect(jobActions(state({ stage: "queued", turns: 0 }), ALICE).takeOver).toEqual({ no: "not_started" });
    expect(jobActions(heldBy({ stopRequested: true }), ALICE).takeOver, "the driver's own standing hold").toBe(true);
  });

  test("a hand back is refused while a command is open, and stop, interrupt and steer keep their Phase 2 answers", () => {
    expect(jobActions(heldBy({ commandOpen: true }), ALICE).handBack).toEqual({ no: "command_open" });
    expect(jobActions(heldBy({ commandOpen: true }), BOSS).handBack).toEqual({ no: "command_open" });
    expect(jobActions(state({ stopRequested: true }), BOB).stop).toEqual({ no: "stopping" });
    expect(jobActions(state({ stopRequested: true }), BOB).interrupt).toEqual({ no: "stopping" });
    for (const stage of ["failed", "merged"] as const) {
      expect(jobActions(state({ stage }), BOB).stop, stage).toEqual({ no: "no_control" });
      expect(jobActions(state({ stage }), BOB).interrupt, stage).toEqual({ no: "no_control" });
    }
  });

  test("a held card says who holds it, after stopping, closed and failed and before a question", () => {
    const driver = { by: ActorId.parse("user:alice"), since, activeAt: since };
    expect(boardCard(row({ driver })).attention).toEqual({ kind: "taken_over", ...driver });
    expect(boardCard(row({ driver, stage: "waiting", question: { id: agentQuestionId(TURN, 2), text: "Which?", options: ["a", "b"] } })).attention).toMatchObject({ kind: "taken_over" });
    expect(boardCard(row({ driver, stopRequested: true })).attention).toEqual({ kind: "stopping" });
    expect(boardCard(row({ driver, stage: "pr", observed: { state: "open", checks: { kind: "read", value: { kind: "success", names: [] } }, headOwned: true, mergeable: "mergeable" }, decision: { headSha: "a".repeat(40), outcome: "would_merge", blockers: [], reasons: [] } })).attention).toMatchObject({ kind: "taken_over" });
    const ran = { id: CommandId.parse(`cmd_${"a".repeat(24)}`), text: "npm test", by: "user:alice", outcome: "ok", exitCode: 0 } as const;
    const card = boardCard(row({ driver, turns: 2, commands: { open: { id: ran.id, text: "ls", by: "user:alice", runId: null }, unpushed: [ran, ran, ran] } }));
    expect(card.driver).toEqual(driver);
    expect(card.acts).toMatchObject({ driver: driver.by, turns: 2, commandOpen: true, commandsUnpushed: 3 });
  });
});

describe("runCommand in jobActions", () => {
  const ALICE = { actor: ActorId.parse("user:alice"), role: "member" } as const;
  const BOB = { actor: ActorId.parse("user:bob"), role: "member" } as const;
  const held = (over: Partial<ActionState> = {}) => state({ stage: "implementing", prState: null, driver: ALICE.actor, ...over });

  test("the driver of a held job with no live turn may run one command, and nobody else may", () => {
    expect(jobActions(held(), ALICE).runCommand).toBe(true);
    expect(jobActions(held(), BOB).runCommand, "another member").toEqual({ no: "held_by", by: ALICE.actor });
    expect(jobActions(held(), OWNER).runCommand, "an owner does not run commands in someone else's hold").toEqual({ no: "held_by", by: ALICE.actor });
    expect(jobActions(state({ stage: "implementing" }), ALICE).runCommand, "no hold").toEqual({ no: "not_held" });
    expect(jobActions(held({ live: true }), ALICE).runCommand).toEqual({ no: "turn_live" });
    expect(jobActions(held({ pushing: true }), ALICE).runCommand, "openPr is pushing the checkout").toEqual({ no: "turn_live" });
    expect(jobActions(held({ commandOpen: true }), ALICE).runCommand).toEqual({ no: "command_open" });
    expect(jobActions(held({ stopRequested: true }), ALICE).runCommand).toEqual({ no: "stopping" });
    expect(jobActions(held({ sandbox: "none" }), ALICE).runCommand).toEqual({ no: "no_sandbox" });
    expect(jobActions(state({ stage: "merged" }), ALICE).runCommand).toEqual({ no: "terminal" });
  });

  test("a failed job's kept sandbox takes a command from anyone with the role, without a hold, one at a time", () => {
    const failed = (over: Partial<ActionState> = {}) => state({ stage: "failed", prState: null, sandbox: "kept", ...over });
    expect(jobActions(failed(), BOB).runCommand).toBe(true);
    expect(jobActions(failed(), OWNER).runCommand).toBe(true);
    expect(jobActions(failed({ commandOpen: true }), BOB).runCommand).toEqual({ no: "command_open" });
    expect(jobActions(failed({ sandbox: "none" }), BOB).runCommand, "released after the kept window").toEqual({ no: "no_sandbox" });
  });

  test("the card names a failed attempt's live sandbox kept, and a released one none", () => {
    expect(boardCard(row({ stage: "failed" })).acts.sandbox).toBe("kept");
    expect(boardCard(row({ stage: "implementing" })).acts.sandbox).toBe("attached");
    expect(boardCard(row({ stage: "failed", sandboxLive: false })).acts.sandbox).toBe("none");
  });
});
