import { hintKick, ingestKey, type JobId, type RepoFullName, syncRepoKey, type TaskStarter, watchHintKick } from "@factory/core";
import { type Db, kickJobs, recordDelivery, repoDefaultBranch } from "@factory/db";
import { type BranchPush, type Delivery, parseDelivery, WEBHOOK_MAX_BYTES } from "@factory/github";
import { admits, githubIssues, type SourceEvent } from "@factory/sources";
import { readCapped } from "../lib/read-capped";
import { verdictOf } from "../lib/source-verdict";

export interface WebhookDeps {
  db: Db;
  tasks: () => Promise<TaskStarter>;
  secret: () => Promise<string | null>;
  afterResponse: (work: () => Promise<void>) => void;
  clock?: () => Date;
  log?: (msg: string, fields: Record<string, unknown>) => void;
}

const log = (msg: string, fields: Record<string, unknown>) => console.error(JSON.stringify({ level: "info", component: "webhook", msg, ...fields }));

export async function handleGitHubWebhook(request: Request, deps: WebhookDeps): Promise<Response> {
  const clock = deps.clock ?? (() => new Date());
  const say = deps.log ?? log;
  const receivedAt = clock();
  const body = await readCapped(request, WEBHOOK_MAX_BYTES);
  if (!body) return new Response("payload too large", { status: 413 });
  const secret = await deps.secret();
  if (!secret) {
    say("webhook secret not configured; press Reset webhook on /setup/github-app", {});
    return new Response("webhook secret not configured", { status: 503 });
  }
  const parsed = parseDelivery(request.headers, body, secret);
  if (parsed.kind !== "ok") {
    // A rotation GitHub applied but answered 5xx leaves the two sides on different secrets; this line is how that shows.
    const header = (name: string) => request.headers.get(name)?.slice(0, 100) ?? null;
    say("delivery refused", { status: parsed.status, event: header("x-github-event"), delivery: header("x-github-delivery") });
    return new Response(null, { status: parsed.status });
  }
  const event = parsed.delivery.issue ? githubIssues.parse(parsed.delivery.issue) : null;
  const admitted = event !== null && (await admits(deps.db, event));
  const recorded = await recordDelivery(deps.db, parsed.delivery, receivedAt, clock, event && verdictOf(event, admitted));
  say("delivery recorded", { delivery: parsed.delivery.id, event: parsed.delivery.name, duplicate: recorded.duplicate, jobs: recorded.jobs.length, ms: clock().getTime() - receivedAt.getTime() });
  if (recorded.jobs.length > 0) deps.afterResponse(() => kick(deps, recorded.jobs, recorded.watched, receivedAt));
  // Also on a redelivery: a first try that failed after recording would otherwise lose the read. The key dedupes the rest.
  const recipeSync = await recipeSyncOf(deps.db, parsed.delivery);
  if (recipeSync) deps.afterResponse(() => syncRecipe(deps, recipeSync.repo, recipeSync.push));
  if (admitted && !recorded.duplicate) deps.afterResponse(() => ingestLater(deps, parsed.delivery.id, event));
  return new Response(null, { status: 202 });
}

/**
 * Every push to a registered repo's default branch: GitHub leaves paths out of large commits, so the file list cannot say the recipe
 * or the warm key's files are unchanged. syncRepo keys the warm snapshot by content, so a push of unrelated files builds nothing.
 */
async function recipeSyncOf(db: Db, { push, repo }: Delivery): Promise<{ repo: RepoFullName; push: BranchPush } | null> {
  return push && repo && (await repoDefaultBranch(db, repo)) === push.branch ? { repo, push } : null;
}

async function syncRecipe(deps: WebhookDeps, repo: RepoFullName, push: BranchPush) {
  try {
    await (await deps.tasks()).start("syncRepo", [{ repo }], syncRepoKey(repo, { cause: "push", ...push }));
  } catch (error) {
    (deps.log ?? log)("the recipe read did not start; the Refresh recipe button on /repos starts it", { repo, error: String(error) });
  }
}

async function ingestLater(deps: WebhookDeps, delivery: string, event: SourceEvent) {
  try {
    await (await deps.tasks()).start("ingestSource", [{ delivery, event }], ingestKey("github", delivery));
  } catch (error) {
    (deps.log ?? log)("ingestSource did not start; the event applies only if the issue changes again", { delivery, error: String(error) });
  }
}

async function kick(deps: WebhookDeps, jobs: JobId[], watched: JobId[], at: Date) {
  try {
    const tasks = await deps.tasks();
    await kickJobs(tasks, jobs.filter((job) => !watched.includes(job)), hintKick(at));
    if (watched.length > 0) await kickJobs(tasks, watched, watchHintKick(at));
  } catch (error) {
    (deps.log ?? log)("hint kicks did not start; the wake rows stay due", { jobs: jobs.length, error: String(error) });
  }
}
