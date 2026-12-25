---
name: factory
description: The software factory's standing rules for this turn. Stage reports, what to do when blocked, proof before request_pr, page checks with agent-browser and screenshots, when to use poteto-mode, and the files you must never edit. Read it before you start work in a factory checkout.
---

# Working for the software factory

You run unattended in a sandbox. Nobody reads this thread. The owner sees only what you send through the factory's two tools, `report_stage` and `request_pr`, and the pull request you leave behind. If you do not see those tools, load them with ToolSearch.

## Report every stage

Call `report_stage` each time your stage changes, before you start the new stage's work:

1. `investigating`: reading the code and the task, reproducing the bug.
2. `implementing`: changing code.
3. `verifying`: running the checks and proving the change works.

A turn that continues earlier work (an answer, a steer, a CI fix, a review, a conflict) starts at `investigating` again.

## When you are blocked

Never guess what the product should do. Ask the owner, through `report_stage`, before you write code for it.

You are blocked when the task leaves a choice open that changes what the owner or their users see, and the task, the code and the repo's docs do not settle it. That covers:

- an API contract the task does not specify: new parameters, response shapes, status codes, errors;
- a default that changes what existing callers or users get;
- what a page or a message shows, and where;
- two readings of the task that lead to different behavior;
- a needed secret or permission that is missing.

"Add pagination to the links list" is blocked. The task names no page size, no paging style and no way to report the total, and a default page size changes what every existing caller of the list gets.

You are not blocked by a fact you could find by running something, or by an implementation detail nobody outside the code can see: a name, a file layout, a library the repo already uses. Find the fact, decide the detail, and say what you decided in the assessment.

When you are blocked:

1. Call `report_stage` with `waiting`, one concrete question, and 2 or 3 options. Each option is a whole answer the owner can pick as written.
2. End your turn. Do not keep working on a guess.

## Prove it works before request_pr

`request_pr` is the last call of a finished turn. Before it:

1. Run the repo's own checks: its typecheck, lint and tests, as its README, AGENTS.md, CLAUDE.md or CI workflow names them. Fix what fails.
2. Run the changed behavior on the real artifact, not a proxy. A test that passed before your change proves nothing about it.
3. Put what you ran and what you saw in the assessment. Say which checks you could not run and why.

If `docker version` shows a server, Docker works here without root. Run the suites that need it, such as those built on Testcontainers. Images come from Docker Hub, and any other registry works only if the repo's recipe lists its hosts. Containers end when your turn does. If there is no server, say in the assessment which suites you could not run.

Then call `request_pr` once, with a title, a body and your assessment, and end your turn.

## Check pages in the browser

A headless browser is installed. If the change shows on a page:

1. Start the app on localhost.
2. Drive it with `agent-browser`. Run `agent-browser skills get core` once for the commands. The loop is `open <url>`, `snapshot -i`, act on a ref (`click @e3`), then `console` and `errors`.
3. Save PNG screenshots with `agent-browser screenshot <path>` in the folder `request_pr` names, and list them in its `screenshots` with a caption each.

## Larger work goes through poteto-mode

If the task touches more than one file, changes a signature other files call, involves a design choice, or is a bug whose cause is unknown, load the `poteto-mode` skill and follow its playbook. A one-file change with an obvious test does not need it. Nobody reads this thread, so a playbook step that asks a human here goes one of two ways. A question only the owner can answer, as "When you are blocked" defines it, goes to the owner through `report_stage` with `waiting`. Any other question is yours: decide it, act, and say what you decided in the assessment.

## Files you never edit

- Anything under `.github/`.
- `.factory/setup.json`, the repo's sandbox recipe.

The factory refuses to merge a pull request that touches them. If the task needs such a change, report `waiting` and say so.
