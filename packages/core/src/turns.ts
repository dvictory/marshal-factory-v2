import { z } from "zod";
import { ControlId, controlKindOf } from "./controls";
import { type AttemptNumber, type JobId, type RepoFullName, type SandboxId, TurnId } from "./ids";
import { QuestionId } from "./questions";
import type { RecipeHash } from "./recipe";
import type { FactoryCause, Stage } from "./stages";
import type { CredentialSource, JobHarness } from "./harness";

export const TURN_KINDS = ["start", "answer", "steer", "ci_fix", "conflict", "changes"] as const;
export const TurnKind = z.enum(TURN_KINDS);
export type TurnKind = z.infer<typeof TurnKind>;

export const TurnCause = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("start") }),
  z.strictObject({ kind: z.literal("follow_up"), after: TurnId }),
  z.strictObject({ kind: z.literal("answer"), question: QuestionId }),
  z.strictObject({ kind: z.literal("steer"), control: ControlId }),
  z.strictObject({ kind: z.literal("ci_fix"), head: z.string().regex(/^[0-9a-f]{40}$/), round: z.number().int().positive() }),
  z.strictObject({ kind: z.literal("conflict"), head: z.string().regex(/^[0-9a-f]{40}$/), round: z.number().int().positive() }),
  z.discriminatedUnion("from", [
    z.strictObject({ kind: z.literal("changes"), from: z.literal("owner"), control: ControlId }),
    z.strictObject({ kind: z.literal("changes"), from: z.literal("review"), review: z.number().int().positive() }),
  ]),
]);
export type TurnCause = z.infer<typeof TurnCause>;

export function causeKey(cause: TurnCause): string {
  switch (cause.kind) {
    case "start":
      return "start";
    case "follow_up":
      return `follow_up:${cause.after}`;
    case "answer":
      return `answer:${cause.question}`;
    case "steer":
      return `steer:${cause.control}`;
    case "ci_fix":
      return `ci_fix:${cause.head}`;
    case "conflict":
      return `conflict:${cause.head}`;
    case "changes":
      return cause.from === "owner" ? `changes:owner:${cause.control}` : `changes:review:${cause.review}`;
  }
}

export const controlOf = (cause: TurnCause): ControlId | null => (cause.kind === "steer" || (cause.kind === "changes" && cause.from === "owner") ? cause.control : null);

export const TURN_STATES = ["pending", "running", "done", "cancelled", "failed"] as const;
export const TurnState = z.enum(TURN_STATES);
export type TurnState = z.infer<typeof TurnState>;

export const TURN_TRANSITIONS: { readonly [From in TurnState]: readonly TurnState[] } = {
  pending: ["running", "cancelled", "failed"],
  running: ["done", "cancelled", "failed"],
  done: [],
  cancelled: [],
  failed: [],
};

export const canTurnTransition = (from: TurnState, to: TurnState) => TURN_TRANSITIONS[from].includes(to);

export const isTerminalTurn = (state: TurnState) => TURN_TRANSITIONS[state].length === 0;

export const StopReason = z.enum(["end_turn", "cancelled", "max_tokens", "max_turn_requests", "refusal", "stopped", "agent_exited", "error", "credential_rejected"]);
export type StopReason = z.infer<typeof StopReason>;

export const TurnOutcome = z.enum([
  "done",
  "cancelled",
  "failed_agent",
  "failed_lost",
  "failed_start",
  "failed_protocol",
  "failed_sandbox",
  "stopped_deadline",
  "failed_no_github_app",
  "failed_github_not_installed",
  "failed_not_connected",
  "failed_setup",
  "interrupted",
]);
export type TurnOutcome = z.infer<typeof TurnOutcome>;

export const OUTCOMES = {
  done: { state: "done", failsJobWith: null },
  cancelled: { state: "cancelled", failsJobWith: "stop" },
  failed_agent: { state: "failed", failsJobWith: "turn_failed" },
  failed_lost: { state: "failed", failsJobWith: "turn_failed" },
  failed_start: { state: "failed", failsJobWith: "turn_failed" },
  failed_protocol: { state: "failed", failsJobWith: "turn_failed" },
  failed_sandbox: { state: "failed", failsJobWith: "turn_failed" },
  stopped_deadline: { state: "failed", failsJobWith: "turn_failed" },
  failed_no_github_app: { state: "failed", failsJobWith: "turn_failed" },
  failed_github_not_installed: { state: "failed", failsJobWith: "turn_failed" },
  failed_not_connected: { state: "failed", failsJobWith: "turn_failed" },
  failed_setup: { state: "failed", failsJobWith: "turn_failed" },
  interrupted: { state: "cancelled", failsJobWith: null },
} as const satisfies { [O in TurnOutcome]: { state: "done" | "cancelled" | "failed"; failsJobWith: Extract<FactoryCause, "turn_failed" | "stop"> | null } };

export function outcomeOf(finished: { stop: StopReason; stoppedBy: string | null }): TurnOutcome {
  switch (finished.stop) {
    case "end_turn":
      return "done";
    case "cancelled":
      return "cancelled";
    case "stopped": {
      const kind = finished.stoppedBy === null ? "stop" : controlKindOf(finished.stoppedBy);
      return kind === "deadline" ? "stopped_deadline" : kind === "stop" ? "cancelled" : "interrupted";
    }
    case "max_tokens":
    case "max_turn_requests":
    case "refusal":
    case "agent_exited":
    case "error":
      return "failed_agent";
    case "credential_rejected":
      return "failed_start";
  }
}

export const TURN_DEADLINE_MS = 3 * 3_600_000;
export const HARD_DEADLINE_GRACE_MS = 2 * 60_000;

export type SandboxSlot = { state: "none"; name: string } | { state: "reserved"; name: string } | { state: "attached"; name: string; sandboxId: SandboxId; credential: CredentialSource | null };

/**
 * The recipe an attempt pinned when it reserved its sandbox, and its setup in that sandbox. `none`: no recipe was pinned
 * (or the sandbox is not reserved yet), so the attempt runs without a setup step.
 */
export type WorkspaceSetup = { state: "none" } | { state: "pending" | "ok" | "failed"; recipe: RecipeHash };

export type TurnLife = { phase: "pending" } | { phase: "running"; deadline: Date } | { phase: "ended"; outcome: TurnOutcome };

export const turnStateOf = (life: TurnLife): TurnState => (life.phase === "ended" ? OUTCOMES[life.outcome].state : life.phase);

export interface TurnProgress {
  job: { id: JobId; key: string; repo: RepoFullName } & JobHarness;
  attempt: AttemptNumber;
  attemptVersion: number;
  sandbox: SandboxSlot;
  /** The branch the attempt works from, pinned when it reserves its sandbox. */
  baseBranch: string;
  workspace: { path: string; baseSha: string } | null;
  setup: WorkspaceSetup;
  turn: {
    id: TurnId;
    n: number;
    kind: TurnKind;
    prompt: string;
    model: string | null;
    resume: { sessionId: string } | null;
    life: TurnLife;
    credential: CredentialSource | null;
    ingestedSeq: number;
    finished: { stop: StopReason; stoppedBy: string | null } | null;
    prRequestSeq: number | null;
    prSettled: boolean;
    lastReport: Stage | null;
    baseRefresh: { sha: string } | null;
  };
}

export type TurnStep =
  | { kind: "reserve_sandbox"; name: string }
  | { kind: "attach_sandbox"; name: string }
  | { kind: "prepare_workspace"; sandboxId: SandboxId }
  | { kind: "setup_workspace"; sandboxId: SandboxId; recipe: RecipeHash }
  | { kind: "refresh_base"; sandboxId: SandboxId }
  | { kind: "start_turn"; sandboxId: SandboxId }
  | { kind: "follow"; sandboxId: SandboxId; after: number; deadline: Date }
  | { kind: "end_turn"; outcome: TurnOutcome }
  | { kind: "dispatch_pr"; requestSeq: number | null }
  | { kind: "finished"; outcome: TurnOutcome };

export const turnOpensPr = (turn: Pick<TurnProgress["turn"], "lastReport">) => turn.lastReport !== "waiting";

export function nextTurnStep(p: TurnProgress): TurnStep {
  const { turn, sandbox } = p;
  if (turn.life.phase === "ended") {
    const { outcome } = turn.life;
    const wantsPr = outcome === "done" && !turn.prSettled && turnOpensPr(turn);
    return wantsPr ? { kind: "dispatch_pr", requestSeq: turn.prRequestSeq } : { kind: "finished", outcome };
  }
  if (turn.finished) return { kind: "end_turn", outcome: outcomeOf(turn.finished) };
  if (sandbox.state === "none") return { kind: "reserve_sandbox", name: sandbox.name };
  if (sandbox.state === "reserved") return { kind: "attach_sandbox", name: sandbox.name };
  if (!p.workspace) return { kind: "prepare_workspace", sandboxId: sandbox.sandboxId };
  if (p.setup.state === "pending") return { kind: "setup_workspace", sandboxId: sandbox.sandboxId, recipe: p.setup.recipe };
  if (p.setup.state === "failed") return { kind: "end_turn", outcome: "failed_setup" };
  if (turn.life.phase === "pending") {
    if (turn.kind === "conflict" && !turn.baseRefresh) return { kind: "refresh_base", sandboxId: sandbox.sandboxId };
    return { kind: "start_turn", sandboxId: sandbox.sandboxId };
  }
  return { kind: "follow", sandboxId: sandbox.sandboxId, after: turn.ingestedSeq, deadline: turn.life.deadline };
}
