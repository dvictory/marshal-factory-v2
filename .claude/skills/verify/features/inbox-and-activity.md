# Inbox and activity

The Inbox is devl's triage desk: one card, `Needs you`, with a count (`N need you · oldest 4m`), the queue as chips most urgent first, the current item's card, and a footer. A chip shows the item's age tinted by kind; the current chip also shows the short reason (`Question`, `Stopped`, `Setup failed` and so on). Past 12 chips the rest fold into a `+N more` button (`aria-expanded`, named `Show N more items`) that turns into `Show fewer`; the folded row always shows the current chip and the first item of every kind, so a failure behind many questions stays visible. The desk widens to 560px on large screens. The card is devl's go-no-go: a kind icon on a tint, the short reason and repo, the title as a link to the job, the age, the full explanation (or the question's own text) in a muted block, the decision's inputs, and a dashed meta line with the key, the PR and `Open job`. The footer holds `Later` and the item's buttons, the primary one last. The current item is kept in `?item=<key>`, so Back from its job lands on it again. When the focused item leaves the queue (a Dismiss, or someone else acting), focus moves to the desk, or to the `Inbox zero` title once the queue empties. The Activity page lists what people did, newest first, with a link to each job; J and K (or the arrows) walk it and Enter opens the row's job, or for an entry with no job the page that holds what it changed (`/repos`, `/settings`, `/settings/members`, `/settings/account`, `/setup/<source>`). An older page (`?before=`) says so above its rows and offers `Newer`, and `Newest` from the third page on.

## Sub-features

- `inbox-empty` shows devl's inbox-zero desk, `Inbox zero` and `Nothing needs you`, on a clear sky. The paper plane flies only when the queue empties while the page is open. Local.
- `inbox-keys` moves through the queue with J and K (or the arrows), going round from the last item to the first, opens the current job with Enter, and presses the footer button marked `Y` or `N` (Merge, Retry job or Retry revert, and Dismiss). Esc in a text box leaves it. `Later` is J: it moves to the next item and wraps. The action keycaps show at full strength, since the keys work from anywhere on the page. An interrupted job's item reads `Interrupted`, the word the list and board use. The page footer shows the hints, J and K only when a second item exists. Local.
- `inbox-question` lists the factory's question with `Your answer` and `Send answer`, which stays disabled while the box is empty. Local: every local job asks one after turn 1, because its PR cannot open.
- `inbox-answer` starts a follow-up turn that resumes the agent's session. Local.
- `inbox-failed` lists a failed job with its reason, `Dismiss` and `Retry job`. Local, after a stop. A job whose repository setup failed reads `The repository's setup failed: <step> (exit <code>).` Local, through `checks/recipe-setup.ts`.
- `inbox-stuck` lists a job the factory keeps failing to advance (3 failed reactor runs in a row) or an effect it gave up on, with the reason chip `Keeps failing` or `Gave up`, the full sentence `The factory keeps failing to advance this job: <error>` (or `The factory gave up on <action> after <n> attempts: <error>`, or `A command could not be stopped; the sandbox is left running: <reason>`), and `Dismiss`. The item leaves once a run reaches a wait. Covered by `apps/workflows/src/job/reactor-failure.test.ts`; locally it needs a step that throws, so no check drives it.
- `inbox-review` lists a PR to review with approve and request changes, and `inbox-revert` lists a failed revert. Deployed only, because local jobs never open a PR.
- `activity-filed` lists `octocat filed <title>` after a job is submitted. Local.
- `activity-actions` lists `octocat stopped <title>` and the other intents a person records. Local for any press the page accepts.

## How to get to it (user POV)

- Choose `Inbox` or `Activity` in the sidebar.
- On `/inbox`, click a chip in the queue, or press J and K, to bring its item's card up.
- Choose the `Activity` tab on a job page for that job's entries.

## Driving it with Playwright

Preconditions:

- Baseline from the README, plus one job filed by the new-job recipe.

- **Empty inbox.** Before any job finishes a turn, open `/inbox`. `getByRole("region", { name: "Inbox items" })` reads `Nothing needs you`.
- **Pick an item.** The queue is `getByRole("list", { name: "Queue, most urgent first" })`. Each listitem holds the title and repo as hidden text and a chip `getByRole("button", { name: "Details for <title>" })`; click it. The chip gets `aria-current="true"` and the card `getByRole("article", { name: <title> })` shows that item. The first item is current on load.
- **Question.** After turn 1 ends, the item's chip reads `Question`. Its card holds `getByRole("region", { name: "Question" })`, whose text reads `No PR: the workspace has no GitHub remote (base <7-char sha> lives only in the sandbox). There is no branch to open a PR from.`
- **Answer.** Fill `getByRole("textbox", { name: "Your answer" })` in the card and click `Send answer` in the footer, inside the `Inbox items` region. The job page shows `Turn 2 started`, then `Resumed session <id>.`, and the item leaves the Inbox.
- **Failed.** After a stop, the item's chip reads `Stopped`. Its card reads the last turn's outcome (`Interrupted.` after takeover.ts), holds the `Retry job` form, and the footer has `Dismiss` (key N) and `Retry job` (key Y).
- **Keyboard.** Press `j`: the next chip gets `aria-current="true"` and focus, and the card follows. `Enter` opens the current job.
- **Activity.** Open `/activity`. `getByRole("list", { name: "Activity" })` has a listitem `octocat filed` with `getByRole("link", { name: <title> })` pointing at the job page.
- **After a stop.** Stop the job (see [Job controls](./job-controls.md)). A new first listitem reads `octocat stopped` with the same link.
- **Proof.** Every activity entry matches a stored human event: `db.sh sql "select type, payload->>'by' from events where payload ? 'by' order by seq"`.

## Gotchas

- Every local job asks the same question. Scope to your job's item: `getByRole("listitem").filter({ hasText: <title> })`, then its card by `getByRole("article", { name: <title> })`.
- Only the current item has a card, so its forms and footer buttons exist only after you pick it. A reload makes the first item current again. Half-written text survives moving between items, not a reload.
- The footer's buttons sit outside the card, so scope `Send answer`, `Dismiss` and `Retry job` to the `Inbox items` region, not to the card.
- The inbox is computed from the board's cards, not stored. An item appears only when a job's projection holds a question, an open PR or a failure.
- The Activity list is live. Wait for the entry rather than reloading.
