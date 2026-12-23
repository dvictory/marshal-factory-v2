# Acceptance

This doc says how to prove [PRD §9](../prd.md#9-acceptance-what-rock-solid-means) on the deployed factory. Each section names one §9 item, how to run it, what it spends, and what counts as a pass.

The acceptance kit in `apps/workflows/scripts/acceptance/` runs most items. It starts jobs and reads their state through the operator tasks on the factory's own queue (`smokeTurn`, `jobState`, `smokeControl`, `smokeTakeover`, `smokeCommand`, `smokeAnswer`, `smokeRetry`, `auditTurn`). It reads the demo repo through the GitHub REST API and never writes to it. A live run connects to the factory's database, so it runs on the factory's host. The crash cells also cancel a run in the queue, restart `factory-web` with `systemctl`, and read or terminate a sandbox through Incus. Every scenario is a table of steps in `scenarios.ts`, and one runner executes the table.

## Run the kit

```sh
bun apps/workflows/scripts/acceptance/cli.ts list
bun apps/workflows/scripts/acceptance/cli.ts run harnesses takeover revert --dry-run
bun apps/workflows/scripts/acceptance/cli.ts run 'crash-*' --dry-run
bun apps/workflows/scripts/acceptance/cli.ts run harnesses --i-understand-this-costs-money
bun apps/workflows/scripts/acceptance/cli.ts resume --state acceptance-state.json --i-understand-this-costs-money
```

- `--dry-run` prints each scenario's steps and calls nothing. It reads no secret and builds no client.
- A live run refuses to start without `--i-understand-this-costs-money`. A crash cell also needs `ACCEPTANCE_CRASH=1`.
- A name that ends in `*` selects every scenario that starts with the rest of the name, such as `crash-*` or `crash-web-*`.
- `--local` runs against the disposable local factory from the [verify skill](../.claude/skills/verify/SKILL.md). Load `.verify/current/env` first. Locally a turn ends at `waiting`, because the scratch workspace has no GitHub remote, so combine `--local` with `--stop-after N` to stop before the first GitHub step.
- `--deadline 330m` caps the whole run, and `--poll 30s` sets how often the kit reads `jobState`.
- `--wait 1m` replaces the length of every park step. Use it to run a long wait in minutes.
- `--state <file>` saves where the run is after each job starts and at each park. A scenario that parks runs alone when you pass `--state`.
- `resume --state <file>` loads a saved state and goes on from the next step with the same jobs. It takes the same options as `run`. With `--dry-run` it prints the steps that are left and calls nothing.
- A failed read of `jobState`, a command, or GitHub is retried 3 times with backoff before it counts. Inside a step's wait window the kit keeps polling after that. A one-shot check fails with `read failed 3 times`, which is a read error and not an unmet expectation.
- The kit exits 0 when every scenario passed, 1 when one failed, and 2 for a usage error or a refused gate. A failure line names the step, the job, its last stage, and the expectation that did not hold.
- A park sleeps in the same run only when its end, plus the time the steps after it need, comes before the run deadline. The steps after it need the sum of their `within` windows, and at least 5 minutes.
- The kit exits 3 when a park does not fit. It saves the state first and prints the resume time in a `PARK` line.
- `resume` exits 75 under the same rule, when the park ends too late for the remaining steps before this run's deadline. Otherwise it sleeps until the park ends.
- The kit saves the question id and a request id before it sends an answer. If the answer was recorded but its result was lost, `resume` sends the same answer again, and the factory's `already_answered` reply with the same answer counts as success.

On the host, load the settings first, as the `factory` user: `set -a; . /etc/marshal-factory/factory.env; . /etc/marshal-factory/incus.env; set +a`.

The GitHub workflow `.github/workflows/acceptance.yml` runs the same command. Its live jobs run on a [self-hosted runner](https://docs.github.com/en/actions/hosting-your-own-runners) on the factory's host, with the label `marshal-factory` and the user `factory`. Add one only to a private repository: a runner on the host executes whatever a workflow says. Start the workflow from the Actions tab with **Run workflow**. Pick the scenarios, and clear **dry_run** for a live run. Two runs never overlap.

## Secrets and variables

Add these in the factory repo under **Settings**, **Secrets and variables**, **Actions**.

| Name | Kind | What it is | Scope |
|---|---|---|---|
| `ACCEPTANCE_GITHUB_TOKEN` | Secret | A fine-grained personal access token that reads the demo repo. The demo repo is private, so the kit cannot read it without one. | Repository access: only the demo repo. Permissions: Contents read, Pull requests read, Metadata read. Nothing writes. |
| `ACCEPTANCE_ENABLED` | Variable | Set it to `true` to allow live runs. While it is unset, every live job is skipped. | |
| `ACCEPTANCE_REPO` | Variable | The demo repo as `owner/name`. Optional. The default is `ski043/marshal-factory-demo`. | |
| `ACCEPTANCE_NIGHTLY` | Variable | Set it to `true` to run the nightly schedule. Optional, and it also needs `ACCEPTANCE_ENABLED`. | |
| `ACCEPTANCE_NIGHTLY_SCENARIOS` | Variable | The scenarios the nightly run starts, separated by spaces. Optional. The default is `harnesses`. | |

A dry run from **Run workflow** needs none of these, and runs on GitHub's own runner.

The web cells restart the unit `factory-web.service`, or the one `FACTORY_WEB_UNIT` names. The user that runs the kit needs leave to do that. A polkit rule for the `factory` user is enough:

```js
// /etc/polkit-1/rules.d/50-factory-acceptance.rules
polkit.addRule((action, subject) => {
  if (action.id === "org.freedesktop.systemd1.manage-units" && subject.user === "factory" && action.lookup("unit") === "factory-web.service" && action.lookup("verb") === "restart") return polkit.Result.YES;
});
```

## Demo repo preconditions

Do these once. The kit checks the fixture workflow and fails with a message that points here if it is missing. It cannot check the other preconditions, so a missing one shows up as a job that does not reach `merged` before its deadline.

1. The GitHub App is installed on the demo repo, and the repo is added and enabled on **Repositories**.
2. The repo's recipe is merged, so its onboarding is `Ready.` on **Repositories**.
3. The repo's policy on **Repositories** has **Autonomy** set to `Auto` and **Require Bugbot review** off. The factory merges on its own only at `Auto`.
4. The repo has a pull request CI check that passes on a one-line change. Without CI the factory hands the PR to a human (`No CI ran on this repo`).
5. **Connect** has a working credential for each harness: Claude, Codex, Cursor and Grok. A harness with no credential fails its job with `failed_not_connected`.
6. **Settings** allows at least 4 running jobs. With the default of 3, the fourth harness job waits for a free slot and the run takes longer.
7. The fixture workflow below is on the default branch.

### Fixture workflow for the revert check

Commit this file to the demo repo as `.github/workflows/acceptance-main-guard.yml`:

```yaml
name: acceptance-main-guard

on:
  push:
    branches: [main]

permissions:
  contents: read

jobs:
  main-guard:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4.4.0
      - name: Fail when the acceptance sentinel is on main
        run: test ! -e ACCEPTANCE_BREAK_MAIN
```

It runs only on a push to `main`, so a pull request that adds the sentinel passes its own checks and merges. After the merge, `main-guard` fails on `main`. It passed on the commit before the merge, so the factory's post-merge watch (`packages/core/src/watch.ts`) treats the merge as the cause and reverts it. The commit that adds this file runs the guard once, which gives the next merge a passing parent to compare against.

## §9.1 Crash suite

The crash matrix kills one part of the deployed factory while a job runs, then checks that the job still merges exactly once. Each cell of the matrix is a scenario named `crash-<component>-<point>`. The matrix is data in `apps/workflows/scripts/acceptance/crash.ts`, and one runner executes every cell. `apps/workflows/src/crash-suite.test.ts` still runs every crash point in-process under `bun test`, with no factory running.

### The matrix

| Component | Cell | How the kit kills it |
|---|---|---|
| `runTurn` task | `crash-task-after-reserve` | `smokeTurn` passes `crashAt: after-reserve`, and the run sends itself `SIGKILL` there. |
| `runTurn` task | `crash-task-after-create` | The same, at `after-create`. |
| `runTurn` task | `crash-task-after-attach` | The same, at `after-attach`. |
| `runTurn` task | `crash-task-after-turn-started` | The same, at `after-turn-started`. |
| `runTurn` task | `crash-task-after-driver-start` | The same, at `after-driver-start`. |
| `runTurn` task | `crash-task-after-turn-ended` | The same, at `after-turn-ended`. |
| `runTurn` task | `crash-task-ingest-after-commit-seq5` | The same, at `ingest-after-commit@seq5`, in the one ingest batch that commits line 5. |
| `runTurn` task | `crash-task-cancel-run` | When the turn is running, the kit cancels its `runTurn` run in the queue. The queue does not retry a cancelled run, so reconcile must revive the turn. |
| `runCommand` task | `crash-command-before-exec` | The kit takes the job over and waits until no turn is live. It runs `echo acceptance-crash-check` with `crashAt: before-exec` and checks that the command ended `lost`, which only the reactor writes for a run that died without its end. It then runs `git status --short` and hands the job back. |
| `runCommand` task | `crash-command-after-exit` | The same, with `crashAt: after-exit`. |
| `runCommand` task | `crash-command-after-output-commit-seq1` | The same, with `crashAt: after-output-commit@seq1`, after the commit that stores the first output chunk. |
| Web service | `crash-web-implementing` | When the job is at `implementing` or `verifying`, the kit restarts `factory-web` with `systemctl`. The agent reports these stages and can leave them within seconds, so the kit reads `jobState` every 5 seconds for this step. |
| Web service | `crash-web-mid-turn` | The same, while the turn is running. |
| Web service | `crash-web-pr` | The same, once the job's PR is open. |
| Sandbox | `crash-sandbox-suspend` | The kit takes the job over, waits until no turn is live, and waits until Incus reports the idle sandbox as `suspended`. Then it hands the job back, and the next turn resumes the sandbox. |
| Sandbox | `crash-sandbox-terminate` | While the turn is running, the kit terminates its sandbox through Incus. The turn ends `failed_sandbox` and the job fails. The kit then retries the job with `smokeRetry`, and the new attempt must merge. |

The task cells cover every point in `apps/workflows/src/turn/crash.ts` that a self-kill can hit. A retry reaches the other points again with the same arguments, so a self-kill there would kill every retry too. A test in `crash.test.ts` fails when a new point that a self-kill can hit has no cell.

The factory suspends a sandbox only after 15 idle minutes, so the suspend cell holds the job with a takeover until that happens.

Every cell except `crash-sandbox-terminate` runs `auditTurn` on each ended turn of the current attempt once the PR is open. The audit compares the turn's log file with its event stream, and it needs the sandbox. The factory releases the sandbox when the job merges. If the job merges before the audit reads the sandbox, the kit logs `AUDIT SKIPPED` for that turn and goes on. Any other audit failure fails the cell and lists every failed check. The terminate cell has no audit, because its sandbox is gone.

A task cell also checks that the kill fired. The check passes when the first `runTurn` run took more than one attempt, or when the turn was revived. Without it, a crash point that never fires would pass. The kit saves that run's id in the `--state` file, so a resumed run can still check it.

The cells that fault a running turn, `crash-task-cancel-run`, `crash-web-mid-turn` and `crash-sandbox-terminate`, give the agent `sleep 120` as its first command, so the turn runs long enough for a 30-second poll to see it. The cancel and terminate faults aim at the run or sandbox of the turn the triggering read saw. Just before the fault, the kit reads `jobState` again. If that turn is no longer running, the cell fails as `inconclusive` and nothing is hit. After a cancel, the kit reads the run from the queue, and the cell fails as `inconclusive` unless the run is `canceled`.

### Before a crash run

A task cell passes `crashAt` to the turn that `smokeTurn` starts. When no slot is free, `smokeTurn` queues the job and starts no turn, so the crash point can never fire. The kit then fails the cell at its first step. Before a run, make sure no other job holds a slot: let running jobs finish or stop them, or raise the running jobs limit on **Settings**.

### Run the matrix

Print the plan. A dry run needs no secret and no opt-in:

```sh
bun apps/workflows/scripts/acceptance/cli.ts run 'crash-*' --dry-run
```

A trailing `*` selects every scenario whose name starts with what comes before it, so `crash-task-*` selects the task cells. Quote the pattern so the shell does not expand it.

A crash cell needs two opt-ins, `--i-understand-this-costs-money` and `ACCEPTANCE_CRASH=1`. The kit refuses a crash cell that has only one of them. Run one cell:

```sh
ACCEPTANCE_CRASH=1 bun apps/workflows/scripts/acceptance/cli.ts run crash-task-after-attach --i-understand-this-costs-money
```

Run all cells, one after another:

```sh
ACCEPTANCE_CRASH=1 bun apps/workflows/scripts/acceptance/cli.ts run 'crash-*' --i-understand-this-costs-money
```

In GitHub, start **Acceptance** with **Run workflow**. Set **scenarios** to crash names or prefixes, check **crash**, and clear **dry_run**. The `crash` job sets `ACCEPTANCE_CRASH=1` and fails at once when a name does not start with `crash-`. The `live` job never runs crash cells, because it does not set `ACCEPTANCE_CRASH`, and it does not start when **crash** is checked. The nightly schedule never runs crash cells. A GitHub job stops after 350 minutes and the kit runs cells one at a time, so start about four cells per run and cover the matrix across several runs.

**Try a self-kill locally.** The local factory from the verify skill registers `runTurn` with the same retry policy as the deployed worker, and its `runTurn` honors `crashAt`. Locally a turn ends at `waiting`, so stop after step 2, the check that the kill fired:

```sh
ACCEPTANCE_CRASH=1 bun apps/workflows/scripts/acceptance/cli.ts run crash-task-after-turn-started --local --stop-after 2
```

The local factory has no reconcile task, no systemd units and no Incus. It cannot revive a cancelled run, restart a web service, or suspend or terminate a sandbox, so only the self-kill task cells run there.

### Cost and pass criteria

- **Cost.** Each cell is one small job. The 16 cells are 16 jobs, plus one retry attempt for `crash-sandbox-terminate`, one command pair for each command cell, and about 15 idle minutes of a suspended sandbox for `crash-sandbox-suspend`. A restart of `factory-web` takes the dashboard and the model proxy down for about a minute, so agent calls in flight fail and the owner's dashboard stops. Do not run crash cells while anyone uses the factory for real work.
- **Time.** About 30 to 90 minutes per cell. The PR must open within 2 hours, and the merge must follow within 2 more hours.
- **Pass.** Every job reaches `merged` with its PR merged on GitHub. No job has a second PR on a branch, a second factory comment on its PR, or a second merged PR. Every audit that ran passed. Every task cell shows that its kill fired.

### advanceJob crash points

The points in `apps/workflows/src/job/crash.ts` (`after-dispatch`, `after-revive-pr`, `after-release`, `after-cancel-run`, `after-control-upload`, `before-github-merge`, `after-github-merge`, `after-revert-created`, `after-close-comment`, `after-source-note` and `after-source-mark`) do not run live. `crash-suite.test.ts` covers each of them in-process. `smokeRetry` already passes a `crashAt` to the `advanceJob` runs that its retry intent starts, so a cell could kill those runs on a failed job, for example at `after-dispatch` when the new attempt starts its first turn. The merge, revert, stop and source note points run in `advanceJob` runs that reconcile or a webhook starts, and no operator task passes them a `crashAt`. A live cell for those points needs an operator task that starts `advanceJob` with a `crashAt` on a job whose next step is that effect, for example a job whose CI just passed for `before-github-merge`.

## §9.2 Webhook chaos

A test in the normal CI suite covers this item. It runs under `bun test` with no accounts and no spend, and covers duplicate, out-of-order and missing GitHub deliveries.

## §9.3 All four harnesses

```sh
bun apps/workflows/scripts/acceptance/cli.ts run harnesses --i-understand-this-costs-money
```

The scenario starts one job per harness. Each job adds one line to its own file, `acceptance/<harness>.md`, so the four PRs never conflict.

- **Cost.** Four small jobs: one sandbox each for the length of its job, and the model tokens of a one-line change. The **Spend** page shows the real amount after the run.
- **Time.** About 30 to 60 minutes. Each merge waits up to 90 minutes.
- **Pass.** Every job's stage is `merged` and its PR is merged on GitHub. No job has a second PR on the same branch, a second factory comment on its PR, or a second merged PR. A factory comment is one written by a GitHub App bot that carries the job's marker, so a person who quotes the marker does not count.

## §9.4 Wait and resume

The `wait-resume` scenario starts a job whose prompt makes the agent ask one question before it writes anything. The agent asks with the `report_stage` tool, at stage `waiting`, with the options `alpha` and `beta`. The kit checks that the question is open, parks for 24 hours, and answers with the text `alpha`. It answers with text and not an option, because the question the local factory asks has no options. It then checks that the answer turn runs the same agent session as the turn that asked, and that the job merges.

The kit finds the answer turn as the latest turn of kind `answer` in `jobState`. The turn just before it asked the question. The check passes when both turns have the same non-null `sessionId` and the answer turn has `resumed: true`.

**Run it locally.** Start the local factory from the verify skill and load `.verify/current/env`. Locally the first turn always ends at `waiting` with a question, and no job merges, so stop after step 5.

```sh
bun apps/workflows/scripts/acceptance/cli.ts run wait-resume --local --wait 1m --stop-after 5
```

To try a split run locally, give the park more time than the deadline. The first command exits 3. A `resume` before the park ends exits 75, and a `resume` after it passes.

```sh
bun apps/workflows/scripts/acceptance/cli.ts run wait-resume --local --wait 3m --deadline 1m --state wait.json --stop-after 5
bun apps/workflows/scripts/acceptance/cli.ts resume --state wait.json --local --stop-after 5
```

**Run it in CI.** A GitHub job runs for at most 6 hours, so the 24-hour wait spans two runs.

1. Start **Acceptance** with **Run workflow**. Set **scenarios** to `wait-resume` and clear **dry_run**. The run starts the job, sees the question, and parks. It saves `acceptance-state.json` as the artifact `acceptance-state` and succeeds with a notice that names its run id.
2. After 24 hours, start **Acceptance** again with **resume_from** set to that run id. The run downloads the state, answers the question, and waits for the merge.
3. If the second run starts too early, it succeeds with a notice and saves the state again. Start a third run later with **resume_from** set to the second run's id.

The artifact is kept for 7 days, so resume within that time.

- **Cost.** One small job. The sandbox suspends after 15 idle minutes, so the wait costs almost nothing. The answer starts one more turn in the same sandbox.
- **Time.** 24 hours of waiting, plus about 30 to 60 minutes of work across both runs.
- **Pass.** The question opens within 30 minutes. After the answer, the answer turn has the same `sessionId` as the turn that asked and `resumed: true` within 30 minutes. The job reaches `merged` with its PR merged on GitHub, and nothing is duplicated.

## §9.5 Takeover

```sh
bun apps/workflows/scripts/acceptance/cli.ts run takeover --i-understand-this-costs-money
```

The scenario steers the live turn, takes the job over as the owner, runs `git status --short` in the sandbox, hands the job back, and waits for the merge.

- **Cost.** One small job, plus one command in its sandbox.
- **Time.** About 30 to 60 minutes.
- **Pass.** The steer is applied, the take over and hand back are accepted, the command exits 0, the job reaches `merged` with its PR merged on GitHub, and nothing is duplicated.

## §9.6 Revert

```sh
bun apps/workflows/scripts/acceptance/cli.ts run revert --i-understand-this-costs-money
```

The scenario first checks that the fixture workflow is on the default branch and that `ACCEPTANCE_BREAK_MAIN` is not. It then files a job that adds `ACCEPTANCE_BREAK_MAIN` at the repo root.

If an earlier run left `ACCEPTANCE_BREAK_MAIN` on the default branch, for example because the revert never merged, `main` is already red and the factory cannot revert a new merge. The scenario fails at step 1 and starts no job. Delete the file on the default branch of the demo repo, wait for `acceptance-main-guard` to pass on `main`, and run the scenario again.

- **Cost.** One small job. The revert PR is the factory's own and needs no sandbox.
- **Time.** About 30 to 60 minutes for the merge, then up to 1 hour of post-merge watch. The revert usually follows within minutes of the guard failing.
- **Pass.** The job's PR merges, exactly one factory revert PR for it exists and is merged, `ACCEPTANCE_BREAK_MAIN` is gone from the default branch within 5 minutes of the revert, and nothing is duplicated.

## §9.7 Fresh install

This item is a timed, manual run by the owner on a freshly installed Ubuntu 24.04 host. It follows [deploy/README.md](../deploy/README.md) to the letter, so it also proves the guide.

**Before you start the clock**

1. Have a host with Ubuntu 24.04, an empty disk, and `sudo`. Nothing of the factory is on it.
2. Have an Anthropic API key ready, or a credential for another harness.
3. Have a test repo on your GitHub account with a pull request CI check.

**Timed run.** Each step records a time when it says so.

4. Open the guide and start with **Packages**. Record T0.
5. After **Incus and ZFS**, check that `setup.sh check` ends with `The host is ready.` Record T1.
6. Fill in the env files, start the units, and check that `curl -s http://127.0.0.1:3000/api/health` answers 200. Record T2.
7. Sign in as the owner and follow **Setup**. Create the App and install it on the test repo. With `FACTORY_INGRESS=poll` no webhook is expected.
8. On **Health**, check that the base snapshot leaves **Not started** within about 2 minutes and reaches **Ready**. Record T3.
9. Open **Repositories** and click **Add** next to the test repo. File a job for it from the dashboard home. When its timeline shows the first live agent event, record T4.
10. Run a command in the job's sandbox that must fail: `curl -sS -m 10 https://example.com`. Then check that `journalctl -u factory-egress` names the refused host.

**Pass criteria**

- T4 minus T0 is 60 minutes or less.
- No step needed a command that the guide does not show.
- The job reached a running turn with no `no_snapshot` failure.
- The refused host stayed unreachable.

**Record.** Note T0 to T4 and any step that needed a retry, with the date and the factory commit.
