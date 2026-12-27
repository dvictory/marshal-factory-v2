---
name: verify
description: Start a disposable local Software Factory (Postgres in Docker, the queue worker with a fake sandbox and a recorded agent, and the Next.js dashboard), sign in as the owner, drive the dashboard in Playwright, and prove behavior from the page and the event log. Use after changing the dashboard, a server action, live feeds, auth, the turn pipeline, or projections, and before calling such a change done.
---

# Verify Software Factory

This skill proves a change in the running app, the way the owner uses it. Unit tests are not enough for a change that touches the dashboard, a stream, auth, or the turn pipeline.

Run the cheap proof first, from the repo root:

```sh
bun run typecheck && bun run lint && bun test
```

Then drive the app. Every path below is relative to the repo root.

## What runs locally

`up.sh` starts three things.

- Postgres 17 in a throwaway Docker container named `factory-verify-<run-id>`, labeled with this checkout's path. Before it starts one, `up.sh` removes the containers that earlier runs of this checkout left behind, and those of checkouts that no longer exist.
- The queue worker, `apps/workflows/src/dev/local.ts`. It registers the real `runTurn`, `reviveTurn`, `revivePr`, `openPr`, `advanceJob`, `runCommand`, `syncRepo`, `runChecks`, `connectLinear` and `buildWarmSnapshot`, which refuses locally because `LocalSandboxApi` takes no snapshots and the workspace is scratch. It also registers the ops tasks `smokeTurn`, `jobState`, `smokeAnswer`, `smokeControl`, `smokeTakeover` and `smokeCommand`, so the acceptance kit in `apps/workflows/scripts/acceptance/` can run with `--local`. Its `runTurn` takes the same retry policy as on a real host and honors a `crashAt` from `smokeTurn`, so a self-kill crash cell recovers locally. Sandboxes are `LocalSandboxApi` directories under `.verify/current/sandbox/`, shared by every task run. The agent is `FAKE_ACP_AGENT`, which replays `packages/testing/fixtures/acp/claude-0.110.1-turn.acp.jsonl`. No model is called and nothing costs money.
- `next start` for `apps/web`, built from the current tree.

The local factory differs from a deployed one in these ways:

- Nothing starts the minute tick, so a wake whose kick was lost waits for the next kick. `up.sh` starts Postgres with `max_connections=400`, because each task attempt is its own process with its own pool.
- Every turn replays the same recording, whatever the task, answer or steer says. Prove the pipeline, not the agent's work.
- The workspace is a scratch repo with no GitHub remote. `openPr` settles each PR request as `failed: scratch_workspace`, and the reactor turns that into a question. A job therefore ends turn 1 at `waiting`, with a `Question` item in the Inbox.
- `Retry job` on a job whose PR request already settled leaves it `failed`, waiting on `pr`, because the local `advanceJob` has no GitHub reader (`prReader` returns null in `apps/workflows/src/dev/local.ts`). A deployed factory settles that wait with one GitHub read. Retry is testable locally only on a job stopped before its PR request.
- Answering that question starts a follow-up turn that resumes the same session (`Resumed session …`).
- A steer reaches the driver (`control.delivered` and `control.received`), but the recording does not apply it. An interrupt ends the turn `interrupted` after the driver's 30 s cancel grace.
- PRs, CI, merges and reverts never happen, because there is no GitHub. The dashboard's own GitHub calls, and `syncRepo`'s, go to `FACTORY_LOCAL_GITHUB_API_URL`, a loopback port where `scripts/fake-github.ts` serves `FakeGitHub` while a check runs. No other workflow task uses it. `reconcile`, `connectLogin` and `configureWebhook` are not registered, so a run the dashboard queues for one ends `failed` in `task_runs` with `no task is named <task>`.
- Slack and Linear are never called. Account linking on `/settings/account` goes to `FACTORY_LOCAL_IDENTITY_URL`, a loopback port where `scripts/fake-identity.ts` serves `FakeIdentityProvider` while a check runs. `connectLinear` on the local worker calls `FACTORY_LOCAL_LINEAR_API_URL`, where `scripts/fake-linear.ts` serves `FakeLinear` while a check runs. The account-links check seeds the `source_connections` row. `slack.ts` saves it through `/setup/slack` and runs `connectSlack` in-process against `FakeSlack`, because `connectSlack` is not registered locally.
- A repository recipe's setup runs on this machine, as you, in the job's scratch checkout. The local workspace has no agent user, so there is no `runuser`, and the sandbox allows all egress. Give a check's recipe only commands that are harmless here, and no `system` packages or `runtimes`.
- The Diff and Files tabs read the local sandbox directories through the same Lens script, run with `bash` on this machine. The recorded agent edits nothing, so a check writes the edits it wants to see into `$FACTORY_LOCAL_SANDBOX_ROOT/workspace/<job key>/`.

Verify GitHub, the Lens on a real sandbox, and real agents on a deployed factory (see Production checks).

## Launch

```sh
.claude/skills/verify/scripts/up.sh
```

On macOS it starts the dashboard and the queue worker as `launchd` jobs (`dev.factory-verify.<run-id>.<name>`), not as children of the calling shell, because an agent host such as T3 Code kills every process its session started, `setsid` ones included. `down.sh` removes the jobs. It refuses to start while another run in this checkout is alive, because runs share `apps/web/.next`. Use a separate git worktree for a parallel run. It picks free ports, builds the driver bundle and the dashboard (about 20 s), applies migrations, and signs in. It is ready when it prints `verify: up`. On failure it names the log to read under `.verify/current/logs/`.

Options, as environment variables:

- `VERIFY_SKIP_WEB_BUILD=1` reuses the last `next build`. Use it only when nothing under `apps/web` or a package it imports changed.
- `FACTORY_LOCAL_AGENT_DELAY_MS` sets the replay delay per recorded frame (default 400). Raise it to keep a turn running long enough to act mid-turn.
- `VERIFY_SERVER_KEY=` (set but empty) starts the dashboard without an Anthropic server key, as `no-server-key.ts` needs.
- `FACTORY_LOCAL_FIXTURE` replays another recorded session from `packages/testing/fixtures/acp/`.

The run's settings live in `.verify/current/env`: `VERIFY_BASE_URL`, `DATABASE_URL`, the ports and the git commit it was built from.

## Doctor

```sh
.claude/skills/verify/scripts/doctor.sh
```

Read-only. Run it first whenever anything looks wrong. It checks that the container, both processes and the ports belong to this run, that `/api/health` reports the database ok, that the owner is bound to `octocat`, and it counts the task runs by state. A `WARN` line means the build is older than the working tree. Restart with `down.sh` and `up.sh` before you trust a result.

## Drive

Sign-in is already done. `up.sh` signs in as the GitHub user `octocat` (`FACTORY_OWNER_GITHUB_LOGIN`) through Better Auth with GitHub's responses faked in-process (`apps/web/src/test-sign-in.ts`). The session is a real row in the run's database, and `.verify/current/owner.json` holds the cookie as Playwright storage state. `sign-in.ts <file> hubot`, run with `.verify/current/env` loaded, tries a second GitHub user and exits 1 with `not_invited`; `sign-in.ts <file> hubot <token>` signs hubot in through an invite link, and `openDashboard(check, { as: "hubot" })` then drives as hubot. After `Sign out`, run `sign-in.ts .verify/current/owner.json` the same way to sign the owner back in.

Ready-made checks. Each exits 0 only when every assertion held, and prints its evidence folder. Apart from `setup.ts`, which needs a fresh run, `webhook-setup.ts`, which needs a run no GitHub delivery has reached yet, and `no-server-key.ts`, which needs a run without a server key, they run in any order on one factory: a check that touches shared state (hubot's seat, the workspace settings, the Slack and Linear connections, linked accounts, the owner's passkeys) clears it before it starts and again when it ends, with `scripts/fresh-state.ts`.

```sh
bun .claude/skills/verify/checks/new-job.ts    # composer → job page → live timeline → reload → turn ends → Home's Inbox link counts it → Inbox lists it; no repeated stream versions
bun .claude/skills/verify/checks/working-loader.ts  # needs FACTORY_LOCAL_AGENT_DELAY_MS=3000: the working header under the timeline ticks its clock on screen, holds still while the panel is hidden, and empties its persistent status region once a stop is pending
bun .claude/skills/verify/checks/auth-gate.ts  # signed out: pages redirect to /sign-in, streams and Lens answer 401, /api/health and the app icons are public
bun .claude/skills/verify/checks/review.ts     # turn running → files in the workspace → Diff tab tree → Viewed folds → two line comments survive a reload → J to the last file keeps it active → Review → Request changes stores one control.requested with the composed text → delivered
bun .claude/skills/verify/checks/takeover.ts   # question → take over → command → hand back → answer resumes the session → interrupt → stop → activity
bun .claude/skills/verify/checks/repositories.ts  # fake GitHub → add → disable → enable, one repo fact each → removal webhook disables, no fact → enable refused → /activity names the owner
bun .claude/skills/verify/checks/onboarding.ts    # fake GitHub with no recipe → add → onboarding job writing → Refresh files no second job → Stop → failed → job page Retry job → attempt 2 → writing
bun .claude/skills/verify/checks/no-server-key.ts # needs VERIFY_SERVER_KEY= : Claude reads Not connected → add a repo → its Claude job fails before a sandbox is made and says why → save a token → Retry runs on it
bun .claude/skills/verify/checks/recipe.ts        # fake GitHub with a recipe → add → recipe ok → broken edit → Refresh recipe → invalid, last good kept → push webhook → new recipe
bun .claude/skills/verify/checks/recipe-setup.ts  # recipe repos → job runs setup before turn 1 (marker in the sandbox) → failing setup fails the job with step and log → Inbox → rebuild-check
bun .claude/skills/verify/checks/recipe-checks.ts # recipe with checks + secret → turn ends → runChecks at the scratch head gets no secret, the failed check names it → Also available to recipe checks → second job's checks get it → Recipe checks panel, timeline row and board line, the printed value [redacted] → chk sandbox gone → rebuild-check
bun .claude/skills/verify/checks/secrets.ts       # save a secret on /repos (Set, never the value) → setup gets it → printed value is [redacted] → missing required secret fails setup → no table holds the value → recipe checks start off, turning them on warns first → delete → save, checks and delete facts name the secret, no event holds the value, /activity rows
bun .claude/skills/verify/checks/warm-snapshot.ts # recipe read records warm_files → none → seeded ready, building, failed, stale-base rows → Rebuild starts buildWarmSnapshot, which refuses locally
bun .claude/skills/verify/checks/setup.ts      # fresh run only: each setup step turns done from its row, the key backup button or the owner's first job; sidebar setup row goes away
bun .claude/skills/verify/checks/webhook-setup.ts  # no GitHub delivery yet: fake GitHub → /setup/github-app Webhook card waits calmly, no Tick Active step → Reset webhook asks first → signed push → working
bun .claude/skills/verify/checks/sign-in-helper.ts # signed out: no OAuth URL helper while the owner is bound → binding removed → Homepage and callback URLs with copy buttons → binding put back
bun .claude/skills/verify/checks/linear-setup.ts  # fake Linear → optional setup step → refused key fails with the reason → an outage ends in failed with the reason → Check again connects: one webhook, labels, default repo, key sealed → signed delivery 200, forged 401 → a refused new key waits as the candidate while the working key stays → step done
bun .claude/skills/verify/checks/members.ts    # owner invites hubot → hubot joins through the link → member rights and 404s → remove hands back and refuses → revoke → activity
bun .claude/skills/verify/checks/settings.ts   # save model and cap → row and one settings.changed → no-op and refused saves write nothing → New job preset → activity → member 404 → defaults put back
bun .claude/skills/verify/checks/repo-policy.ts  # add a repo → save autonomy, cap and default harness → row and one repo.policy_changed → no-op save → Require Bugbot review → a missing default branch is refused, develop is saved and its recipe read → a stale tab is refused, Reload keeps its edits over the current policy and saves → row and require_bugbot fact → New job preset → activity → member 404 and refused action → defaults put back, repo disabled
bun .claude/skills/verify/checks/account-links.ts # fake Slack and Linear → Connect on /account → linked → replay refused → wrong workspace → member links → signed-out start returns after sign-in
bun .claude/skills/verify/checks/passkey.ts    # virtual authenticator → add passkey on /account → sign out → passkey sign-in as octocat → remove → passkey refused
bun .claude/skills/verify/checks/spend.ts         # turn ends → end row shows its price → header and board card show model spend and ~$ compute, labeled Estimate → turn row keeps tokens → board and page agree → rebuild-check
bun .claude/skills/verify/checks/spend-page.ts    # turn ends → /spend totals count the stored turns → By harness, model and repository → empty custom range → This month → rebuild-check
bun .claude/skills/verify/checks/jobs-list.ts     # two jobs → /jobs newest first with spend → Stage and Source filters → custom range → row opens the job → claimed_at equals job.claimed → rebuild-check
bun .claude/skills/verify/checks/retention.ts     # job stopped → retention task archives it → /jobs Archived, not Failed → prune → not listed, summary page keeps spend → /spend and spendSummary unchanged → rebuild-check
bun .claude/skills/verify/checks/health.ts     # no readings → errors and owner fix links → delivery and stale, full readings → fresh readings → hubot sees the same, no fix links, no hook
bun .claude/skills/verify/checks/slack.ts      # /setup/slack: manifest → save credentials → connectSlack with the fake Slack → connected, checklist done → destination → signed /factory: composer, link prompt, 401 → /health lists the Slack deliveries
bun .claude/skills/verify/checks/palette.ts       # needs a job: cmd+k → recent jobs first → type a title → Enter opens the job → ? sheet → New job focuses the task box → ? in a field stays text, cmd+k still opens → theme action → 390 px
```

A check waits on visible rows, so its run time follows `FACTORY_LOCAL_AGENT_DELAY_MS`. At the default 400 ms a turn takes about 30 s.

## Seed

To fill a fresh run with varied state for design work, run:

```sh
.claude/skills/verify/scripts/seed.sh
```

It runs `repositories`, `new-job`, `jobs-list`, `takeover` and `spend-page` in that order, in about 2.5 minutes. The board then holds four `waiting` jobs with a question each, one `failed` job, and a disabled repository. Every turn has compute spend. Model spend stays $0.00, because local turns record `cost_usd` 0. A check that fails is skipped, its output goes to `.verify/current/logs/seed-<check>.log`, and the summary names it. Set `SEED_CHECKS="new-job takeover"` to run a different list.

Snapshot any page:

```sh
bun .claude/skills/verify/scripts/drive.ts /inbox inbox
```

For a new check, write a script under `.verify/current/` and import the helper by absolute path:

```ts
import { openDashboard } from "<repo>/.claude/skills/verify/scripts/drive";
const { page, capture, note, close } = await openDashboard("my-check");  // { as: "anonymous" } for signed out
await page.goto("/");                                                   // relative to VERIFY_BASE_URL
await page.getByRole("textbox", { name: "Task" }).fill("…");
await capture("after-fill", "main");                                    // .png and .aria.txt
note({ step: "filled" });                                               // proof.jsonl
await close();                                                          // writes trace.zip
```

Find elements by role and accessible name, as the feature files list them. Run `drive.ts` on the page to see the current ARIA tree before you guess a name. Job ids contain a colon, so build job URLs with `encodeURIComponent`.

Read the database through `db.sh`, which uses read-only transactions:

```sh
.claude/skills/verify/scripts/db.sh jobs
.claude/skills/verify/scripts/db.sh job <job-id>        # the projection row and every event in commit order
.claude/skills/verify/scripts/db.sh cursors <job-id>    # must print nothing
.claude/skills/verify/scripts/db.sh rebuild-check       # projections equal a replay of the log
.claude/skills/verify/scripts/db.sh sql "select …"        # a table, for reading
.claude/skills/verify/scripts/db.sh rows "select …"       # bare rows, for scripts
```

Start a local task directly with `(set -a; . .verify/current/env; bun --no-env-file apps/workflows/src/start.ts <task> '[…]')`. Read task runs in the `task_runs` table and in `.verify/current/logs/workflows.log`.

## Evidence

Every check invocation writes to its own folder, `.verify/runs/<run-id>/evidence/<check>/<HHMMSS>/`: screenshots, ARIA snapshots, `proof.jsonl`, `browser.log` (console, page errors, failed requests, HTTP 4xx and 5xx) and a Playwright `trace.zip` (`bunx playwright show-trace <file>`). Server logs are in `.verify/runs/<run-id>/logs/`. Report the evidence folder with the result.

A proof meets these standards:

- It takes the owner's path, through the page. It does not call `submitIntent`, insert rows, or start tasks the page would not start.
- It captures the action and the state after it, not only the final screen.
- It checks the event log as well as the page. A timeline row that has no stored event, a repeated stream version, or a `rebuild-check` difference fails the proof, even when the page looks right.
- An empty `browser.log` is part of the proof. Read it.
- A check that cannot run its path because the local service lacks the task reports that path as not verified. It never claims the path through a different one.

## Cleanup

```sh
.claude/skills/verify/scripts/down.sh
```

It stops the two process groups that `up.sh` started (by their stored ids, never by name), stops the detached drivers and agents whose command line names this run's sandbox directory, removes that directory and the run's Postgres container, deletes the session file, and keeps `.verify/runs/<run-id>/` with its evidence and logs. Run it after every run, failed ones too. `.verify/` is gitignored. Delete old runs by hand.

## Production checks

Run these only when the user asks. They use a deployed factory, real sandboxes, the real demo repo `ski043/marshal-factory-demo` and model spend. Never point `up.sh` or `db.sh` at a production `DATABASE_URL`.

- Workflow ops tasks in `apps/workflows/src/index.ts`. Each has a zod input schema next to its function in `apps/workflows/src/ops/`. On the host, start one with `bun apps/workflows/src/start.ts <task> '[{…}]'` as the `factory` user with the worker's environment ([deploy/README.md](../../../deploy/README.md) shows the command).
  - `smokeTurn` claims a dashboard job and dispatches its first turn. Its `crashAt` option kills the run at a named crash point (`apps/workflows/src/turn/crash.ts`). `auditTurn` compares that turn's sandbox log with its stored stream.
  - `jobState` reads a job's projection and offers. `smokeAnswer`, `smokeControl`, `smokeFollowUp`, `smokeRetry`, `smokeInbox`, `smokeTakeover` and `smokeCommand` act on a job as an operator.
- `apps/web/scripts/*-check.ts` (`activity`, `command`, `inbox`, `lens`, `retry`, `takeover`) run with `bun` against the production database. They need the variables that `apps/web/src/services.ts` reads, and print JSON lines.
- The signed-in dashboard on the deployed factory is the owner's own check. Do not automate a GitHub sign-in.

The step-by-step live checks recorded so far are in `docs/turn-contract.md` and `docs/archive/`.

## Feature map

`features/README.md` lists each user-facing feature with its entry points, the recipe, the observable end state, and what is verifiable locally. Read the matching file before you drive a feature. When a feature changes, update its file in the same change.
