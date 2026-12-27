# Job controls

On a job page a person can stop the job, interrupt or steer the running turn, take the job over and hand it back, run a command in the sandbox, and read the sandbox through the Diff and Files tabs. Every press is recorded as an intent, and the activity log shows who did it.

## Sub-features

- `ctl-stop` asks for confirmation, records the stop, fails the job with `Stopped`, and offers `Retry job`. Local.
- `ctl-interrupt` ends the running turn as `interrupted`. Local.
- `ctl-steer` sends text to the running turn. Local up to delivery: the driver receives it, and the recorded agent does not apply it.
- `ctl-takeover` makes the person the job's driver, and `ctl-handback` returns the job to the factory. Local.
- `ctl-command` runs one command in the attempt's checkout and streams its output. The label's hint reads `Runs in the attempt's sandbox, in its checkout, not as root, for up to <n> s.` Local.
- `ctl-retry` starts attempt 2 on a fresh branch. Local up to the request: the reactor waits for attempt 1's PR request to settle first.
- `ctl-failing` is the `Factory failure` region above the next action, shown while the factory keeps failing to advance the job (3 failed reactor runs in a row) or after an effect gave up for good. It reads `The factory keeps failing to advance this job: <error>`, then `<n> failed runs in a row since <time>. The next try is at <time>.` A give-up reads `The factory gave up on <action> after <n> attempts: <error>`, or for a lost command whose stop kept failing on a held or live job `A command could not be stopped; the sandbox is left running: <reason>`, and `The factory does not try this again in this attempt.` The timeline has a row per failure and `The factory advanced the job again after <n> failed runs.` when a run reaches a wait. Not driven locally: it needs a step that throws; `apps/workflows/src/job/reactor-failure.test.ts` covers it.
- `ctl-diff`, `ctl-files` read the attempt's sandbox through the Lens. Local: the dashboard's Lens reads the local workflow server's sandbox directories. The Diff tab is a code review, covered in [Job diff and review](./job-diff.md).

## How to get to it (user POV)

- Open a job page. `Take over` (the `Driver` region) and `Stop job` sit beside the title in the one header every tab shares. The job's one next action leads the `Output` region on the Timeline tab, and leads the Files, Command and History tabs under the tab bar: the `Controls` region (`Steer the agent` form and `Interrupt`) on a job that takes a message, the `Question` on a waiting job, `Retry job` on a failed one. A held job shows the `Driver` strip (`Taken over by …`, `Hand back`) above that panel.
- Choose the `Command`, `Diff` or `Files` tab in the job page's tab list.
- Use `Retry job` on a failed job's page or its Inbox item.

## Driving it with Playwright

Preconditions:

- Baseline from the README. `bun .claude/skills/verify/checks/takeover.ts` runs take over, command, hand back, interrupt and stop in order.
- For a press during a turn, start the run with `FACTORY_LOCAL_AGENT_DELAY_MS=1500`, so a turn lasts about two minutes.

- **Take over.** Click `Take over` in `getByRole("region", { name: "Driver" })`. The region reads `Taken over by you. The factory starts nothing on its own.` and offers `Hand back`. Focus moves to `Hand back`, so a keyboard user never lands on the page body. `db.sh rows "select driver from jobs where id = '<id>'"` prints `user:<id>`.
- **Command.** Choose the `Command` tab. Fill the textbox in the `Command` region inside `getByRole("tabpanel", { name: "Command" })` and click `Run`. The tab leads with the next action, so the panel can hold the question's textbox too. The list `Commands of this attempt` gains an item with the command as `code`, `Exit 0`, and the output under `Sandbox output, untrusted`. The events `command.requested`, `command.started`, `command.output` and `command.ended` (`outcome: ok`) are stored.
- **Hand back.** Click `Hand back`. An `alertdialog` named `Hand the job back to the factory?` explains what happens next. Click its `Hand back`. The Driver region offers `Take over` again, with focus on it. A failed hand back says why inside the dialog (`role="alert"`), which stays open with focus on its `Hand back`.
- **Steer.** During a turn, fill the textbox of `getByRole("form", { name: "Steer the agent" })` and click `Steer`. Before the turn runs (no turn yet, or `Turn 1 starting`) the form reads `Message the agent`, `The agent gets this when its turn starts.`, and its button `Send`. The hint sits on its own line, so `Interrupt` arriving never rewraps it. After `Interrupt`, while the turn it was recorded for runs, the button reads `Interrupting` and is disabled, the pill reads `Interrupting` and the card says `Interrupting. The turn ends shortly.` until the turn ends. While a stop is pending the card reads `Stopping. The turn ends, then the job stops. Its sandbox is kept for 3 days.` (without the last sentence when the attempt has no sandbox). An agent that ignores the cancel for 30 s ends its turn with the neutral row `The agent did not stop in time, so the factory ended the turn.`, with the driver's own words as its title. When a question closes while this tab's question card holds text, and the answer that closed it is not this card's own (decided by the answering intent's request id, which `answer.recorded` carries into the view's `answers`, so it holds even when the question closes before the action returns), one toast says `This question was answered elsewhere. Your answer was not sent.` with `Copy answer`, which copies the text. A failed submit keeps the text in the card; only a recorded answer clears it. Two cards holding text for one question make one toast. A card that leaves while its question stays open, as on a tab switch or leaving the page, says nothing, and nothing refills any field. The timeline shows `octocat sent a message` with `Recorded`. `control.delivered` and `control.received` are stored for its control id.
- **Interrupt.** During a turn, click `Interrupt` in the `Controls` region, beside the message box's label. No dialog opens. The timeline shows `octocat interrupted the turn`, then `Turn <n> ended: interrupted`, and a tool call still open reads `interrupted`. The header pill reads `Needs you`, and the `Controls` region leads with `The turn was interrupted. Nothing runs until you write to the agent.`
- **Stop.** Click `Stop job` beside the title, then `Stop job` inside the `alertdialog` named `Stop this job?`. The stage becomes `failed`, the page offers the `Retry job` region, and the Inbox lists `Failed` with `Stopped`. After `Retry job`, the header pill, the `Retry job` region and the Inbox card name the same wait: `Starting attempt <n>`, or `Waiting on GitHub` when the attempt dispatched a PR, since the reactor reads the branch's PR before the new attempt starts (locally that wait never ends, because the local `advanceJob` has no GitHub reader)
- **Proof.** The Activity page lists `octocat stopped`, `interrupted`, `answered`, `handed back`, `ran a command` and `took over` for the job. `db.sh cursors <id>` prints nothing.

## Gotchas

- A dialog makes `main` inert. Capture `body`, not `main`, while one is open.
- Steer is disabled until its textbox has text.
- While a question is open, the hand back dialog takes no note. The answer starts the next turn.
- A steer the agent has not applied is superseded by a later interrupt (`steer_unapplied`). That is expected with the recorded agent.
- The `Driver` region moves: beside the title while nobody holds the job, as the strip above the next action while someone does. There is one at a time, so `getByRole("region", { name: "Driver" })` finds it either way.
- On a merge or failed PR focus, the message box sits in the closed `Message the agent` row. Open it before you fill it.
- The recorded agent edits nothing, so the Diff tab shows `No changes against the base` until a check writes into the job's local workspace (see [Job diff and review](./job-diff.md)).
