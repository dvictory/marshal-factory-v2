import { ActorId, RepoFullName, TurnId } from "@factory/core";
import type { FeedEvent } from "@factory/db";
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ActorNamesProvider } from "@/components/activity/actor-names";
import { ComputeRateProvider } from "@/components/compute-rate";
import { MeProvider } from "@/components/me";
import { EMPTY_VIEW, foldFeed, type JobView } from "../../../live/timeline";
import type { FeedStatus } from "../../../live/use-event-source";
import { entriesOf } from "./model";
import { groupHeadings, prBadgeOf, ReplayHeader, RunReplay } from "./run-replay";

const ME = ActorId.parse("user:me");
const TURN = TurnId.parse("turn_a");
const T0 = 1_700_000_000_000;

let seq = 0;
const at = (event: FeedEvent["event"], stream: FeedEvent["stream"] = "attempt"): FeedEvent => {
  seq++;
  return { cursor: `100-${seq}`, at: new Date(T0 + seq * 1000).toISOString(), stream, attempt: stream === "job" ? null : 1, turn: stream === "job" ? null : TURN, streamVersion: seq, source: "web", event };
};

const running = (): FeedEvent[] => [
  at({ type: "job.claimed", payload: { key: "d-abc", title: "Create hello.txt", repo: RepoFullName.parse("acme/web"), harness: "claude", model: null, harness_from: null } }, "job"),
  at({ type: "turn.requested", payload: { turn_id: TURN, n: 1, kind: "start", prompt: "Create hello.txt", model: null } }),
  at({ type: "turn.started", payload: { turn_id: TURN, run_id: "trn-1", sandbox_id: "sbx-1" as never, deadline: new Date(T0).toISOString() } }),
  at({ type: "stage.reported", payload: { stage: "implementing", summary: "Writing hello.txt." } }),
  at({ type: "job.stage_changed", payload: { from: "queued", to: "implementing", cause: "report", move_id: "m:1", at: new Date(T0).toISOString() } }, "job"),
  at({ type: "tool.started", payload: { call_id: "c1", title: "printf hi > hello.txt", kind: "execute", input: "printf 'hi\\n' > hello.txt" } }),
];
const finished = (): FeedEvent[] => [
  ...running(),
  at({ type: "tool.finished", payload: { call_id: "c1", status: "completed", output: "```console\n?? hello.txt\n```", diffs: [] } }),
  at({ type: "agent.message", payload: { message_id: "m1", part: 0, role: "assistant", text: "I created hello.txt." } }),
  at({ type: "turn.ended", payload: { turn_id: TURN, outcome: "done", last_seq: 6, cost_usd: 0.0123 } }),
];

const render = (view: JobView, status: FeedStatus = "live") =>
  renderToStaticMarkup(
    <ComputeRateProvider usdPerHour={0.158}>
      <MeProvider me={{ actor: ME, role: "owner" }}>
        <ActorNamesProvider names={{ [ME]: "octocat" }}>
          <RunReplay job="dashboard:abc" view={view} status={status} lastInitialKey={null} loadOlder={async () => {}} onTab={() => {}} readAt={T0 + 60_000} details={null} />
        </ActorNamesProvider>
      </MeProvider>
    </ComputeRateProvider>,
  );
const TURN_2 = TurnId.parse("turn_b");
const turn2 = (event: FeedEvent["event"]): FeedEvent => ({ ...at(event), turn: TURN_2 });
const interrupted = (): FeedEvent[] => [...running(), at({ type: "turn.ended", payload: { turn_id: TURN, outcome: "interrupted", last_seq: 6, cost_usd: null } })];

const header = (view: JobView) =>
  renderToStaticMarkup(
    <ComputeRateProvider usdPerHour={0.158}>
      <MeProvider me={{ actor: ME, role: "owner" }}>
        <ActorNamesProvider names={{ [ME]: "octocat" }}>
          <ReplayHeader job="dashboard:abc" view={view} status="live" readAt={T0 + 60_000} />
        </ActorNamesProvider>
      </MeProvider>
    </ComputeRateProvider>,
  );

const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/&gt;/g, ">")
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, " ");
const timeline = (html: string) => html.slice(html.indexOf('aria-label="Activity log"'), html.indexOf("</ol>", html.indexOf('aria-label="Activity log"')));
const outputOf = (html: string) => html.slice(html.indexOf('aria-label="Output"'), html.indexOf('aria-label="Activity log"'));
const status = (html: string) => /<div role="status"[^>]*>(.*?)<\/div><\/section>/.exec(html)?.[1] ?? null;

describe("the run replay", () => {
  test("every timeline item is one row of the activity log, grouped under the stage it ran at", () => {
    const view = foldFeed(EMPTY_VIEW, finished());
    const rows = timeline(render(view));
    expect(rows.match(/<li /g)).toHaveLength(view.items.length);
    expect(text(rows)).toMatch(/Starting .*Claimed and queued .*Turn 1 requested .*Implementing .*stage report .*Writing hello\.txt\. .*printf hi > hello\.txt/);
    expect(text(rows), "groups are named by stage, not numbered by their place on the path").not.toMatch(/\b4 Implementing/);
  });

  test("a turn's end row carries its spend in the element that names it, as the spend check reads it", () => {
    const html = render(foldFeed(EMPTY_VIEW, finished()));
    expect(html).toMatch(/<span[^>]*>Turn (?:<!-- -->)?1(?:<!-- -->)? ended: (?:<!-- -->)?done<span[^>]*> · \$0\.01<\/span><\/span>/);
  });

  test("a tool call shows its output's first line past the code fence, and its duration once it finished", () => {
    const rows = text(timeline(render(foldFeed(EMPTY_VIEW, finished()))));
    expect(rows).toContain("?? hello.txt");
    expect(rows).toMatch(/printf hi > hello\.txt .*1s/);
  });

  test("the plan marks the current stage and names the call the agent is in", () => {
    const html = render(foldFeed(EMPTY_VIEW, running()));
    const plan = text(html.slice(html.indexOf('aria-label="Stages"'), html.indexOf("</ol>", html.indexOf('aria-label="Stages"'))));
    expect(plan).toMatch(/Starting, done .*Implementing, current Calling printf hi > hello\.txt .*Merged, upcoming Upcoming/);
  });

  test("the live region holds the working header only while the feed is live and the turn runs", () => {
    expect(status(render(foldFeed(EMPTY_VIEW, running())))).toContain("Agent working");
    expect(status(render(foldFeed(EMPTY_VIEW, running()), "reconnecting"))).toBe("");
    expect(status(render(foldFeed(EMPTY_VIEW, finished())))).toBe("");
  });

  test("the output leads with the next action, then the PR card and the agent's latest message", () => {
    const html = render(foldFeed(EMPTY_VIEW, finished()));
    expect(text(outputOf(html))).toMatch(/PR .*Not requested .*Latest from the agent .*I created hello\.txt\./);
    const live = render(foldFeed(EMPTY_VIEW, running()));
    const liveOutput = live.slice(live.indexOf('aria-label="Output"'), live.indexOf("Not requested", live.indexOf('aria-label="Output"')));
    expect(liveOutput).toContain('aria-label="Controls"');
  });

  test("a tool call its turn never finished reads as interrupted once the turn ended, and the plan stops naming it", () => {
    const html = render(foldFeed(EMPTY_VIEW, interrupted()));
    const rows = text(timeline(html));
    expect(rows).toMatch(/printf hi > hello\.txt .*interrupted/);
    expect(rows).not.toContain("running");
    expect(text(html)).not.toContain("Calling printf");
  });

  test("an interrupted turn with nothing under way says the job needs you, not that it is queued", () => {
    const pill = text(header(foldFeed(EMPTY_VIEW, interrupted())));
    expect(pill).toContain("Needs you");
    expect(pill).not.toContain("Queued");
  });

  test("the plan names the current step's place out of every step, so skipped steps never read as work done", () => {
    const html = render(foldFeed(EMPTY_VIEW, running()));
    const plan = text(html.slice(html.indexOf('aria-label="Plan"'), html.indexOf("</ol>", html.indexOf('aria-label="Stages"'))));
    expect(plan, "Implementing is the fourth step").toMatch(/Step 4 of 7/);
    expect(plan).toMatch(/Triage, skipped Skipped .*Investigating, skipped Skipped/);
  });

  test("a later turn that asked for no PR yet leaves the PR as the last request left it", () => {
    const view = foldFeed(EMPTY_VIEW, [
      ...finished(),
      at({ type: "pr.requested", payload: { title: "Add hello.txt", body: "" } }),
      at({ type: "pr.failed", payload: { turn_id: TURN, reason: "scratch_workspace", detail: "the base exists only in the sandbox" } }),
      turn2({ type: "turn.requested", payload: { turn_id: TURN_2, n: 2, kind: "answer", prompt: "Yes", model: null } }),
    ]);
    expect(prBadgeOf(view).label).toBe("No PR");
  });

  test("the agent's latest message shows on every layout, and draws code spans as code", () => {
    const view = foldFeed(EMPTY_VIEW, [...running(), at({ type: "agent.message", payload: { message_id: "m1", part: 0, role: "assistant", text: "I wrote `hello.txt`." } })]);
    const html = render(view);
    const output = outputOf(html);
    expect(output).not.toMatch(/class="hidden @6xl:block"/);
    expect(output).toMatch(/<code[^>]*>hello\.txt<\/code>/);
  });

  test("a job a person stopped reads Stopped in the header and the Plan, never a red Failed", () => {
    const view = foldFeed(EMPTY_VIEW, [
      ...interrupted(),
      at({ type: "job.stage_changed", payload: { from: "implementing", to: "failed", cause: "stop", move_id: "m:stop", at: new Date(T0).toISOString() } }, "job"),
    ]);
    const pill = text(header(view));
    expect(pill).toContain("Stopped");
    expect(pill).not.toMatch(/\bFailed\b/);
    const html = render(view);
    const plan = text(html.slice(html.indexOf('aria-label="Stages"'), html.indexOf("</ol>", html.indexOf('aria-label="Stages"'))));
    expect(plan).toMatch(/Implementing, stopped/);
    expect(text(html.slice(html.indexOf('aria-label="Legend"'), html.indexOf("</ul>", html.indexOf('aria-label="Legend"'))))).not.toContain("Failed");
  });

  test("while a stop is pending, the pill reads a neutral Stopping with no clock, and the card says the job stops", () => {
    const view = foldFeed(EMPTY_VIEW, [...running(), at({ type: "control.requested", payload: { control_id: "ctl-stop", kind: "stop", text: null, by: ME, reason: "owner", request_id: null } } as never, "job")]);
    const head = header(view);
    expect(text(head)).toContain("Stopping");
    expect(text(head)).not.toMatch(/Implementing|Turn 1 running/);
    expect(head).toMatch(/<time aria-hidden="true"[^>]*><\/time>/);
    expect(text(outputOf(render(view)))).toContain("Stopping. The turn ends, then the job stops.");
    expect(text(outputOf(render(view))), "no sandbox, so none is kept").not.toContain("sandbox");
    const withSandbox = foldFeed(EMPTY_VIEW, [
      ...running(),
      at({ type: "sandbox.attached", payload: { name: "factory-abc", sandbox_id: "sbx-1" as never, snapshot_id: "snp-1" as never } }),
      at({ type: "workspace.prepared", payload: { path: "/workspace/acme-web", base_sha: "a".repeat(40), mode: "clone" } }),
      at({ type: "control.requested", payload: { control_id: "ctl-stop", kind: "stop", text: null, by: ME, reason: "owner", request_id: null } } as never, "job"),
    ]);
    expect(text(outputOf(render(withSandbox))), "a stopped job is a failed one, whose sandbox the reactor keeps").toContain("Its sandbox is kept for 3 days.");
  });

  test("after Retry job, the pill and the retry card say the same wait: GitHub once the attempt dispatched a PR, the next attempt otherwise", () => {
    const ended = () => [
      at({ type: "turn.ended", payload: { turn_id: TURN, outcome: "interrupted", last_seq: 6, cost_usd: null } }),
      at({ type: "job.stage_changed", payload: { from: "implementing", to: "failed", cause: "stop", move_id: "m:stop", at: new Date(T0).toISOString() } }, "job"),
    ];
    const stopped = [...running(), ...ended()];
    const retry = () => at({ type: "attempt.retry_requested", payload: { from: 1, note: null, by: ME, request_id: crypto.randomUUID() } } as never, "job");
    const pill = (view: JobView) => text(header(view));
    const card = (view: JobView) => text(render(view).slice(render(view).indexOf('aria-label="Retry job"')));

    const plain = foldFeed(EMPTY_VIEW, [...stopped, retry()]);
    expect(pill(plain)).toContain("Starting attempt 2");
    expect(pill(plain)).not.toContain("Stopped");
    expect(card(plain)).toContain("Starting attempt 2");

    const asked = foldFeed(EMPTY_VIEW, [...running(), at({ type: "pr.requested", payload: { title: "Add hello.txt", body: "" } } as never), ...ended(), at({ type: "pr.dispatched", payload: { turn_id: TURN, request_seq: null, run_id: "trn-pr" } }), retry()]);
    expect(pill(asked)).toContain("Waiting on GitHub");

    const undispatched = foldFeed(EMPTY_VIEW, [
      ...running(),
      at({ type: "pr.requested", payload: { title: "Add hello.txt", body: "" } } as never),
      at({ type: "pr.failed", payload: { turn_id: TURN, reason: "not_installed", detail: "install the App" } }),
      ...ended(),
      retry(),
    ]);
    expect(pill(undispatched), "a request and a failure with no pr.dispatched, as the board row reads them").toContain("Starting attempt 2");
    expect(card(undispatched)).toContain("Starting attempt 2");
    expect(card(asked)).toMatch(/Waiting on GitHub .*reads the branch's PR on GitHub/);
  });

  test("a person's stop reads as a neutral Stopped row in the activity, never a Failed stage", () => {
    const view = foldFeed(EMPTY_VIEW, [
      ...interrupted(),
      at({ type: "job.stage_changed", payload: { from: "implementing", to: "failed", cause: "stop", move_id: "m:stop", at: new Date(T0).toISOString() } }, "job"),
    ]);
    const rows = text(timeline(render(view)));
    expect(rows).toContain("Stopped");
    expect(rows).not.toMatch(/\bFailed\b/);
  });

  test("a stopped job keeps no clock slot, so its pill reaches the header's end", () => {
    const view = foldFeed(EMPTY_VIEW, [
      ...interrupted(),
      at({ type: "job.stage_changed", payload: { from: "implementing", to: "failed", cause: "stop", move_id: "m:stop", at: new Date(T0).toISOString() } }, "job"),
    ]);
    expect(header(view)).not.toContain("<time");
  });

  test("a job with no turn yet offers a message for the turn to come, and its Plan says it waits for a slot", () => {
    const view = foldFeed(EMPTY_VIEW, running().slice(0, 1));
    const html = render(view);
    const output = text(outputOf(html));
    expect(output).toContain("Message the agent");
    expect(output).toContain("The agent gets this when its turn starts.");
    expect(output).not.toContain("current turn");
    expect(text(html.slice(html.indexOf('aria-label="Stages"')))).toMatch(/Queued, current Waiting for a slot/);
  });

  test("an interrupt on the running turn reads Interrupting, and Interrupt cannot be pressed again", () => {
    const view = foldFeed(EMPTY_VIEW, [...running(), at({ type: "control.requested", payload: { control_id: "ctl-int", kind: "interrupt", text: null, by: ME, reason: "owner", request_id: null } } as never, "job")]);
    expect(text(header(view))).toContain("Interrupting");
    const output = outputOf(render(view));
    expect(text(output)).toContain("Interrupting. The turn ends shortly.");
    expect(output).toMatch(/<button[^>]*disabled=""[^>]*>.*?Interrupting<\/button>/);
    const received = foldFeed(view, [at({ type: "control.received", payload: { control_id: "ctl-int", control: "cancel" } } as never)]);
    expect(text(header(received)), "the driver's receipt is no end to the interrupt").toContain("Interrupting");
  });

  test("a turn at Queued, before its first stage report, reads Starting in the pill, as the list row does", () => {
    const view = foldFeed(EMPTY_VIEW, running().slice(0, 3));
    expect(text(header(view))).toMatch(/\bStarting\b/);
    expect(text(header(foldFeed(EMPTY_VIEW, running())))).toContain("Turn 1 running");
  });

  test("an interrupt aimed at an earlier turn never marks a later running turn as Interrupting", () => {
    const first = running();
    const interrupt = at({ type: "control.requested", payload: { control_id: "ctl-old", kind: "interrupt", text: null, by: ME, reason: "owner", request_id: null } } as never, "job");
    const ended = at({ type: "turn.ended", payload: { turn_id: TURN, outcome: "done", last_seq: 7, cost_usd: null } });
    const later = [
      turn2({ type: "turn.requested", payload: { turn_id: TURN_2, n: 2, kind: "start", prompt: "Again", model: null } }),
      turn2({ type: "turn.started", payload: { turn_id: TURN_2, run_id: "trn-2", sandbox_id: "sbx-1" as never, deadline: new Date(T0).toISOString() } }),
    ];
    const lingering = foldFeed(EMPTY_VIEW, [...first, interrupt, ended, ...later]);
    expect(text(header(lingering)), "left recorded, never received").not.toContain("Interrupting");
    expect(text(header(lingering))).toContain("Turn 2 running");
  });

  test("the harness line names the model as the list does, and the source moves to its hover title", () => {
    const view = foldFeed(EMPTY_VIEW, [at({ type: "job.claimed", payload: { key: "d-abc", title: "Create hello.txt", repo: RepoFullName.parse("acme/web"), harness: "claude", model: null, harness_from: "picked" } }, "job")]);
    const head = header(view);
    expect(text(head)).toContain("Claude Code · Default");
    expect(text(head)).not.toContain("picked when filed");
    expect(head).toContain('title="Harness picked when filed"');
  });

  test("the header holds a clock slot while no turn runs, so the pill and the actions keep their place", () => {
    expect(header(foldFeed(EMPTY_VIEW, finished()))).toMatch(/<time aria-hidden="true" class="min-w-10/);
  });

  test("a later turn that opens a queued group reads its number, and the claim and the first turn read one Starting group", () => {
    const view = foldFeed(EMPTY_VIEW, [
      ...interrupted(),
      turn2({ type: "turn.requested", payload: { turn_id: TURN_2, n: 2, kind: "start", prompt: "Again", model: null } }),
    ]);
    const queuedView = { ...view, items: view.items.filter((item) => item.kind !== "report" && !(item.kind === "stage" && item.to === "implementing")) };
    const entries = entriesOf(queuedView.items, T0 + 60_000, "queued");
    expect(groupHeadings(entries, view.trace.turns[0]?.start).filter(Boolean), "the claim and the first turn share one group").toEqual(["Starting", "Queued · Turn 2"]);
  });

  test("after a retry, attempt 1's opening group still reads Starting, and attempt 2's heading sits under its card", () => {
    const first = foldFeed(EMPTY_VIEW, interrupted());
    const retried = foldFeed(first, [
      at({ type: "attempt.started", payload: { retry: { of: 1, by: "user:me", request_id: crypto.randomUUID(), note: null, failure: { cause: "stop", outcome: "cancelled", at: new Date(T0).toISOString() }, pr: null, spendUsd: 0, keepSandboxUntil: null } } } as never),
      turn2({ type: "turn.requested", payload: { turn_id: TURN_2, n: 1, kind: "start", prompt: "Again", model: null } }),
    ]);
    const items = retried.items.filter((item) => item.kind !== "report" && !(item.kind === "stage" && item.to === "implementing"));
    const entries = entriesOf(items, T0 + 60_000, "queued");
    const headings = groupHeadings(entries, retried.trace.turns[0]?.start);
    expect(headings.filter(Boolean)).toEqual(["Starting", "Starting"]);
    const card = entries.findIndex((e) => e.item.kind === "attempt");
    expect(headings[card]).toBeNull();
    expect(headings[card + 1]).toBe("Starting");
  });
});
