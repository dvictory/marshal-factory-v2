# Job diff and review

The Diff tab on a job page reads the attempt's work tree against its base through the Lens and shows it as a code review. The owner walks the changed files in a tree, marks each one viewed, and comments on lines. The comments stay as drafts in the browser until the owner sends them, with a summary, as one `Request changes` message. That message is the same steer the job page's message box sends. When the merge is offered, the review also holds `Merge`.

The screen is a port of devl's code review (`https://devl.dev/r/code-review.json`). The review takes the full width under the job's one header and the tab bar, which stay where they are on every tab. A sticky `Files changed` toolbar follows, with the file count, `+`/`−` (a zero count stays muted), the viewed meter, the draft count, `against <base>`, read time, `Refresh`, `Split`/`Unified` and `Review`. Under it the tree is a sticky full-height column on the left, with key hints at its foot, and the files fill the rest.

## Sub-features

- `diff-read` reads the work tree when the tab opens and on `Refresh`, never on a timer or a feed event. Local: the dashboard's Lens execs in the local worker's sandbox directories when `FACTORY_LOCAL_DEV=true`.
- `diff-tree` lists the changed files by folder, with a status icon, `+`/`−` counts, a comment count, and a check once viewed. `Hide file tree` and `Show file tree` in the toolbar fold it. Below 900 px of container width (a phone, or the jobs side panel) the tree starts closed and opens as a drawer over the page that closes on `Escape`, a click outside, or a file chosen. In the side panel that `Escape` closes only the drawer and leaves the panel open. Local.
- `diff-viewed` folds a file when its `Viewed` box is ticked and fills `<n> of <m> viewed`. Viewed state lives in memory and resets on reload. Local.
- `diff-layout` switches `Split` and `Unified`, remembered in `localStorage` (`factory.diff.layout`). Below 900 px of container width the tab shows unified and hides the switch. Local.
- `diff-lines` numbers lines from each `@@` header, colours code with devl's tokenizer (keywords, strings, numbers, types and calls by file extension, Markdown headings, other files plain), and marks the changed words of a deleted line and the added line that replaced it. Local. A plain run has no tracked file in the base, so for modified files and word marks seed attempt 2 as in Gotchas.
- `diff-keys` moves between files with `J`/`K`, marks the current file viewed with `V`, switches the layout with `S`, comments on the focused line number with `C`, jumps to the next file with a draft with `N`, and opens the review with `R`. Local.
- `diff-comment` opens a comment on a line from its number, or from `C` on a focused number. Drafts persist in `localStorage` under `factory.review.<job>.<base>`. When the browser refuses to store them, the toolbar reads `This browser will not store drafts. They last until you leave the page.` Local; the refusal is proven by `review/code-review.test.tsx`.
- `diff-gone` flags a draft whose line is no longer in the diff with `Line no longer in the diff, so it is not sent` in the review and leaves it out of the message. Proven by `review/code-review.test.tsx`, because the local agent never moves a line.
- `diff-request-changes` composes one message (summary, then `path:line`, the quoted line and the comment per draft), cut to 4,000 characters with a notice, and submits it through `controlJob` as `action: "message"`. A send clears only the drafts the message carried. Local up to delivery, as for `ctl-steer` in [Job controls](./job-controls.md).
- `diff-merge` shows the job page's `Merge` button inside the review when the merge is offered. Deployed only, because the local factory opens no PR.

## How to get to it (user POV)

- Open a job page and choose the `Diff` tab, or open `/jobs/<id>?tab=diff`.
- Press `R`, or click `Review`, to open the review popover.

## Driving it with Playwright

Preconditions:

- Baseline from the [README](./README.md). Start the run with `FACTORY_LOCAL_AGENT_DELAY_MS=1500`, so the turn is still running when the review is sent and the message route is `steer`.
- The recorded agent edits nothing. Stand in for its edits by writing files under `$FACTORY_LOCAL_SANDBOX_ROOT/workspace/<job key>/` once `attempts.workspace_path` is set. The stored path is `/workspace/<key>`, and the local Lens maps it to that directory as the driver does.
- `bun .claude/skills/verify/checks/review.ts` runs every step below.

Steps:

- **Read.** Open `?tab=diff`. `getByRole("navigation", { name: "Changed files" })` lists the files, and each file is `getByRole("region", { name: "<path>" })` under `Sandbox output, untrusted`.
- **Viewed.** Click the file's `Viewed` label. The toolbar reads `1 of <m> viewed`, and the file's header button becomes `Expand <path>` with `aria-expanded="false"`.
- **Comment.** Click `Comment on line <n>` (`Comment on removed line <n>` for a deleted line) in the file's region. Fill `getByRole("textbox", { name: "Comment" })` and click `Add comment`, or press `Meta+Enter`. The draft shows under the line with `Draft`, and the tree row gains `1 comment`. Focus a line number and press `c` for the same box.
- **Reload.** After `page.reload()` the drafts are still under their lines.
- **Request changes.** Click `Review`. In `getByRole("form", { name: "Finish your review" })`, fill `Review summary` and click `Request changes`. A toast reads `Sent to the agent` for about three seconds, and the drafts are gone.
- **Proof.** `db.sh rows "select payload->>'text' from events where job = '<id>' and type = 'control.requested'"` prints the composed message. `control.delivered` and `control.received` follow for its control id. `db.sh cursors <id>` prints nothing.

## Gotchas

- The popover is a portal outside `main`. Capture `body` while it is open.
- A form posts line breaks as CRLF. `controlJob` turns them back into LF before it checks the 4,000-character limit, so the stored text matches the composed text.
- On a job waiting on its question, the `Review` popover leads with `The job is waiting on its question. Answer it first.` and a `Go to the question` button, which the popover focuses instead of the summary box; it opens the Timeline tab and focuses the answer box. `Request changes` (an outline button, since it destroys nothing) stays disabled. With no changes, the Diff tab leads with the job's next action above `No changes against the base`, so a waiting job's question is there too. The local factory parks every job at `waiting` after turn 1, so send the review while turn 1 runs.
- A steer during a running turn starts no new turn. A follow-up turn from `Request changes` needs the `continue` or `send_back` route (a turn that ended on a job not waiting), which the local factory does not reach.
- Drafts are keyed by job and base. A new attempt has a new base and starts with none.
- To see modified files with several hunks and word marks, give the job a base with files. A scratch workspace keeps its `HEAD` as the next attempt's base. Write the base files into attempt 1's workspace and `git commit` them there, stop the job, `Retry job`, and write the changed files into attempt 2's workspace once `attempts.base_sha` is set for `n = 2`. Attempt 2's `base_sha` is then your commit.
- The toolbar and the tree stick under the page's sticky header. The job page sets `--review-top` and `--review-bottom` to its header and footer heights. A host that scrolls inside its own box, such as the side panel, leaves them at 0.
