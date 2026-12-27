import { type Attention, type BoardCard, FAILURE_CAUSES, type FailureCause } from "@factory/core";

export type StatusTone = "primary" | "warning" | "info" | "error" | "success" | "secondary";

/** One terse status per job: `label` for a list chip, `line` for the board card's one status line. `busy` marks work in flight. The long sentences stay in the job panel. */
export interface JobStatus {
  label: string;
  line: string;
  tone: StatusTone;
  busy: boolean;
}

type Entry = Pick<JobStatus, "label" | "tone"> & { busy?: true };

/** One short label per attention kind. The full sentence lives in the job panel. */
const ATTENTION_STATUS: Readonly<Record<Attention["kind"], Entry>> = {
  stuck: { label: "Factory failing", tone: "error" },
  question: { label: "Question", tone: "primary" },
  handover: { label: "Review", tone: "info" },
  failed: { label: "Failed", tone: "error" },
  revert_failed: { label: "Revert failed", tone: "error" },
  pr_failed: { label: "PR not opened", tone: "warning" },
  interrupted: { label: "Interrupted", tone: "primary" },
  taken_over: { label: "Taken over", tone: "info" },
  would_merge: { label: "Ready to merge", tone: "success" },
  reverted: { label: "Reverted", tone: "warning" },
  closed: { label: "PR closed", tone: "secondary" },
  slot: { label: "Waiting for a slot", tone: "secondary" },
  stopping: { label: "Stopping", tone: "secondary", busy: true },
  merging: { label: "Merging", tone: "secondary", busy: true },
  reverting: { label: "Reverting", tone: "secondary", busy: true },
  watching: { label: "Watching merge", tone: "secondary" },
  red_preexisting: { label: "Main was red", tone: "secondary" },
};

const EVIDENCE_TONE: Readonly<Record<NonNullable<BoardCard["evidence"]>["tone"], StatusTone>> = { success: "success", destructive: "error", warning: "warning", muted: "secondary" };

function attentionDetail(attention: Attention): string | null {
  if (attention.kind === "reverted") return `#${attention.number}`;
  return null;
}

const status = (entry: Entry, line: string = entry.label): JobStatus => ({ label: entry.label, line, tone: entry.tone, busy: entry.busy ?? false });

const withDetail = (entry: Entry, detail: string | null) => status(entry, detail ? `${entry.label} · ${detail}` : entry.label);

const evidenceStatus = (evidence: NonNullable<BoardCard["evidence"]>) => status({ label: evidence.text.split(" at ")[0] ?? evidence.text, tone: EVIDENCE_TONE[evidence.tone] }, evidence.text);

const FAILED_REASON: Readonly<Record<FailureCause, string>> = {
  stop: "Stopped",
  closed: "PR closed",
  turn_failed: "Turn failed",
  report: "Agent gave up",
  watchdog: "Given up",
  reclaim: "Given up",
};

const isFailureCause = (cause: string | null): cause is FailureCause => (FAILURE_CAUSES as readonly string[]).includes(cause ?? "");

/** A failed job's reason in a few words, such as `Stopped`. The Inbox chip, the list pill and the board card all say this. */
export function failedReasonOf(card: Pick<BoardCard, "attention" | "stageCause">): string {
  const { attention } = card;
  if (attention?.kind === "failed" && attention.setup) return "Setup failed";
  if (isFailureCause(card.stageCause)) return FAILED_REASON[card.stageCause];
  if (attention?.kind === "closed") return "PR closed";
  return attention?.kind === "failed" ? "Turn failed" : "Failed";
}

/**
 * What needs the owner wins, then a failure: CI's first, then the recipe's checks failing or not covering the head. A
 * passing or running CI never hides a recipe problem, since the chip is the list's only status. A turn at work comes last.
 * Null when nothing is worth a chip.
 */
export function statusOf(card: Pick<BoardCard, "attention" | "ci" | "evidence" | "live"> & Partial<Pick<BoardCard, "stage" | "stageCause">>): JobStatus | null {
  // A failed job's group or column already says Failed, so its chip gives the reason instead. A person's stop is neutral.
  if (card.stage === "failed") return status({ label: failedReasonOf({ attention: card.attention, stageCause: card.stageCause ?? null }), tone: card.stageCause === "stop" ? "secondary" : "error" });
  if (card.attention) return withDetail(ATTENTION_STATUS[card.attention.kind], attentionDetail(card.attention));
  if (card.ci?.state === "failed") return withDetail({ label: "CI failed", tone: "error" }, card.ci.names.join(", ") || null);
  if (card.evidence && (card.evidence.tone === "destructive" || card.evidence.tone === "warning")) return evidenceStatus(card.evidence);
  if (card.ci?.state === "running") return status({ label: "CI running", tone: "secondary", busy: true });
  if (card.ci?.state === "passed") return status({ label: "CI passed", tone: "success" });
  if (card.evidence) return evidenceStatus(card.evidence);
  // A turn runs before the agent's first report moves the job out of Queued, so the Queued column says it is starting.
  if (card.live?.state === "running") return status({ label: card.stage === "queued" ? "Starting" : "Working", tone: "secondary", busy: true });
  return null;
}
