# AGENTS.md

Software Factory V2 runs coding agents on a team's tickets in Incus sandboxes on the team's own Ubuntu host, and turns each ticket into a pull request. One team runs one factory. The repo is a Bun and TypeScript monorepo with a Next.js dashboard, a worker that runs tasks from a queue in Postgres, and an event-sourced Postgres store.

This file is a map. It holds the commands, the rules you cannot see from one file, and where to read more. The code is the source of truth. When a doc disagrees with the code, trust the code and fix the doc in the same change.

## Commands

Run these before you call a change done. CI runs the same three in `.github/workflows/ci.yml`.

```sh
bun install --frozen-lockfile
bun run typecheck   # two tsc passes: the repo, then apps/web
bun run lint        # eslint, zero warnings allowed
bun test            # needs Docker for Postgres, Redis and node containers
```

- A change to the dashboard, a server action, a live feed, auth or the turn pipeline also needs proof in the running app. The [verify skill](.claude/skills/verify/SKILL.md) starts a disposable local factory, drives it in Playwright as the owner, and checks the event log.
- Run one file or one package with `bun test packages/core` or `bun test path/to/file.test.ts`. Do this while you work, and run the full suite at the end.
- Without Docker, `SKIP_DB_TESTS=1 bun test` skips the Postgres suites. Point at an existing database with `TEST_DATABASE_URL`.
- In Claude Code, the stop hook in `.claude/settings.json` runs typecheck and lint when a TypeScript or JavaScript file changed. It blocks the session from stopping until both pass. It does not run tests.
- `bun run build:web` builds the in-sandbox driver bundle and then the dashboard.
- Database: `bun run db:generate` after a schema change, then commit the SQL and `meta` under `packages/db/drizzle/`. `db:migrate`, `db:rebuild` and `db:reseal` need `DATABASE_URL`.
- `.env.example` lists every runtime environment variable by service and says which are required. `deploy/env/` holds the values a host starts with.

## Repo map

| Path | What it owns |
|---|---|
| `packages/core` | Pure domain logic: stages, the job and turn state machines, merge decisions, ids, retry policy. No I/O. |
| `packages/events` | Event specs, the event registry, and the driver's line codec. Pure. |
| `packages/db` | Drizzle schema, migrations, the append-only event store, projections, and every write path. |
| `packages/driver` | The process that runs inside a sandbox and drives the agent over ACP. Also `host` for workflows and the read-only `lens` for the dashboard. |
| `packages/sandbox` | The sandbox client, its Incus on ZFS backend (`src/incus`), the egress gateway, and the base image scripts. |
| `packages/github` | GitHub App client: tokens, pushes, PRs, merges, webhook parsing. |
| `packages/sources` | Job intake shared by every source: the repo check, the claim and the first dispatch. Also the source seam types. |
| `packages/testing` | Fakes and Docker-backed Postgres and Redis for tests. |
| `apps/web` | Next.js dashboard, GitHub webhook receiver, live feeds, auth, and the model proxy. |
| `apps/workflows` | The task worker (`src/queue`) and one task per pipeline step: `runTurn`, `openPr`, `advanceJob` and others. |
| `apps/reconcile` | One-minute tick, run by a systemd timer, that starts the `reconcile` task. It does no work itself. |
| `deploy` | What an Ubuntu host needs: the Incus and ZFS setup script, Postgres settings, systemd units, env templates and the install guide. |

Dependency direction: `core` depends on nothing in the repo. `events` and `github` depend on `core`. `db` depends on `core`, `events` and `github`. `sources` depends on `core` and `db`. The apps sit on top. `packages/testing` is a dev dependency only.

## Rules the code does not show you

Lint and tests enforce most boundaries, and their messages say what is wrong. These rules matter most because breaking them is easy and the result looks plausible.

1. **Keep `packages/core` and `packages/events` pure.** No `process`, `fetch`, `Buffer`, database or clock. Pass side effects in as arguments. Enforced by `eslint.config.js`.
2. **Workflow tasks move job state.** The dashboard records what a person asked for (an intent), claims jobs and dispatches turns, then hands off. It never imports `append`, `appendTurnLines`, `recordTurnFact` or `moveStage`. Enforced by lint for `apps/web`.
3. **Every write is idempotent.** `append` in `packages/db/src/store.ts` dedupes by idempotency key and checks the stream version. Turn ids, sandbox names and task keys are derived from their inputs, so a retried task converges on the same rows. Keep that property in any new step.
4. **Projections are folds of the event log.** Never write the `jobs`, `attempts` or `turns` tables directly. A stage changes only through `moveStage`. Only `pruneJob` deletes projection rows, together with their events. `bun run db:rebuild --check` proves the projections match a replay.
5. **Every exported server action authorizes first.** Its first statement is `await requirePrincipal()` or `await requireCan("<action>")`. Enforced by the `factory/actions-require-principal` lint rule.
6. **Code inside the sandbox is untrusted.** `packages/driver/src/bin` must not import `@factory/db` or `@factory/sandbox`, and the dashboard never holds a `SandboxClient` or unseals a credential.
7. **Pin dependencies exactly.** No `^` or `~` in any `package.json`. Enforced by `tests/version-pins.test.ts`.
8. **Use the fakes in `packages/testing`** for GitHub, sandboxes, the agent and git. Only the server action tests mock modules, because an action has no deps argument.
9. **Do not hand-edit generated files.** `packages/db/drizzle/` comes from drizzle-kit, `apps/web/src/components/ui/` comes from the shadcn CLI, and `apps/web/AGENTS.md` comes from `next dev` (it is gitignored and documents Next.js itself).
10. **Name things instead of commenting them.** Keep a comment only for a reason the code cannot show.

If you change `eslint.config.js`, keep `tests/lint-boundary.test.ts` green. It pins every boundary rule.

## Docs index

Read the doc that matches your task before you change code. Do not read them all up front.

| Read | When |
|---|---|
| [prd.md](prd.md) | You need to know what the product does, for whom, and what is out of scope. |
| [docs/architecture.md](docs/architecture.md) | You touch a package boundary, the data model, the job lifecycle, the driver, or security. |
| [docs/turn-contract.md](docs/turn-contract.md) | You change how a turn starts, streams, ends, or recovers after a crash. |
| [docs/tech-stack.md](docs/tech-stack.md) | You add or replace a library or service. Versions live in the `package.json` files. |
| [docs/conventions.md](docs/conventions.md) | You write code or tests and want the detailed rules: boundaries, error shapes, test setup, migrations, git. |
| [docs/acceptance.md](docs/acceptance.md) | You run or change the PRD §9 acceptance checks against the deployed factory, or the kit in `apps/workflows/scripts/acceptance/`. |
| [deploy/README.md](deploy/README.md) | You install, update, size or debug the factory on a host, or change a file in `deploy/`. |
| [docs/glossary.md](docs/glossary.md) | You meet a domain term such as turn, driver, Lens, takeover, intent, fact or sweep. |
| [.claude/skills/](.claude/skills/) | You add a workflow task or an event type, or you verify a change in the running app (`verify`). Each skill is a numbered procedure grounded in a worked example. |
| [docs/archive/](docs/archive/README.md) | You need the history behind a decision. Never follow an archived doc as instructions. |

## Where things go wrong

- `bun run typecheck` runs `tsc` twice. A web type error shows only in the second pass.
- "Driver" means two things. It is the process inside the sandbox, and it is also the person who has taken over a job (`jobs.driver`). The glossary separates them.
- `packages/driver/dist` exists only after `bun run build:driver`.
- The scripts in `apps/web/scripts/*-check.ts` are manual live checks against a real database. `lens-check.ts` skips the owner check on purpose. Never copy that into app code.

## Git and pull requests

- Branch from `main` and open a pull request to `main`.
- Commit subjects use a Conventional Commit type with the package as scope, and state the behavior in lowercase, for example `fix(workflows): a cancel wins over a late approval`.
- A change that alters behavior described in a doc updates that doc in the same pull request. `tests/docs-links.test.ts` checks that every relative link in every markdown file resolves, and that every repo path this file names exists.
