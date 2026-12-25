import {
  bugbotReviewOf,
  type CheckEvidence,
  classifyChecks,
  type Evidence,
  EVIDENCE_MAX,
  type EvidenceNeed,
  fitSnapshot,
  joinUntrusted,
  missingPermissionText,
  type PrObservation,
  type PrSnapshot,
  type Readable,
  type RepoFullName,
  type RequiredAtHead,
  requiredDecides,
  reviewEvidenceOf,
  SNAPSHOT_LIMITS,
  untrusted,
} from "@factory/core";
import type { CheckRunDetail, PrReader } from "@factory/github";
import { readFailureOf } from "./read-failure";

export interface ObserveOptions {
  seenAt: ReadonlyMap<string, Date> | undefined;
  /** The required checks an earlier read of this PR recorded; reused while the head and the base stay the same. */
  required?: RequiredAtHead | null | undefined;
  now: () => Date;
}

/**
 * At most GITHUB_READS.fullObserve requests, and `workflowRuns` more when a check ran again. The base's required checks
 * cost two (rulesets and classic protection), and are read only when they decide the outcome, once per head and base.
 */
export async function observePr(reader: PrReader, repo: RepoFullName, number: number, { seenAt, required: recorded, now }: ObserveOptions): Promise<PrObservation> {
  const { changedFiles, baseBranch, title: _title, ...pull } = await reader.pull(repo, number);
  const [checks, reviews, files] = await Promise.all([reader.checks(repo, pull.headSha), reader.reviews(repo, number), reader.files(repo, number)]);
  const at = now();
  const headSeenAt = seenAt?.get(pull.headSha) ?? at;
  const cached = recorded?.headSha === pull.headSha && recorded.baseRef === pull.baseRef ? recorded.checks : null;
  const required = cached ?? (checks.kind === "read" && requiredDecides(checks.value, headSeenAt, at) ? await reader.requiredChecks(repo, baseBranch) : null);
  const classified: PrSnapshot["checks"] = checks.kind === "read" ? { kind: "read", value: classifyChecks(checks.value, required, headSeenAt, at) } : checks;
  return fitSnapshot({
    ...pull,
    at,
    checks: classified,
    required,
    bugbot: checks.kind === "read" ? bugbotReviewOf(checks.value.runs) : { state: "pending" },
    reviews,
    files,
    // GitHub may leave changed_files unset; a full page then may hide more.
    filesTruncated: changedFiles === null ? files.length >= SNAPSHOT_LIMITS.files : changedFiles > files.length,
  });
}

/** The pull alone, for a mergeability GitHub had not computed. Null when the head moved: that needs a full read. */
export async function rereadPull(reader: PrReader, repo: RepoFullName, previous: PrObservation, now: () => Date): Promise<PrObservation | null> {
  const { changedFiles: _c, baseBranch: _b, title: _t, ...pull } = await reader.pull(repo, previous.number);
  return pull.headSha === previous.headSha ? { ...previous, ...pull, at: now() } : null;
}

async function orNote<T>(read: () => Promise<Readable<T>>, what: string): Promise<{ value: T; note: null } | { value: null; note: string }> {
  try {
    const got = await read();
    return got.kind === "read" ? { value: got.value, note: null } : { value: null, note: `The ${what} is missing: ${missingPermissionText(got)}.` };
  } catch (error) {
    if (!readFailureOf(error)) throw error;
    return { value: null, note: `The ${what} could not be read: ${error instanceof Error ? error.message : String(error)}.` };
  }
}

const GITHUB_ACTIONS = "github-actions";

async function checkEvidence(reader: PrReader, repo: RepoFullName, detail: CheckRunDetail): Promise<CheckEvidence> {
  const actions = detail.app === GITHUB_ACTIONS;
  const [annotations, log] = await Promise.all([
    detail.output.annotationsCount > 0 ? orNote(() => reader.annotations(repo, detail.id), "annotation list") : Promise.resolve({ value: [], note: null }),
    actions ? orNote(() => reader.jobLogTail(repo, detail.id, EVIDENCE_MAX.logLines), "Actions log tail") : Promise.resolve({ value: null, note: null }),
  ]);
  const listed = (annotations.value ?? []).slice(0, EVIDENCE_MAX.annotations).map((a) => `${a.path}:${a.line}: ${untrusted(a.message.replace(/\s+/g, " "), a.message.length + 1, 1).slice(0, 300)}`);
  const head = untrusted(listed.length > 0 ? `Annotations:\n${listed.join("\n")}` : "", EVIDENCE_MAX.check / 2, EVIDENCE_MAX.annotations + 1);
  const summary = [detail.output.title, detail.output.summary, detail.output.text].filter((t): t is string => !!t?.trim()).join("\n");
  const body = actions ? (log.value ?? summary) : summary ? `Summary only (not a GitHub Actions log):\n${summary}` : "";
  const excerpt = joinUntrusted([head, untrusted(body, EVIDENCE_MAX.check - head.length - 1)]);
  const notes = [annotations.note, log.note].filter((n): n is string => n !== null);
  return { name: untrusted(detail.name, 200, 1), conclusion: untrusted(detail.conclusion ?? "unknown", 50, 1), actionsJob: actions ? detail.id : null, excerpt, note: notes.length > 0 ? notes.join(" ") : null };
}

export async function collectEvidence(reader: PrReader, repo: RepoFullName, need: EvidenceNeed): Promise<Evidence> {
  if (need.kind === "review") {
    const comments = await reader.reviewComments(repo, need.number, need.review.id);
    return { kind: "review", review: reviewEvidenceOf(need.review, comments, null) };
  }
  const listing = await reader.checkRunDetails(repo, need.head);
  const details = new Map(listing.kind === "read" ? listing.value.map((d) => [d.id, d]) : []);
  const read = need.failed.flatMap((f) => details.get(f.runId ?? -1) ?? []).slice(0, EVIDENCE_MAX.checks);
  const checks = await Promise.all(read.map((d) => checkEvidence(reader, repo, d)));
  const unread = need.failed.filter((f) => !read.some((d) => d.id === f.runId)).map((f) => untrusted(f.name, 200, 1));
  const unavailable = listing.kind === "missing_permission" ? `${missingPermissionText(listing)}.` : null;
  return { kind: "ci", ci: { checks, unread, unavailable } };
}
