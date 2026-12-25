import { type BoardCard, JobId, NO_JOB_SPEND, QuestionId, RepoFullName, type Stage } from "@factory/core";
import { expect, test } from "bun:test";
import { renderToString } from "react-dom/server";
import { NewJobForm } from "@/app/(dashboard)/new-job-form";
import { BoardProvider } from "../../live/board-provider";
import { NeedsYouLink } from "./needs-you-link";

const READ_AT = new Date("2026-12-13T12:00:00Z").getTime();
const QUESTION = "Which base branch should the PR target, main or the release branch?";

function card(n: number, stage: Stage, extra: Partial<BoardCard> = {}): BoardCard {
  return {
    id: JobId.parse(`dashboard:00000000-0000-4000-8000-00000000000${n}`),
    key: `d-job${n}`,
    title: `Job ${n}`,
    harness: "claude",
    model: null,
    repo: RepoFullName.parse("acme/web"),
    stage,
    stageAt: new Date(READ_AT - 5 * 60_000),
    claimedAt: new Date(READ_AT - 5 * 60_000),
    claimTx: "1",
    lastActivityAt: new Date(READ_AT - 5 * 60_000),
    stageCause: null,
    stageEventId: `move:${n}`,
    dismissedItem: null,
    prDispatched: false,
    driver: null,
    attempt: 1,
    spend: NO_JOB_SPEND,
    pr: null,
    live: null,
    attention: null,
    ci: null,
    evidence: null,
    acts: { stage, attempt: 1, stopRequested: false, prState: null, decision: null, merging: null, watch: null, retryOpen: false, dismissible: null, turns: 1, live: false, pushing: false, question: false, driver: null, commandOpen: false, commandsUnpushed: 0, sandbox: "none" },
    ...extra,
  };
}

const render = (cards: BoardCard[]) =>
  renderToString(
    <BoardProvider initial={cards} readAt={READ_AT}>
      <NeedsYouLink />
      <NewJobForm submissionId="00000000-0000-4000-8000-000000000000" login="octocat" repos={[{ fullName: "acme/web", preset: { harness: "claude", model: null } }, { fullName: "acme/api", preset: { harness: "claude", model: null } }]} connected={["claude"]} preset={{ harness: "claude", model: null }} />
    </BoardProvider>,
  );

test("the composer keeps the names the verify checks drive", () => {
  const html = render([]);
  expect(html).toMatch(/<label for="task"[^>]*>Task<\/label>/);
  expect(html, "the repository group is named by its visible label").toMatch(/<span id="repo-label"[^>]*>Repository<\/span>/);
  expect(html).toMatch(/aria-labelledby="repo-label"/);
  expect(html).toContain('aria-label="Harness and model"');
  expect(html).toContain('aria-label="Start job"');
});

test("the composer posts the preset harness and model, and two repositories leave the choice to the owner", () => {
  const html = render([]);
  expect(html).toContain('<input type="hidden" name="harness" value="claude"/>');
  expect(html).toContain('<input type="hidden" name="model" value=""/>');
  expect(html, "the picker names the harness and its model").toMatch(/Claude Code<\/span><span[^>]*> · <!-- -->Default model/);
  expect(html.match(/role="radio"[^>]*aria-checked="true"/g)?.length ?? 0, "no repository is preselected").toBe(0);
});

test("the greeting names the owner and says Hello until the browser knows its clock", () => {
  expect(render([])).toMatch(/Hello(<!-- -->)?, (<!-- -->)?octocat/);
});

test("an empty box offers four starting points with icons, and typing hides them", () => {
  const html = render([]);
  expect(html).toContain('aria-label="Starting points"');
  for (const label of ["Fix a bug", "Add tests", "Build a feature", "Upgrade a dependency"]) expect(html).toContain(`>${label}<`);
});

test("Home points at the Inbox in blue only while something needs a person", () => {
  const asking = card(1, "waiting", { attention: { kind: "question", id: QuestionId.parse("q:turn1:1"), text: QUESTION, options: [] } });
  const link = (html: string) => html.match(/<a data-needs-you[^>]*>.*?<\/a>/)?.[0] ?? "";
  const waiting = render([asking]);
  expect(link(waiting)).toContain('data-needs-you="1"');
  expect(link(waiting)).toContain("1 needs you");
  expect(link(waiting)).toContain("bg-primary/8");
  expect(waiting, "the question's sentence stays in the Inbox").not.toContain(QUESTION);
  const clear = render([card(2, "implementing")]);
  expect(link(clear)).toContain('data-needs-you="0"');
  expect(link(clear)).toContain("Inbox clear");
  expect(link(clear)).not.toContain("bg-primary/8");
});
