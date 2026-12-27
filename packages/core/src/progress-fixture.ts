import type { MergeAssessment } from "./assessment";
import { NO_COMMANDS } from "./commands";
import { AttemptNumber, JobId, RepoFullName, SandboxId, TurnId } from "./ids";
import { freshRunMemory, JOB_LIMITS, type JobProgress, type JobStep, type MergeView, nextJobStep, type PrView, type RunMemory, snapshotOf, type TurnView } from "./job-steps";
import { fingerprintOf, type PrObservation } from "./pr-view";

export const sandboxId = SandboxId.parse("sbx-job");
export const turnId = TurnId.parse("turn_1");
export const stageAt = new Date("2026-11-26T10:00:00Z");
export const fresh: RunMemory = freshRunMemory();

export function turn(over: Partial<TurnView> = {}): TurnView {
  return { id: turnId, n: 1, state: "done", dispatch: { generation: 1, runId: "trn-1" }, requestedAt: stageAt, lastFactAt: stageAt, pr: "opened", prDispatchSeq: null, prRunId: null, cause: { kind: "start" }, controls: [], lastSteerPromptSeq: null, outcome: null, ...over };
}

export type Over = {
  job?: Partial<JobProgress["job"]>;
  attempt?: Partial<JobProgress["attempt"]>;
  question?: JobProgress["question"];
  intents?: Partial<JobProgress["intents"]>;
  capacity?: JobProgress["capacity"];
  spend?: JobProgress["spend"];
  pr?: PrView | null;
  merge?: JobProgress["merge"];
  decision?: JobProgress["decision"];
  approvals?: JobProgress["approvals"];
  effects?: JobProgress["effects"];
  autonomy?: JobProgress["policy"]["autonomy"];
  requireBugbot?: boolean;
  retry?: JobProgress["retry"];
  driver?: JobProgress["driver"];
  commands?: JobProgress["commands"];
  checks?: Partial<JobProgress["checks"]>;
  webhooks?: JobProgress["webhooks"];
  reactorFailure?: JobProgress["reactorFailure"];
};

export function progress(over: Over = {}): JobProgress {
  const turns = over.attempt?.turns ?? [turn()];
  return {
    job: { id: JobId.parse("dashboard:j1"), key: "d-j1", repo: RepoFullName.parse("ski043/marshal-factory-demo"), task: "Create hello.txt", branch: "factory/d-j1", stage: "implementing", stageAt, stageCause: "report", stageEventId: null, version: 4, ...over.job },
    wake: { version: 2, hintedAt: null },
    attempt: { n: AttemptNumber.parse(1), version: 9, baseBranch: "main", sandbox: { state: "attached", name: "fx-a", sandboxId, credential: null }, released: false, releaseRequested: false, retryRecord: null, ownedHeads: new Set([HEAD]), ...over.attempt, turns },
    retry: over.retry ?? null,
    live: turns.find((t) => t.state === "pending" || t.state === "running") ?? null,
    question: over.question ?? null,
    intents: { prRetries: [], answers: new Map(), controls: [], stop: null, ...over.intents },
    capacity: over.capacity ?? "free",
    spend: over.spend ?? { usd: 0, jobUsd: 0 },
    pr: over.pr ?? null,
    merge: over.merge ?? null,
    policy: { autonomy: over.autonomy ?? "trial", keptSandboxMs: JOB_LIMITS.keptSandboxMs, requireBugbot: over.requireBugbot ?? false },
    decision: over.decision ?? null,
    approvals: over.approvals ?? [],
    effects: over.effects ?? new Map(),
    driver: over.driver ?? null,
    commands: over.commands ?? NO_COMMANDS,
    checks: { planned: false, started: new Map(), finished: new Set(), ...over.checks },
    webhooks: over.webhooks ?? { lastDeliveryAt: stageAt },
    reactorFailure: over.reactorFailure ?? null,
  };
}

export function decided(p: JobProgress, memory: RunMemory, now: Date): JobStep {
  let at = p;
  for (;;) {
    const step = nextJobStep(at, memory, now);
    if (step.kind === "record" && step.fact.kind === "merge_decided") {
      const { headSha, verdict, fingerprint } = step.fact;
      at = { ...at, job: { ...at.job, version: at.job.version + 1 }, decision: { headSha, ...verdict, fingerprint, seq: at.job.version + 1 } };
    } else if (step.kind === "perform_effect" && step.effect.op === "pr_comment") {
      at = { ...at, effects: new Map([...at.effects, [step.effect.id, { effect: step.effect, startedAt: stageAt, state: { state: "done", attempt: 1, result: { kind: "commented", commentId: 1, action: "created" } } }]]) };
    } else return step;
  }
}

export const after = (ms: number) => new Date(stageAt.getTime() + ms);

export const mergeView = (over: Partial<MergeView> = {}): MergeView => ({ id: "dashboard:j1#1", via: "factory", sha: "b".repeat(40), number: 1, method: "squash", mainBefore: null, at: stageAt, ended: [], retry: null, ...over });

export const HEAD = "a".repeat(40);
export const confident: MergeAssessment = { recommendation: "merge", interpretation: "Create hello.txt.", assumptions: [], confidence: { confident: true } };
export const prView = (over: Partial<PrView> = {}): PrView => ({ number: 7, url: "https://github.com/ski043/marshal-factory-demo/pull/7", head: HEAD, headSeenAt: new Map([[HEAD, stageAt]]), observed: null, required: null, assessments: new Map([[HEAD, confident]]), ...over });

export function observation(over: Partial<PrObservation> = {}): PrObservation {
  return {
    at: stageAt,
    number: 7,
    state: "open",
    draft: false,
    headSha: HEAD,
    baseRef: "main",
    author: "marshal-factory[bot]",
    mergedSha: null,
    mergedBy: null,
    mergeable: "mergeable",
    checks: { kind: "read", value: { kind: "pending", names: ["test"] } },
    bugbot: { state: "pending" },
    reviews: [],
    files: [],
    filesTruncated: false,
    ...over,
  };
}

export const recorded = (o: PrObservation): Pick<PrView, "observed"> => ({ observed: { fingerprint: fingerprintOf(snapshotOf(o)), state: o.state, author: o.author } });
export const read = (o: PrObservation, over: Partial<RunMemory> = {}): RunMemory => ({ ...fresh, pr: o, ...over });
