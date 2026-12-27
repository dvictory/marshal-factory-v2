// Adapted from render-examples/software-factory (MIT, © 2026 Render Services, Inc.), app/events/catalog.ts@21ce196
import { ActorId, BranchName, ComputeRate, CONNECTED_SOURCES, CREDENTIAL_SOURCES, GITHUB_LOGIN, HARNESS_FROM, HARNESS_IDS, MaxRunning, WATCH_DETAIL_MAX, WATCH_ENDS, ANSWER_TEXT_MAX, AttemptNumber, COMMAND_LIMITS, CommandId, ItemKey, NOTE_MAX, RetryRecord, REACTOR_LIMITS, AUTONOMY_LEVELS, DECISION_OUTCOMES, Effect, EffectId, EffectResult, MERGE_METHODS, MERGE_TRIGGERS, CONTROL_KINDS, PrSnapshot, ControlId, JobId, MESSAGE_TEXT_MAX, QuestionId, RepoFullName, SandboxId, SnapshotId, Stage, StoredCause, TURN_KINDS, TurnCause, TurnId, TurnKind, TurnOutcome, turnPrompt, RecipeHash, SecretName, SETUP_EXCERPT_MAX, evidenceShape, checksError, SCREENSHOT_CAPTION_MAX, SCREENSHOT_LIMITS, SCREENSHOT_REF_PREFIX, SCREENSHOT_REJECTIONS, ScreenshotName } from "@factory/core";
import { z } from "zod";
import { defineEvent } from "./define";
import { ID_MAX, MODEL_MAX, TEXT_MAX, TITLE_MAX } from "./limits";

const name = z.string().min(1).max(100);
const id = z.string().min(1).max(ID_MAX);

export const HttpsUrl = z.url({ protocol: /^https$/ }).max(500);

/** A job enters the factory, at queued. Its stream is `job:<id>`. Claims stored before P2-1 carry no task, and claims stored before harness provenance no `harness_from`. */
export const jobClaimed = defineEvent(
  "job",
  "job.claimed",
  1,
  z.strictObject({
    key: z.string().min(1).max(64),
    title: z.string().min(1).max(500),
    repo: RepoFullName,
    task: z.string().min(1).max(TEXT_MAX).optional(),
    harness: z.enum(HARNESS_IDS).default("claude"),
    model: z.string().min(1).max(MODEL_MAX).nullable().default(null),
    harness_from: z.enum(HARNESS_FROM).nullable().default(null),
  }),
);

export const jobArchived = defineEvent("job", "job.archived", 1, z.strictObject({ move_id: id }));

/** A stage move decideStage applied. `move_id` is the move's own id, which decideStage dedupes on. */
export const jobStageChanged = defineEvent(
  "job",
  "job.stage_changed",
  1,
  z.strictObject({ from: Stage, to: Stage, cause: StoredCause, move_id: id, at: z.iso.datetime({ offset: true }) }),
);

export const jobStageRefused = defineEvent(
  "job",
  "job.stage_refused",
  1,
  z.strictObject({ from: Stage, to: Stage, cause: StoredCause, move_id: id, reason: z.string().max(TITLE_MAX) }),
);

/**
 * An attempt at a job starts. Its stream, `attempt:<job>#<n>`, names the attempt. `retry` is what attempt n + 1 knows about
 * attempt n. Written only by openAttempt, so a stored {} is attempt 1.
 */
export const attemptStarted = defineEvent("attempt", "attempt.started", 1, z.strictObject({ retry: RetryRecord.optional() }));

export const attemptOf = (stamped: AttemptNumber | undefined): AttemptNumber => stamped ?? (1 as AttemptNumber);

export const attemptIfLater = (attempt: AttemptNumber): AttemptNumber | undefined => (attempt === 1 ? undefined : attempt);

export const DELIVERY_JOBS_MAX = 500;

/** A webhook delivery or source event the factory received, and what it decided. */
export const deliveryRecorded = defineEvent(
  "delivery",
  "delivery.recorded",
  1,
  z.strictObject({
    event: name,
    verdict: z.string().min(1).max(200),
    job: JobId.optional(),
    jobs: z.array(JobId).max(DELIVERY_JOBS_MAX).optional(),
    ms: z.number().int().nonnegative().optional(),
    review_state: name.optional(),
  }),
);

const sha = z.string().regex(/^[0-9a-f]{40}$/, "expected a 40-character commit sha");
const sandboxName = z.string().min(1).max(64);
const runId = id;
const count = z.number().int().nonnegative();

export const TASK_MAX = TEXT_MAX - Math.max(...TURN_KINDS.map((kind) => turnPrompt(kind, "").length));

export const turnRequested = defineEvent(
  "attempt",
  "turn.requested",
  1,
  z.strictObject({
    turn_id: TurnId,
    n: z.number().int().positive(),
    kind: TurnKind,
    prompt: z.string().min(1).max(TEXT_MAX),
    model: id.nullable(),
    cause: TurnCause.optional(),
    resume: z.strictObject({ session_id: id }).nullable().optional(),
  }),
);

export const turnDispatched = defineEvent("attempt", "turn.dispatched", 1, z.strictObject({ turn_id: TurnId, generation: z.number().int().positive(), run_id: runId }));

/**
 * `recipe_hash` pins the repo's recipe for the attempt. A repo with none writes no key, so a reader older than recipes still
 * parses it. `base_branch` pins the branch the attempt works from the same way: no key means DEFAULT_BRANCH.
 */
export const sandboxReserved = defineEvent("attempt", "sandbox.reserved", 1, z.strictObject({ name: sandboxName, recipe_hash: RecipeHash.nullable().optional(), base_branch: BranchName.optional() }));

const credential = z.enum(CREDENTIAL_SOURCES);

export const sandboxAttached = defineEvent("attempt", "sandbox.attached", 1, z.strictObject({ name: sandboxName, sandbox_id: SandboxId, snapshot_id: SnapshotId, credential: credential.optional() }));

export const workspacePrepared = defineEvent(
  "attempt",
  "workspace.prepared",
  1,
  z.strictObject({ path: z.string().min(1).max(300), base_sha: sha, mode: z.enum(["scratch", "clone"]) }),
);

/** The pinned recipe's setup ran in the attempt's sandbox. A failure names its step and keeps the scrubbed end of the log. */
export const workspaceSetUp = defineEvent(
  "attempt",
  "workspace.set_up",
  1,
  z.discriminatedUnion("ok", [
    z.strictObject({ ok: z.literal(true) }),
    z.strictObject({ ok: z.literal(false), exit_code: z.number().int().nullable(), step: z.string().min(1).max(200), excerpt: z.string().max(SETUP_EXCERPT_MAX) }),
  ]),
);

export const baseRefreshed = defineEvent("attempt", "base.refreshed", 1, z.strictObject({ turn_id: TurnId, base_sha: sha }));

/** `credential`: the source the turn ran on. Rows written before it existed have none: read as null. */
export const turnStarted = defineEvent(
  "attempt",
  "turn.started",
  1,
  z.strictObject({ turn_id: TurnId, run_id: runId, sandbox_id: SandboxId, deadline: z.iso.datetime({ offset: true }), credential: credential.optional() }),
);

export const turnEnded = defineEvent(
  "attempt",
  "turn.ended",
  1,
  z.strictObject({ turn_id: TurnId, outcome: TurnOutcome, last_seq: count, cost_usd: z.number().nonnegative().nullable() }),
);

export const prDispatched = defineEvent(
  "attempt",
  "pr.dispatched",
  1,
  z.strictObject({ turn_id: TurnId, request_seq: z.number().int().positive().nullable(), run_id: runId, generation: z.number().int().min(2).optional() }),
);

export const PR_FAILURES = ["no_github_app", "not_installed", "scratch_workspace", "truncated", "github_files", "secret_in_changes", "head_unknown", "open_failed", "no_changes", "pr_gone", "base_not_merged", "unresolved_markers", "base_changes_workflows", "invalid_recipe"] as const;
export type PrFailure = (typeof PR_FAILURES)[number];
export const PR_FAILURE_RETRIABLE = {
  no_github_app: true,
  not_installed: true,
  head_unknown: true,
  open_failed: true,
  scratch_workspace: false,
  truncated: false,
  github_files: false,
  secret_in_changes: false,
  no_changes: false,
  pr_gone: false,
  base_not_merged: false,
  unresolved_markers: false,
  base_changes_workflows: false,
  invalid_recipe: false,
} as const satisfies Record<PrFailure, boolean>;
/** Reasons no build writes any more, which stored rows still carry. */
export const RETIRED_PR_FAILURES = ["workflow_files"] as const;
export const StoredPrFailure = z.enum([...PR_FAILURES, ...RETIRED_PR_FAILURES]);
export type StoredPrFailure = z.infer<typeof StoredPrFailure>;
export const isRetriablePrFailure = (reason: StoredPrFailure) => reason !== "workflow_files" && PR_FAILURE_RETRIABLE[reason];

export const PR_FAILURE_TEXT: Record<StoredPrFailure, string> = {
  no_github_app: "No PR: no GitHub App is set up",
  not_installed: "No PR: the GitHub App is not installed on this repo",
  scratch_workspace: "No PR: the workspace has no GitHub remote",
  truncated: "No PR: the change set passed its size limits",
  workflow_files: "No PR: the change edits GitHub Actions workflows, which the factory's GitHub App may not push",
  github_files: "No PR: the change edits files under .github (workflows and the repo's GitHub config), which the factory never pushes",
  secret_in_changes: "No PR: the change or its PR text contains a secret the factory holds",
  head_unknown: "No PR: the branch has commits the factory did not make",
  open_failed: "No PR: opening it failed on every try",
  no_changes: "No PR: the turn changed no files",
  pr_gone: "No push: the job's PR was merged or closed on GitHub",
  base_not_merged: "No push: the branch does not contain the base branch the factory fetched, so the push would undo its new commits",
  unresolved_markers: "No push: the change still holds conflict markers",
  base_changes_workflows: "No push: the base branch changed .github/workflows since this PR's base, and the App cannot push a merge of it",
  invalid_recipe: "No push: the change's .factory/setup.json is not a valid recipe, or an onboarding change holds more than the recipe",
};

export const PR_FAILURE_HINTS: Record<StoredPrFailure, string> = {
  no_github_app: "Create the GitHub App on the setup page, then retry the PR.",
  not_installed: "Install the GitHub App on this repo, then retry the PR.",
  head_unknown: "Someone else pushed to the factory branch. Remove their commits, then retry the PR.",
  open_failed: "GitHub or the sandbox failed on every try. Retry the PR.",
  scratch_workspace: "There is no branch to open a PR from.",
  truncated: "The change set is too large to push. Ask the agent for a smaller change.",
  workflow_files: "The factory never pushes GitHub Actions workflows. Ask the agent to leave them out.",
  github_files: "The factory never pushes files under .github. Ask the agent to leave them out.",
  secret_in_changes: "Remove the secret from the change and the PR text before anything is pushed.",
  no_changes: "The agent finished without editing any file. Tell it what to change.",
  pr_gone: "The factory settles the job from the PR's state on GitHub: Merged, or Closed on GitHub.",
  base_not_merged: "Ask the agent to merge the base branch the factory fetched, resolve the conflicts and commit the merge.",
  unresolved_markers: "Ask the agent to resolve every conflict and remove the <<<<<<< and >>>>>>> lines.",
  base_changes_workflows: "Merge the base branch into the PR's branch yourself, or grant the App Workflows write.",
  invalid_recipe: "Answer to send the problem back to the agent, which fixes the change set and asks for the PR again.",
};

/** Stored details from older builds carry full 40-character shas, which no reader needs. */
export const shortShas = (text: string) => text.replace(/\b([0-9a-f]{7})[0-9a-f]{33}\b/g, "$1");

export const prFailureQuestion = (reason: StoredPrFailure, detail: string): string | null =>
  isRetriablePrFailure(reason) || reason === "pr_gone" ? null : `${PR_FAILURE_TEXT[reason]} (${shortShas(detail)}). ${PR_FAILURE_HINTS[reason]}`;

const StoredScreenshot = z.strictObject({
  file: ScreenshotName,
  caption: z.string().min(1).max(SCREENSHOT_CAPTION_MAX),
  blob_sha: sha,
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  bytes: z.number().int().positive().max(SCREENSHOT_LIMITS.fileBytes),
  width: z.number().int().positive().max(SCREENSHOT_LIMITS.maxEdge),
  height: z.number().int().positive().max(SCREENSHOT_LIMITS.maxEdge),
});

export const PrEvidence = z
  .strictObject({
    ref: z
      .string()
      .refine((ref) => {
        const name = ref.slice(SCREENSHOT_REF_PREFIX.length);
        const slash = name.lastIndexOf("/");
        return ref.startsWith(SCREENSHOT_REF_PREFIX) && TurnId.safeParse(name.slice(0, slash)).success && /^[0-9a-f]{40}$/.test(name.slice(slash + 1));
      }, "expected refs/factory/evidence/<turn>/<commit>")
      .nullable(),
    commit_sha: sha.nullable(),
    shots: z.array(StoredScreenshot).max(SCREENSHOT_LIMITS.count),
    rejected: z.array(z.strictObject({ file: ScreenshotName, reason: z.enum(SCREENSHOT_REJECTIONS) })).max(SCREENSHOT_LIMITS.count),
  })
  .refine(({ ref, commit_sha, shots }) => (ref === null) === (commit_sha === null) && (commit_sha !== null || shots.length === 0), "stored shots need the ref and commit that hold them")
  .refine(({ ref, commit_sha }) => ref === null || ref.endsWith(`/${commit_sha}`), "the ref is named for the commit it holds")
  .refine(({ shots, rejected }) => {
    const files = [...shots, ...rejected].map((s) => s.file);
    return files.length <= SCREENSHOT_LIMITS.count && new Set(files).size === files.length;
  }, "each claimed screenshot appears once");
export type PrEvidence = z.infer<typeof PrEvidence>;

export const prOpened = defineEvent(
  "attempt",
  "pr.opened",
  1,
  z.strictObject({ turn_id: TurnId, number: z.number().int().positive(), url: HttpsUrl, head_sha: sha, evidence: PrEvidence.optional() }),
);

export const prPushing = defineEvent("attempt", "pr.pushing", 1, z.strictObject({ turn_id: TurnId, head_sha: sha, base_sha: sha.optional() }));

export const prFailed = defineEvent("attempt", "pr.failed", 1, z.strictObject({ turn_id: TurnId, reason: StoredPrFailure, detail: z.string().max(TITLE_MAX) }));

export const answerRecorded = defineEvent(
  "job",
  "answer.recorded",
  1,
  z
    .strictObject({ question_id: QuestionId, option: z.number().int().min(0).max(2).nullable(), text: z.string().max(ANSWER_TEXT_MAX), by: name, request_id: z.uuid() })
    .refine((a) => a.option !== null || a.text.trim() !== "", "an answer needs an option or text"),
);

export const prRetryRequested = defineEvent("job", "pr_retry.requested", 1, z.strictObject({ turn_id: TurnId, by: name, request_id: id }));

export const sandboxReleased = defineEvent("job", "sandbox.released", 1, z.strictObject({ attempt: AttemptNumber, sandbox_id: SandboxId }));

/**
 * The reactor decided the attempt's sandbox must go now, before its kept window: a stop the driver never got, or a lost
 * command it could not stop. decideRelease terminates it on every run, with the reactor's backoff, until sandbox.released
 * lands. Key `sandbox-release-requested:<job>#<attempt>`. Written only by recordJobFact.
 */
export const sandboxReleaseRequested = defineEvent("job", "sandbox.release_requested", 1, z.strictObject({ attempt: AttemptNumber, sandbox_id: SandboxId, reason: z.enum(["stop_undelivered", "command_unstopped"]) }));

export const CONTROL_REASONS = ["owner", "pr_closed", "source", "recipe_landed"] as const;
/** Stops the factory makes on its own, which no person caused, so they are not activity. */
export const FACTORY_CONTROL_REASONS: readonly (typeof CONTROL_REASONS)[number][] = ["pr_closed", "recipe_landed"];

/**
 * An owner's steer, interrupt or stop, the reactor's own stop for a PR closed on GitHub, or syncRepo's stop of an onboarding
 * job once main has a recipe (`recipe_landed`). Keys: steer and interrupt `control:<job>:<request_id>`, stop
 * `stopKey(job, attempt)` (one stop per attempt). A PR-closed stop carries an interrupt id, because the driver takes a cancel only from an interrupt id and that turn must end interrupted, not cancelled.
 */
export const controlRequested = defineEvent(
  "job",
  "control.requested",
  1,
  z.strictObject({
    control_id: ControlId,
    kind: z.enum(CONTROL_KINDS),
    text: z.string().min(1).max(MESSAGE_TEXT_MAX).nullable(),
    reason: z.enum(CONTROL_REASONS),
    by: name,
    request_id: z.uuid().nullable(),
    attempt: AttemptNumber.optional(),
  }),
);

/** The control file is in the turn's control directory. Key `control-delivered:<job>:<control_id>:<turn>`. */
export const controlDelivered = defineEvent("job", "control.delivered", 1, z.strictObject({ control_id: ControlId, turn_id: TurnId }));

/** A control that has nothing left to act on. Key `control-settled:<job>:<control_id>`. */
export const controlSettled = defineEvent("job", "control.settled", 1, z.strictObject({ control_id: ControlId, result: z.enum(["no_turn", "superseded_by_stop", "superseded_by_interrupt"]) }));

/**
 * A read of the attempt's PR whose fingerprint differs from the last one recorded (contract §5.1). `head_owned`: the head is one
 * the attempt pushed, so the board can name a foreign push without the attempt stream. Key
 * `pr-observed:<job>#<attempt>:<job stream version>:<fingerprint>`, fenced on the job stream head the reactor read.
 */
export const prObserved = defineEvent(
  "job",
  "pr.observed",
  1,
  z.strictObject({ attempt: AttemptNumber, fingerprint: z.string().regex(/^[0-9a-f]{16}$/), head_owned: z.boolean(), observation: PrSnapshot }),
);

/**
 * The attempt's PR was merged. `via: "human"` is a merge on GitHub the reactor observed (§5.6); `via: "factory"` is the merge_pr
 * effect's, with the head it pinned, its method and its trigger. Key `merge-recorded:<job>#<attempt>`, so an attempt records one
 * merge whoever made it. `sha` is the merge commit on main.
 */
export const mergeRecorded = defineEvent(
  "job",
  "merge.recorded",
  1,
  z.strictObject({
    attempt: AttemptNumber,
    number: z.number().int().positive(),
    sha: sha.nullable(),
    via: z.enum(["human", "factory"]),
    by: name.nullable(),
    head_sha: sha.optional(),
    method: z.enum(MERGE_METHODS).optional(),
    trigger: z.enum(MERGE_TRIGGERS).optional(),
    /** main's head just before the PUT, read only for a rebase, whose first parent is not old main (contract §7). */
    main_before: sha.nullable().optional(),
  }),
);

/**
 * The watch on a factory merge ended (contract §7). `compared_sha` names the commit a red main was compared at.
 * Key `watch-ended:<merge_id>`, and `watch-ended:<merge_id>:retry` for the owner's one Retry revert.
 */
export const watchEnded = defineEvent(
  "job",
  "watch.ended",
  1,
  z.strictObject({
    merge_id: id,
    state: z.enum(WATCH_ENDS),
    retry: z.boolean(),
    compared_sha: sha.nullable(),
    detail: z.string().max(WATCH_DETAIL_MAX),
    revert_number: z.number().int().positive().nullable(),
  }),
);

/** The owner's one Retry revert after revert_failed. Key `revert-retry:<merge_id>`. */
export const revertRetryRequested = defineEvent("job", "revert.retry_requested", 1, z.strictObject({ merge_id: id, by: name, request_id: z.uuid() }));

const reasonList = z.array(z.string().max(TITLE_MAX)).max(20);

/**
 * The merge decision at a head (contract §6.5). `blockers` are fact blockers: the owner's Merge is offered only when it is
 * empty. `reasons` are policy reasons the owner overrules. Key `merge-decided:<job>#<attempt>:<job stream version>:<fingerprint>`,
 * recorded only when the fingerprint differs from the attempt's last decision, so A, B, A records A twice.
 */
export const mergeDecided = defineEvent(
  "job",
  "merge.decided",
  1,
  z.strictObject({
    attempt: AttemptNumber,
    head_sha: sha,
    outcome: z.enum(DECISION_OUTCOMES),
    blockers: reasonList,
    reasons: reasonList,
    waiting_on: z.array(name).max(10),
    autonomy: z.enum(AUTONOMY_LEVELS),
    fingerprint: z.string().regex(/^[0-9a-f]{16}$/),
  }),
);

/** The owner's Merge press for a head. Key `approve:<job>:<request_id>`; recordIntent admits it only when jobActions offers Merge. */
export const mergeApproved = defineEvent("job", "merge.approved", 1, z.strictObject({ attempt: AttemptNumber, head_sha: sha, by: name, request_id: z.uuid() }));

/**
 * Written before the outside call, fenced by the job version: one performer per try. Key `effect:<id>#<attempt>`. `attempt`
 * is the effect's try number, so the job attempt the effect belongs to is `job_attempt`.
 */
export const effectStarted = defineEvent(
  "job",
  "effect.started",
  1,
  z.strictObject({ effect_id: EffectId, args: Effect, attempt: z.number().int().positive(), run_id: id, lease_until: z.iso.datetime({ offset: true }), job_attempt: AttemptNumber.optional() }),
);

/** Once per effect, with its domain facts in the same transaction. Key `effect-finished:<id>`. */
export const effectFinished = defineEvent("job", "effect.finished", 1, z.strictObject({ effect_id: EffectId, attempt: z.number().int().positive(), result: EffectResult }));

/** A transient failure; `next_at: null` means the effect gave up. Key `effect-failed:<id>#<attempt>`. */
export const effectFailed = defineEvent(
  "job",
  "effect.failed",
  1,
  z.strictObject({ effect_id: EffectId, attempt: z.number().int().positive(), error: z.string().max(TITLE_MAX), next_at: z.iso.datetime({ offset: true }).nullable() }),
);

/**
 * A reactor run for the job threw, or an effect gave up for good after an error no rule classifies. `n` counts failures in
 * a row; `retry_at` is when the job's wake runs it again, null for an effect that gave up. Key `reactor-failed:<job>@<job
 * stream version>`, or `reactor-gave-up:<effect or command id>`. Written only by recordReactorFailure and recordGaveUp.
 */
export const reactorFailed = defineEvent(
  "job",
  "reactor.failed",
  1,
  z.strictObject({
    attempt: AttemptNumber,
    step: z.string().min(1).max(REACTOR_LIMITS.step),
    error: z.string().max(REACTOR_LIMITS.error),
    n: z.number().int().positive(),
    since: z.iso.datetime({ offset: true }),
    retry_at: z.iso.datetime({ offset: true }).nullable(),
  }),
);

/** A run reached a wait after `n` failures in a row. Key `reactor-recovered:<job>@<job stream version>`. Written only by recordReactorRecovered. */
export const reactorRecovered = defineEvent("job", "reactor.recovered", 1, z.strictObject({ attempt: AttemptNumber, n: z.number().int().positive() }));

/** A person asks for attempt `from` + 1 of a failed job. Key `retry-job:<job>#<from>:<request_id>`. Written only by recordIntent. */
export const attemptRetryRequested = defineEvent(
  "job",
  "attempt.retry_requested",
  1,
  z.strictObject({ from: AttemptNumber, note: z.string().max(NOTE_MAX).nullable(), by: name, request_id: z.uuid() }),
);

/**
 * The reactor could not make room for attempt `from` + 1. The request is spent, and the person may press Retry again.
 * Key `retry-refused:<job>#<from>:<request_id>`. Written only by recordJobFact.
 */
export const attemptRetryRefused = defineEvent(
  "job",
  "attempt.retry_refused",
  1,
  z.strictObject({ from: AttemptNumber, request_id: z.uuid(), reason: z.enum(["pr_not_owned", "close_refused", "close_failed"]), detail: z.string().max(TITLE_MAX) }),
);

export const driverChanged = defineEvent(
  "job",
  "driver.changed",
  1,
  z.strictObject({
    attempt: AttemptNumber,
    how: z.enum(["take_over", "hand_back", "force"]),
    driver: name.nullable(),
    previous: name.nullable(),
    note: z.string().max(MESSAGE_TEXT_MAX).nullable(),
    by: name,
    request_id: z.uuid(),
  }),
);

/** A person dismissed the card's current inbox item. Key `dismiss:<job>:<item_key>`. */
export const attentionDismissed = defineEvent("job", "attention.dismissed", 1, z.strictObject({ attempt: AttemptNumber, item_key: ItemKey, by: name, request_id: z.uuid() }));

/** A person's command for the attempt's sandbox. A text that scrubText would change is refused, so the stored text is the one that runs. */
export const commandRequested = defineEvent(
  "attempt",
  "command.requested",
  1,
  z.strictObject({ id: CommandId, text: z.string().max(COMMAND_LIMITS.textMax), by: name, request_id: z.uuid() }),
);

export const commandStarted = defineEvent("attempt", "command.started", 1, z.strictObject({ id: CommandId, run_id: runId }));

export const commandEnded = defineEvent(
  "attempt",
  "command.ended",
  1,
  z.strictObject({ id: CommandId, outcome: z.enum(["ok", "exit_nonzero", "timeout", "lost", "refused"]), exit_code: z.number().int().nullable(), bytes: count, truncated: z.boolean() }),
);

/** The reactor started runChecks for one head of the attempt. Key `checks-started:<job>#<attempt>:<sha>`. */
export const checksStarted = defineEvent("attempt", "checks.started", 1, z.strictObject({ sha, run_id: runId }));

/**
 * The pinned recipe's checks at one head, run by the factory in a sandbox of its own. Output tails are scrubbed of the
 * repo's secret values. `error` says why there are no results at all. The reactor writes a lost run's under the same key
 * `checks-finished:<job>#<attempt>:<sha>`, so the first of the two to land stands.
 */
export const checksFinished = defineEvent("attempt", "checks.finished", 1, z.strictObject({ ...evidenceShape, error: checksError }));

/** One sanitized, scrubbed chunk of a command's output, on `command:<job>#<attempt>:<id>`. `seq` is the stream version. */
export const commandOutput = defineEvent(
  "command",
  "command.output",
  1,
  z.strictObject({ id: CommandId, seq: count, stream: z.enum(["out", "err"]), text: z.string().max(COMMAND_LIMITS.chunkBytes) }),
);

const seatLogin = z.string().regex(GITHUB_LOGIN, "expected a lowercase GitHub login");
const tokenHash = z.string().regex(/^[0-9a-f]{64}$/, "expected a sha256 hex digest");

/** The owner invites a GitHub login, on `member:<login>`. A re-invite appends another, which replaces the token. Key `member.invited:<login>:<request_id>`. */
export const memberInvited = defineEvent(
  "member",
  "member.invited",
  1,
  z.strictObject({ login: seatLogin, token_hash: tokenHash, expires_at: z.iso.datetime(), by: ActorId, request_id: z.uuid() }),
);

/** The invited login signed in through its link. No user exists yet when it is recorded, so it names the GitHub account instead of a `by`. Key `member.joined:<login>@<version>:<github_id>`. */
export const memberJoined = defineEvent("member", "member.joined", 1, z.strictObject({ login: seatLogin, github_id: id, github_login: name }));

/** The owner revokes an invite (`was: "invited"`) or removes a member (`was: "member"`). Key `member.removed:<login>:<request_id>`. */
export const memberRemoved = defineEvent("member", "member.removed", 1, z.strictObject({ login: seatLogin, by: ActorId, request_id: z.uuid(), was: z.enum(["invited", "member"]) }));

const change = <T extends z.ZodType>(value: T) => z.strictObject({ from: value, to: value }).optional();

/** The owner saves /settings, on the one `settings:workspace` stream. Only the settings that changed appear. Key `settings.changed:<request_id>`. */
export const settingsChanged = defineEvent(
  "settings",
  "settings.changed",
  1,
  z.strictObject({
    by: ActorId,
    request_id: z.uuid(),
    changes: z
      .strictObject({
        default_harness: change(z.enum(HARNESS_IDS)),
        default_model: change(z.string().min(1).max(MODEL_MAX).nullable()),
        max_running: change(MaxRunning),
        compute_usd_per_hour: change(ComputeRate),
      })
      .refine((changes) => Object.keys(changes).length > 0, "a settings change names at least one setting"),
  }),
);

/** The owner saves a repo's policy on /repos, on the repo's `repo:<full name>` stream. Only the fields that changed appear. Key `repo.policy_changed:<request_id>`. */
export const repoPolicyChanged = defineEvent(
  "repo",
  "repo.policy_changed",
  1,
  z.strictObject({
    by: ActorId,
    request_id: z.uuid(),
    changes: z
      .strictObject({
        autonomy: change(z.enum(AUTONOMY_LEVELS)),
        max_running: change(MaxRunning.nullable()),
        default_harness: change(z.enum(HARNESS_IDS).nullable()),
        default_model: change(z.string().min(1).max(MODEL_MAX).nullable()),
        require_bugbot: change(z.boolean()),
        default_branch: change(BranchName),
      })
      .refine((changes) => Object.keys(changes).length > 0, "a policy change names at least one field"),
  }),
);

/** The owner adds a repo on /repos that was not registered. Key `repo.added:<repo>:<request_id>`. */
export const repoAdded = defineEvent("repo", "repo.added", 1, z.strictObject({ by: ActorId, request_id: z.uuid() }));

/** The owner enables or disables a registered repo on /repos, or adds back a disabled one. A delivery that takes the repo from the App disables it without one. Key `repo.enabled_changed:<repo>:<request_id>`. */
export const repoEnabledChanged = defineEvent("repo", "repo.enabled_changed", 1, z.strictObject({ by: ActorId, request_id: z.uuid(), enabled: z.boolean() }));

/** The owner saves a secret of the repo on /repos. The payload names the secret and never holds its value. Key `repo.secret_saved:<repo>:<name>:<request_id>`. */
export const repoSecretSaved = defineEvent("repo", "repo.secret_saved", 1, z.strictObject({ by: ActorId, request_id: z.uuid(), name: SecretName }));

/** The owner removes a saved secret of the repo on /repos. Key `repo.secret_removed:<repo>:<name>:<request_id>`. */
export const repoSecretRemoved = defineEvent("repo", "repo.secret_removed", 1, z.strictObject({ by: ActorId, request_id: z.uuid(), name: SecretName }));

/**
 * The owner lets the recipe's checks of agent-written code read a saved secret, or takes that back, on /repos. A secret
 * reaches the checks only while this is on. Key `repo.secret_checks_changed:<repo>:<name>:<request_id>`.
 */
export const repoSecretChecksChanged = defineEvent("repo", "repo.secret_checks_changed", 1, z.strictObject({ by: ActorId, request_id: z.uuid(), name: SecretName, checks: z.boolean() }));

const provider = z.enum(CONNECTED_SOURCES);

/**
 * A person proved an external account on /account and linked it to themselves, on `account:<user id>`. `request_id` is the
 * sha256 of the single-use link state. `moved_from` names the user who held the link before, if any. Key `identity.linked:<request_id>`.
 */
export const identityLinked = defineEvent(
  "account",
  "identity.linked",
  1,
  z.strictObject({ by: ActorId, request_id: z.string().regex(/^[0-9a-f]{64}$/, "expected a sha256 hex digest"), provider, display_name: name, moved_from: ActorId.nullable() }),
);

/**
 * The owner confirms on /setup/encryption-key that they saved FACTORY_ENCRYPTION_KEY off the host, on `account:<user id>`.
 * It names no part of the key. Once per factory: key `key_backup.confirmed`.
 */
export const keyBackupConfirmed = defineEvent("account", "key_backup.confirmed", 1, z.strictObject({ by: ActorId, request_id: z.uuid() }));

/** A person disconnects their linked account on /account, on `account:<user id>`. Key `identity.unlinked:<user id>:<provider>:<request_id>`. */
export const identityUnlinked = defineEvent("account", "identity.unlinked", 1, z.strictObject({ by: ActorId, request_id: z.uuid(), provider }));

/** The owner saves a source's credentials on its setup page, on `source:<source>`. Never names a credential. Key `source.saved:<source>:<request_id>`. */
export const sourceSaved = defineEvent("source", "source.saved", 1, z.strictObject({ by: ActorId, request_id: z.uuid() }));
