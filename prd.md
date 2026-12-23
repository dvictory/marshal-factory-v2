# Software Factory V2: Product Requirements

Status: living product spec. Everything in §4–§7 is built; the §9 acceptance runs are next · Owner: Jan · Last updated: 2026-12-13

Companion documents:

- [docs/architecture.md](docs/architecture.md): how the system is built: components, data model, job lifecycle, the sandbox driver, security.
- [docs/tech-stack.md](docs/tech-stack.md): the libraries and services that are installed, and why each one.
- [docs/turn-contract.md](docs/turn-contract.md): the live turn protocol between the Workflow, the driver and the agent.
- [docs/archive/](docs/archive/README.md): history. The phase contracts, the V1 port map and the spikes.

---

## 1. Problem

Developers who already use coding agents every day want those agents working on their backlog in the background. They want to come back to finished pull requests, not babysit terminal sessions. Today that means one of two bad options:

1. **Run agents locally.** Parallel sessions compete for one laptop. The laptop has to stay awake, and when it sleeps or crashes, the work is lost.
2. **Glue cloud tools together.** V1 of this factory needed Linear, Neon, a Mac runner, Modal, Vercel and GitHub, each with its own account, secrets and failure modes. It worked, but few viewers could set it up, and it was fragile wherever two of those tools met.

On top of both, when an agent gets stuck there is no good way to look at what it did, steer it and let it finish. You either read raw logs or start over.

**V2 solves this:** one deployment on one machine you own. It takes tickets from where teams already file them, works each one in an isolated sandbox with the agent of your choice, survives crashes without losing work, and lets anyone on the team step in from the browser at any point.

## 2. Who it is for

- **Solo builders and technical founders.** They want a background team of agents on their own repos and their own hardware.
- **Small product teams (2–10 people).** They share one factory: anyone can file work, answer the agent's questions, review and take over.
- **AI builders.** They have outgrown local agent loops because of timeouts, cold starts and lost runs.

The deployment model is **one factory per team**. Each team installs its own copy on an Ubuntu host. This is not a hosted multi-tenant SaaS.

## 3. Goals and success metrics

| Goal | Metric | Target |
|---|---|---|
| Easy to stand up | Time from a fresh Ubuntu host to the first job running on your own repo | ≤ 60 minutes, following one guide |
| Rock-solid runs | Jobs lost or duplicated when a Workflow task, sandbox or Web Service is killed in the middle of a turn | 0. Proven by a crash test suite (section 9) |
| Useful output | Share of jobs on the demo repo that end in a merged PR with no human code edits | ≥ 70% |
| Fast feedback | Time from a ticket being labeled to the first live event in the dashboard | ≤ 30 s with a warm image |
| Easy to step in | Clicks from a job card to steering the agent | ≤ 2 |
| Cheap while idle | Compute cost of a job waiting for a human | $0 CPU/memory (sandbox suspended), only snapshot storage |
| Clear cost | Every job shows its compute and model spend | 100% of jobs on harnesses that report usage |

Metrics are a filter: a feature request that moves none of these waits.

## 4. Scope

### 4.1 In scope (V2)

**Platform**

- Everything runs on one Ubuntu host: the dashboard and the task worker under systemd, Postgres 17, and Incus sandboxes on ZFS. No cloud service and no public ingress are needed. [deploy/README.md](deploy/README.md) installs it.

**Sources.** Each one turns an incoming request into a job.

- **Dashboard form:** title, description, images, repo, harness, model.
- **GitHub issues:** add the `factory` label. Questions and status go back as issue comments.
- **Linear:** add the `factory` label to an unstarted issue. Status, comments and state moves go back to Linear, as in V1.
- **Slack:** `/factory`, the "Send to factory" message shortcut, notifications with action buttons, and answering from Slack.

**Harnesses.** These are the coding agents.

- Claude Code, Codex, Cursor and Grok Build, all behind one adapter built on the Agent Client Protocol (ACP).
- Choose per job: ticket label beats repo default, which beats workspace default (V1's override order).
- Each provider can authenticate with an **API key** or a **subscription login**:
  - Claude: paste a `claude setup-token` token.
  - Codex and Grok: device code.
  - Cursor: a sign-in link the dashboard shows, opened in the owner's browser.

**Pipeline**

- Stages carried over from V1: `queued → triage → investigating → implementing → verifying → pr`, plus `waiting`, `merged` and `failed`.
- The CI-fix loop: when checks fail on the PR, the factory hands the logs back to the agent.
- The conflict loop: when main moves and the PR conflicts, the agent merges main and fixes it.
- Review feedback ("Request changes" in the dashboard, Slack or a GitHub review) goes back to the agent.
- Retry after failure on a fresh attempt branch (`factory/<KEY>-a2`), with an optional note from whoever retries.

**Merging**

- Per-repo autonomy: `Off`, `Trial` and `Merge when confident`. The default is **Merge when confident**.
- V1's hard limits apply regardless of the agent's confidence: green checks at the PR head, no conflicts, required reviews present (Bugbot optional), checks verified at the head commit.
- After every merge the factory makes, it watches main and **reverts the merge automatically** if main turns red.

**Sandboxes**

- One sandbox per job, an Incus container or a KVM virtual machine, started from the repo's warm snapshot.
- Outbound network limited to an allowlist.
- The sandbox suspends while it waits and is deleted when the job ends, except a failed attempt's, which is kept three days. A sweeper removes any sandbox no job owns.

**Repo onboarding**

- Add a repo from the GitHub App installation.
- If the repo has no `.factory/setup.json`, an agent writes the recipe and opens a PR with it (V1 behavior).
- Required secrets are collected in the dashboard. A warm snapshot is built and rebuilt whenever the recipe or a lockfile changes.

**Dashboard**

- Jobs board and list, job detail with a live timeline and stage history, and agents, models and spend.
- Inbox for everything that needs a human: questions, PRs to review, failures, failed reverts.
- Repositories, Settings, Members, and provider Connections.

**Takeover.** Dashboard only, with no terminal in V2.

- Live agent timeline: plans, tool calls, file edits, test results.
- **Steer:** send a message. The agent stops its current turn and continues with the message, in the same session.
- **Interrupt.**
- **Take over / Hand back:** while taken over, the factory stops moving the job forward on its own (no auto-merge, and no automatic CI-fix, conflict or review turns). A stop, a merge or close on GitHub, and a running turn's PR still go through. One person drives at a time, and everyone else watches. A take over waits for a merge already under way.
- **Diff** tab (`git diff` against the base, read when the tab opens and on Refresh) as a review: mark files viewed, comment on lines, and send the comments with a summary as one **Request changes** steer, or **Merge** when the merge is offered, **Files** tab (tree and viewer), and a **Command** box (run one command as the agent's user, see its output stream). Sandbox text is shown as untrusted, with control characters marked and secrets redacted.

**Team and auth**

- Better Auth with GitHub OAuth and passkeys.
- Roles: **owner** and **member**. The deployer names the owner's GitHub login at deploy (`FACTORY_OWNER_GITHUB_LOGIN`). That account's first sign-in binds the owner to its GitHub id, so a different account that later takes over the login is refused. The owner invites members.
- An activity log records who filed, answered, steered, took over, ran a command, merged or retried, and each change the owner makes on the Settings page.

**Notifications**

- Slack messages (DM or channel), edited in place once resolved, as in V1.
- In-app inbox badge.

**Observability**

- Per-job event log in Postgres.
- Each service's JSON logs in the systemd journal.
- A health page showing source webhooks, provider connections, the sandbox quota and the last sweeper run.

### 4.2 Out of scope (V2 non-goals)

- **A browser terminal or real interactive TUI takeover.** This is explicitly a later experiment. The architecture keeps room for it ([architecture §11](docs/architecture.md#11-future-the-terminal)).
- **Preview URLs for apps the agent starts.** Sandboxes accept no inbound connections.
- T3 Code, Herdr or any other desktop agent environment in the runtime path.
- A hosted multi-tenant service, billing or organizations beyond one team.
- GitLab, Bitbucket, or repos whose default branch isn't `main` (configurable later).
- Claude Managed Agents. The agents run in the factory's own sandboxes.
- More than one sandbox host. The queue allows several workers, but the sandboxes live on one Incus server.
- Spend caps that stop a run. Spend is shown, never enforced (same as V1).
- Mobile app. The dashboard is responsive, and that's enough.

## 5. Core user flows

### 5.1 Deploy and set up (owner)

1. Follow the install guide on the host. The installer generates the factory's encryption and session secrets. The owner fills in the GitHub OAuth client id and secret, their GitHub login, the dashboard's URL and an optional Anthropic API key. The factory's GitHub App is private, so it can't serve as the sign-in app for invited members.
2. Open the dashboard and sign in with GitHub as the owner login set at deploy. Add a passkey.
3. The setup checklist walks through:
   - creating the GitHub App (manifest flow, one click)
   - connecting at least one provider (API key or subscription login)
   - optionally Linear (API key and webhook, created automatically) and Slack (app manifest provided)
4. **Add repository** shows the repos the GitHub App can reach. Picking one starts onboarding: recipe PR if needed, secrets prompt, warm snapshot. The repo turns **Ready**.

### 5.2 A job, start to finish

1. Someone files a job by labeling a GitHub issue or Linear issue, using the dashboard form, or `/factory` in Slack.
2. Within seconds the job appears on the board as `queued`, and the source gets a "picked up" comment.
3. The pipeline creates the job's sandbox from the warm snapshot and starts the chosen harness with the factory playbook.
4. The agent reports each stage. The card moves through the stages, and the timeline streams every step.
5. The agent opens a PR through the factory, which pushes and opens it, so the agent never holds GitHub write access.
6. If CI fails, the logs go back to the agent and it fixes the failure. The same happens when the PR conflicts with main.
7. **Merge when confident:** if the agent is confident and the hard limits pass, the factory merges, then watches main and reverts if it turns red. Otherwise the PR lands in the Inbox for review.
8. On merge, the source item moves to Done, the sandbox is deleted, and the job is archived after a grace period.

### 5.3 The agent needs a decision

1. The agent reports `waiting` with a question and two or three concrete options.
2. The question goes to the source (issue comment, Linear comment, Slack message) and to the Inbox.
3. The turn ends, and the sandbox auto-suspends. No compute is billed while it waits.
4. Anyone on the team answers: on the source, in the Inbox, or with **Answer** in Slack.
5. The factory resumes the sandbox and continues the same agent session with the answer.

### 5.4 Steering and takeover

1. A member opens a running job. The timeline is live, and the Diff tab shows the agent's edits on Refresh.
2. **Steer:** they type "use the existing `formatPrice` helper instead". The agent's current turn is cancelled, and the message is delivered in the same session.
3. **Take over:** the job is marked taken over by that member. Auto-merge and the automatic CI-fix, conflict and review turns pause for it. The member steers turn by turn, browses the Diff and Files tabs, and runs `bun test` in the Command box.
4. **Hand back:** the factory continues the pipeline from the current stage. A hand back with a note, or after any command no turn has pushed yet (even one that changed nothing, such as `bun test`), starts one steer turn that pushes any edits, and nothing merges before that turn's PR settles.

### 5.5 Failure and retry

1. A job fails when the agent gives up, a turn runs past its 3 h deadline, a lost turn cannot be revived, or a hard error repeats past its retry budget.
2. The reason is posted on the source and in the Inbox, and the source item goes back to its unstarted state with `factory-failed`.
3. **Retry** (optionally with a note) starts a new attempt on a new branch. The failed attempt's sandbox is kept for three days so people can inspect it.

## 6. Functional requirements

Priority: **P0** is required for V2, **P1** should ship with V2, and **P2** is nice to have.

### 6.1 Jobs and pipeline

- **P0** Each job is one row with a state machine. A move between stages is valid only if it's in the transition table (V1's `STAGE_TRANSITIONS`).
- **P0** Every state change can safely run twice. Each one has an event id, and a duplicate or stale event is skipped and recorded, never applied twice.
- **P0** One sandbox per job attempt. Its id is stored on the job before it is created, so it can always be cleaned up.
- **P0** One agent turn is a unit of work that can be retried. A crash in the Workflow task never loses or repeats the agent's work: the retry reattaches to the turn that is still running, or reads its result.
- **P0** Turn health: a turn whose run died is revived, up to 4 times, and a turn that outlives its 3 h deadline fails. A quiet turn that is still alive is neither nudged nor failed (Phase 2 contract §9.4).
- **P0** Stop: removing the source label, cancelling the issue, or **Stop** in the dashboard stops the agent, confirms the stop, and frees the slot (V1's stop protocol).
- **P1** Concurrency limits: workspace-wide `maxInFlight` and per repo. A subscription login has no limit of its own, so one login can run as many jobs as those limits allow.

### 6.2 Sources

- **P0** One `SourceAdapter` interface (V1 shape): webhook verify and parse, a polling backup (`ready()`), `announceClaim`, `writeBack`, reading replies, and a stop check.
- **P0** Dashboard and GitHub issue adapters.
- **P0** Linear adapter (port from V1).
- **P0** Slack: notifications, interactive buttons, `/factory`, and the message shortcut (port from V1).
- **P0** Every webhook is verified, deduplicated by delivery id, and stored before it is acted on.
- **P1** Repo routing by label (`Repository` label group in Linear, or `repo:<name>` on GitHub). Without a label, a GitHub issue goes to its own repo, and a Linear issue or Slack request goes to the default repo.
- **P1** Override labels for harness, model and repo.

### 6.3 Harnesses

- **P0** One harness adapter built on ACP, for Claude Code, Codex, Cursor and Grok Build.
- **P0** The factory's `factory-report` MCP server (stage reports, questions, PR requests, merge assessment) is attached to every session, whichever harness runs it.
- **P0** Session continuity: steering, answers, review feedback and CI fixes continue the same agent session wherever the harness supports it. Where it doesn't, the factory starts a fresh session with a written summary (V1's `resume_context`).
- **P0** Per provider, both **API key** and **subscription login** credentials, stored encrypted.
- **P1** Usage and cost captured per turn wherever the harness reports it.

### 6.4 Sandboxes and repos

- **P0** Repo setup recipe at `.factory/setup.json` (V1 schema): runtimes, install, checks, secrets by name, and a warm key.
- **P0** Warm snapshot per repo, rebuilt when the recipe or a lockfile on main changes.
- **P0** Outbound network allowlist per sandbox: provider APIs, package registries, `github.com` for fetching, and extra hosts the recipe names.
- **P0** Auto-suspend while waiting, delete on completion, and a sweeper for sandboxes no job owns.
- **P1** Onboarding agent writes the recipe and opens the recipe PR when one is missing.

### 6.5 Merging

- **P0** Port V1's merge decision: the agent's assessment plus the hard limits, with `Off`, `Trial` and `Merge when confident`, and **Merge when confident** as the default.
- **P0** Post-merge watch with automatic revert, and an Inbox item if the revert itself fails.
- **P1** Optional "Require Bugbot review" per repo.

### 6.6 Dashboard and takeover

- **P0** Live board and job detail. Updates arrive within 1 s of the event being stored.
- **P0** Inbox with actions: answer, approve and merge, request changes, retry, dismiss.
- **P0** Steer, Interrupt, Take over and Hand back. At most one driver per job, and others can see who it is.
- **P0** Diff and Files tabs, read from the live sandbox, which is resumed on demand.
- **P1** Command box (one-off commands, streamed output, recorded in the activity log).
- **P1** Screenshots and evidence attached to the PR stage (V1's evidence and screenshot features).

### 6.7 Team, auth and secrets

- **P0** Better Auth with GitHub OAuth and passkeys. Sign-up is closed except by invite, apart from the owner login set at deploy.
- **P0** Roles:
  - **Owner:** everything.
  - **Member:** file, answer, steer, take over, approve merges, retry.
  - Only the owner manages repos, connections, secrets, members and autonomy levels.
- **P0** All secrets (provider credentials, repo secrets, Linear and Slack tokens, the GitHub App key) are encrypted at rest with a key the installer generates. They are never logged or sent to the browser after they are saved.
- **P0** Activity log for every action a person takes.

## 7. Non-functional requirements

- **Durability:** any one component can crash at any moment without losing or duplicating a job, a turn, a merge or a source write-back.
- **Security:**
  - The agent never holds GitHub write credentials or database credentials.
  - Model credentials are the only factory secret inside the sandbox, plus the repo's own check secrets.
  - Sandboxes run with an egress allowlist.
  - See [architecture §9](docs/architecture.md#9-security-model).
- **Idle cost:** a waiting job costs no CPU or memory. The dashboard, the worker, the egress gateway and Postgres are the only always-on processes.
- **Performance:** first event ≤ 30 s from a warm snapshot. Dashboard live latency ≤ 1 s.
- **Portability:** an install needs only an Ubuntu host, a GitHub account and at least one provider credential. Linear and Slack are optional.
- **Testability:** every piece of domain logic (stages, merge decision, recipe, source parsing) is a pure function with tests. Fakes for GitHub, Linear, Slack and the sandbox let the whole pipeline run in CI with no real services (V1's test mode).

## 8. Risks and open questions

Every risk below is built against, and the §9 acceptance runs prove it on real infrastructure. R5 is settled (Bun for the worker, the tick and the gateway, Node for `next start`) and R4 is settled per provider. R1, R2, R3, R6 and R8 are proven by fakes and tests; the live proof is §9. Spike history is in [docs/archive/spikes/](docs/archive/spikes/01-desk-research.md).

**Prior art:** Render publishes a [software-factory template](https://github.com/render-examples/software-factory), a minimal agent loop driven by GitHub. V2 is positioned as the production-grade version of the same idea (§4.1). Its security model matches ours.

| # | Risk or question | Why it matters |
|---|---|---|
| R1 | Holding a long `exec` from a Workflow task, and reattaching after a task crash | The durability goal depends on it |
| R2 | Building and restoring warm snapshots, and how fast a restore is | First-event latency and per-job cost |
| R3 | Each ACP adapter (Claude, Codex, Cursor, Grok) running headless: `session/load`, MCP server injection, cancel, usage reporting | Steering, resuming and cost per harness |
| R4 | Subscription logins without stdin (`exec` has none): device-code flows (Codex, Grok) versus paste-a-token (Claude) versus browser OAuth (Cursor) | The "both auth modes" requirement |
| R5 | Bun as the production runtime | Tech stack choice (see [tech-stack](docs/tech-stack.md)) |
| R6 | Cancelling a task run and reading its status from the web app | Stop and takeover |
| R7 | Provider terms for sharing a subscription login across a team | Legal clarity. Show a notice per provider |
| R8 | Egress allowlist coverage: each harness's API, telemetry and update hosts | Harnesses failing quietly inside the sandbox |

Product questions, decided:

- Q1. A GitHub issue's job goes to the issue's own repo. A `repo:<owner/name>` label overrides it for cross-repo work.
- Q2. Only the owner changes a repo's autonomy level.
- Q3. Finished jobs are archived after 7 days, and their events are pruned 90 days later. `FACTORY_ARCHIVE_AFTER_DAYS` and `FACTORY_RETENTION_DAYS` change both.

## 9. Acceptance: what "rock solid" means

V2 is done when all of these pass on the demo repo:

1. **Crash suite.** Each component is killed at each stage boundary and in the middle of a turn, and every job ends correctly with no duplicate comments, PRs or merges:
   - the workflow task
   - the dashboard process
   - the sandbox (suspend or delete)
2. **Webhook chaos.** Duplicate, out-of-order and missing webhooks are absorbed. The polling backup picks up anything missed within its interval.
3. **All four harnesses** take a ticket to a merged PR on the demo repo.
4. **Wait and resume.** A job waits for 24 h, gets an answer, and continues the same session.
5. **Takeover.** A member steers, takes over, runs a command, hands back, and the job merges.
6. **Revert.** A merge that breaks main is reverted automatically.
7. **Fresh install.** A new Ubuntu host reaches a running first job in ≤ 60 minutes using only the install guide.
