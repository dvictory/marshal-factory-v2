import { ActorId, BUGBOT_LATE, BUGBOT_PENDING, BUGBOT_WAIT_MS, type BoardCard, decideMerge, inboxItemOf, JobId, type MergeInput, NO_JOB_SPEND, RepoFullName } from "@factory/core";
import { describe, expect, test } from "bun:test";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MergePanel } from "@/app/(dashboard)/jobs/[id]/controls";
import { InboxRequest } from "@/components/inbox/inbox-request";
import { MeProvider } from "@/components/me";
import { EMPTY_VIEW, type JobView } from "../../live/timeline";

const HEAD = "a".repeat(40);
const NOW = new Date("2026-11-30T12:00:00Z");
const OWNER = { actor: ActorId.parse("user:me"), role: "owner" } as const;

const verdict = (bugbot: MergeInput["pr"]["bugbot"], waitedMs: number) =>
  decideMerge({
    pr: { headSha: HEAD, draft: false, mergeable: "mergeable", checks: { kind: "read", value: { kind: "success", names: ["test"] } }, bugbot, baseRef: "main", author: "marshal-factory[bot]", reviews: [], files: [], filesTruncated: false },
    headOwned: true,
    purpose: "work",
    baseBranch: "main",
    assessment: { recommendation: "merge", interpretation: "Rename it.", assumptions: [], confidence: { confident: true } },
    limits: [],
    refused: null,
    autonomy: "auto",
    requireBugbot: true,
    waitedMs,
  });

const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&#x27;|&rsquo;/g, "'").replace(/\s+/g, " ");
const mergeButton = /<button[^>]*>(?:(?!<\/button>).)*Merge(?:(?!<\/button>).)*<\/button>/;
const asOwner = (node: ReactNode) => renderToStaticMarkup(<MeProvider me={OWNER}>{node}</MeProvider>);

describe("the owner's Merge while a required Bugbot has not reviewed", () => {
  test("the job page offers Merge and warns that it overrules Bugbot", () => {
    const { outcome, blockers, reasons } = verdict({ state: "pending" }, 60_000);
    const view: JobView = { ...EMPTY_VIEW, stage: "pr", merge: { prState: "open", decision: { headSha: HEAD, outcome, blockers, reasons }, merging: null, watch: null } };
    const html = asOwner(<MergePanel job="dashboard:abc" view={view} />);
    expect(text(html)).toContain("Waiting");
    expect(text(html)).toContain(`Your Merge overrules ${BUGBOT_PENDING}`);
    expect(html).toMatch(mergeButton);
  });

  test("the inbox card names Bugbot as the handover reason beside Merge", () => {
    const { reasons } = verdict({ state: "pending" }, BUGBOT_WAIT_MS);
    const card: BoardCard = {
      id: JobId.parse("dashboard:00000000-0000-4000-8000-000000000001"),
      key: "d-job1",
      title: "Rename MAX_ITEMS",
      harness: "claude",
      model: null,
      repo: RepoFullName.parse("acme/web"),
      stage: "pr",
      stageAt: NOW,
      claimedAt: NOW,
      claimTx: "1",
      lastActivityAt: NOW,
      stageCause: null,
      stageEventId: null,
      dismissedItem: null,
      prDispatched: false,
      driver: null,
      attempt: 1,
      spend: NO_JOB_SPEND,
      pr: { number: 7, url: "https://github.com/acme/web/pull/7" },
      live: null,
      attention: { kind: "handover", reason: reasons[0] ?? "", headSha: HEAD },
      ci: null,
      evidence: null,
      acts: { stage: "pr", attempt: 1, stopRequested: false, prState: "open", decision: { headSha: HEAD, blockers: [] }, merging: null, watch: null, retryOpen: false, dismissible: null, turns: 1, live: false, pushing: false, question: false, driver: null, commandOpen: false, commandsUnpushed: 0, sandbox: "none" },
    };
    const item = inboxItemOf(card, NOW);
    if (!item) throw new Error("a handover is an inbox item");
    const html = asOwner(<InboxRequest item={item} now={NOW.getTime()} at={NOW} />);
    expect(text(html)).toContain(BUGBOT_LATE);
    expect(html).toMatch(mergeButton);
  });
});
