# Conventions

Status: living reference. Last verified against the code on 2026-12-07.

This page lists the rules that the code alone does not make obvious. A rule marked "enforced by" fails a command when you break it. Every other rule is a judgment call that review catches. For how the system works, read [architecture.md](architecture.md). For the words, read [glossary.md](glossary.md).

## Verify a change with three commands

Run these from the repo root before you push.

| Command | What it runs |
|---|---|
| `bun run typecheck` | Two `tsc --noEmit` passes. The root `tsconfig.json` excludes apps/web, so the second pass runs `apps/web/tsconfig.json`. |
| `bun run lint` | `eslint --max-warnings 0 .`, so a warning fails like an error. |
| `bun test` | Every `*.test.ts` file. To run one file, use `bun test path/to/file.test.ts`. |

`bun test` needs a running Docker. The suites pull three images.

- `postgres:17`. `packages/testing/src/postgres.ts` starts one throwaway container per test process and removes it when the process exits. Set `TEST_DATABASE_URL` to use a server you already run instead. Set `SKIP_DB_TESTS=1` to skip every `describeDb` suite. Without either, a missing Docker fails the Postgres tests. It does not skip them.
- `redis:7.4-alpine`, started by `packages/testing/src/redis.ts`. It has no skip flag.
- `node:24-bookworm-slim`, used by the driver's container tests such as `packages/driver/src/bin/contained.test.ts`. They have no skip flag.

Every test container starts through `runTestContainer` in `packages/testing/src/containers.ts`. It labels the container `software-factory-test` with its owning process (pid and start time). A reaper removes the container once that process is gone, however it ended. The reaper is forked twice, because bun kills every process a test file spawned when one of its tests times out, and a supervisor's tree kill follows parent pids. As a backstop, each test process first sweeps labeled containers whose owner is gone. The sweep never touches a container without that label. Start a new test container through `runTestContainer`, not `docker run`.

`bunfig.toml` preloads `tests/hermetic-git.ts` before every test file. Git exports `GIT_DIR`, `GIT_WORK_TREE` and similar variables to hooks and to `rebase --exec` children. If a test inherited them, its own git calls would write into this checkout. The preload deletes them. `Bun.spawn` still reads the environment from process start unless it gets `env`, so test code that spawns git passes `env: { ...process.env }`.

## Package boundaries are lint rules

`eslint.config.js` holds every boundary below, and `tests/lint-boundary.test.ts` proves each one refuses what it should and allows what it should. If you change `eslint.config.js`, keep `tests/lint-boundary.test.ts` green, and add a case for the new rule.

| Rule | Scope | Enforced by |
|---|---|---|
| Import only `zod` and sibling files. No `process`, `Buffer`, `fetch`, `require` or dynamic `import()`. | `packages/core` | `pureBoundary` in `eslint.config.js` |
| Same as core, plus `@factory/core`. | `packages/events` | `pureBoundary` |
| No import of `@factory/db` or `@factory/sandbox`. These bundles run inside the untrusted sandbox. | `packages/driver/src/bin`, `packages/driver/src/report-mcp` | `no-restricted-imports` |
| No import of `./bin`. The host talks to the driver only through `./protocol`. | `packages/driver/src/host.ts` | `no-restricted-imports` |
| No `append`, `appendTurnLines`, `recordTurnFact` or `moveStage`. The web app writes events only through `claimJob`, `dispatchTurn` and `reviveTurn`. | `apps/web/src` | `webImports` |
| No `unseal` or `unsealConnection`. | `apps/web/src` | `webImports` |
| From `@factory/driver`, only `@factory/driver/lens`. | `apps/web/src` | `webImports` |
| `@factory/sandbox` only in `apps/web/src/services.ts`, and never `SandboxClient` there. | `apps/web/src` | `webImports` |
| No relative path into `packages/`. Import by the `@factory` name, so the rules above apply. | `apps/web/src` | `webImports` |
| No `dangerouslySetInnerHTML`. Untrusted text reaches the page as React text children. | `apps/web/src` | `no-restricted-syntax` |
| No `getSession` outside `apps/web/src/auth.ts`. Pages call `requirePrincipal()` or `requireCan(action)` from `apps/web/src/principal.ts`. | `apps/web/src` | `no-restricted-syntax` |
| The first statement of every exported server action is `await requirePrincipal()` or `await requireCan("<action>")` with a string literal. | `"use server"` modules in `apps/web/src`, except sign-in | `factory/actions-require-principal` |

Test files in apps/web are exempt from the web rules.

## Keep logic pure and wire it at the edge

These rules are judgment. No lint enforces them.

- A logic function takes a deps object instead of importing its clients. `startJob` in `apps/web/src/jobs/start-job.ts` takes `StartJobDeps`. The Workflow reactor takes `JobDeps` from `apps/workflows/src/job/deps.ts`, including `clock` and `sleep`.
- Read the environment at the edge. `apps/web/src/services.ts` is the web app's composition root. It reads `process.env` and builds the database, the task starter and the Lens. `apps/workflows/src/services.ts` does the same for Workflow tasks.
- Return a refusal as a typed value. Do not throw it. `retryPr` in `apps/web/src/jobs/retry-pr.ts` returns `{ kind: "refused"; reason }`. `apps/web/src/jobs/refusals.ts` maps each refusal code to the sentence the user reads.
- A server action returns `ActionState`, which is `{ error: string | null }` in `apps/web/src/jobs/actions.ts`. It calls `redirect` on success.
- Parse input at a boundary with a zod schema's `safeParse`. Every server action in `apps/web/src/jobs/actions.ts` parses its form data this way.
- Use the branded ids from `packages/core/src/ids.ts`, such as `JobId` and `SandboxId`, instead of bare strings.

Writes are event-sourced. `append` in `packages/db/src/store.ts` inserts events at the stream's next version. An event with an `idempotencyKey` that already exists is not written again, and the call returns the stored row. Projections such as `jobs` and `turns` are folds over the log, updated in the same transaction, and `db:rebuild` replays them. A job's stage changes only through `moveStage` in `packages/db/src/stage.ts`, which calls `decideStage` from core. The web app writes only through `claimJob`, `dispatchTurn`, `reviveTurn` and the intent functions such as `submitIntent`. Workflow tasks in `apps/workflows` do every other write. See section 4 of [architecture.md](architecture.md) for the full model.

## Test against fakes, next to the code

- A test file sits next to its source as `name.test.ts` and uses `bun:test`.
- Use the fakes in `packages/testing/src` instead of module mocks. `FakeSandboxApi` and `LocalSandboxApi` stand in for the sandbox host. `MockIncus` serves the Incus REST API on a unix socket or over HTTPS, for tests of the Incus backend itself. `FakeGitHub` stands in for the GitHub API and its webhooks. `GitHttpRepo` serves a real git remote. `FAKE_ACP_AGENT` is a scripted ACP agent. `stallProxy` reproduces a peer that goes silent.
- Wrap a suite that needs Postgres in `describeDb`. It waits for the shared server outside the test's own 5 s hook budget, and it honors `SKIP_DB_TESTS`. Get a database with `freshDatabase`.
- Move a stage in a test with `moveStageNow` from `@factory/db/testing`, not `moveStage` with `at: new Date()`. Claims and retries stamp `stage_at` with the database clock, and the Docker Postgres clock drifts from the host's, so a host-clock move can be skipped as stale.
- The one place that uses `mock.module` is the server action tests, such as `apps/web/src/jobs/actions.test.ts`. They replace the owner gate and the services module because a server action has no deps argument.

## Pin dependencies exactly

Write every version in a `package.json` as an exact version, such as `"14.12.0"`, not `^14.12.0` or `~14.12.0`. A reference to another workspace package is `workspace:*`. `tests/version-pins.test.ts` enforces this for the root `package.json` and every package under `apps/` and `packages/`.

## Change the database through a migration

1. Edit `packages/db/src/schema.ts`.
2. Run `bun run db:generate`. Drizzle Kit writes a numbered SQL file and a snapshot under `packages/db/drizzle/`.
3. Commit the SQL file and the `meta/` changes together.

Never edit a migration that has been applied. Add a new one.

Every migration must be safe on a live database. `factory-web` applies it as it starts, while tasks on the worker still write with the old code.

- Keep migrations additive. Code one deploy older than the schema still runs against it.
- Build or drop an index on a big table, above all `events`, with `CONCURRENTLY`. A plain `CREATE INDEX` blocks every write to the table for the whole build. Drizzle Kit never writes `CONCURRENTLY`, so edit the generated SQL by hand. This is the one edit allowed in `packages/db/drizzle/`. Keep the snapshot as Drizzle Kit wrote it. `migrate` runs a migration that contains `CONCURRENTLY` outside a transaction, one statement per `--> statement-breakpoint`, so put only index statements in it.
- Make a concurrent migration safe to rerun. A failed concurrent build leaves an invalid index, and the rerun starts again from the first statement. To replace an index, build the new one under a temporary name, then drop the old one and rename:

  ```sql
  DROP INDEX CONCURRENTLY IF EXISTS "events_activity_next";--> statement-breakpoint
  CREATE INDEX CONCURRENTLY "events_activity_next" ON "events" USING btree ("seq") WHERE ...;--> statement-breakpoint
  DROP INDEX CONCURRENTLY IF EXISTS "events_activity";--> statement-breakpoint
  ALTER INDEX "events_activity_next" RENAME TO "events_activity";
  ```

- Backfill a new projected column from the event log in the same migration, so `db:rebuild --check` stays clean. `0044` and `0061` show the pattern, and `packages/db/src/migrations.test.ts` checks each backfill against a replay. The old deploy keeps projecting while the backfill runs, so a backfill that recomputes a column the live code also writes first takes `LOCK TABLE ... IN EXCLUSIVE MODE` on that table, as `0061` does. Readers carry on. Writers wait for the short `UPDATE`, which then sees every write committed before it and is overwritten by every write after it. `lock_timeout` bounds the wait for the lock.

`migrate` sets `lock_timeout` to 5 s and retries a timed-out run with backoff, so a migration that waits behind a long reader never holds up every write. `packages/db/src/migrate.test.ts` fails when a migration after `0059` builds or drops an index on `events` without `CONCURRENTLY`. Earlier migrations broke this rule before the migrator could run `CONCURRENTLY`. `0044` built `events_clock` on `events` with a plain `CREATE INDEX`. `0019` and `0048` did the same for `events_deliveries` and `events_deliveries_by_source`, and so did the `events_activity` rebuilds in `0025`, `0032`, `0039`, `0040`, `0042` and `0056`. They are applied and stay as they are.

The other database scripts run `packages/db/src/cli.ts` and need `DATABASE_URL`.

| Command | What it does |
|---|---|
| `bun run db:migrate` | Applies pending migrations. `factory-web` runs it each time it starts. Workflow tasks only check the schema version and never migrate. |
| `bun run db:rebuild` | Truncates the projections and replays them from the event log. |
| `bun run db:rebuild --check` | Replays into temporary tables, compares `jobs`, `attempts`, `turns` and `members`, prints the differences as JSON, and exits 1 if any table differs. It writes no stored table. |
| `bun run db:reseal` | Re-encrypts the GitHub App secrets and the connection secrets under `FACTORY_ENCRYPTION_KEY`. Run it after a key rotation, while `FACTORY_ENCRYPTION_KEY_PREVIOUS` still holds the old key. |

## Do not hand-edit generated files

| Files | Source |
|---|---|
| `apps/web/src/components/ui/` | coss ui components. Add or update them with `bunx shadcn@latest add @coss/<name> --overwrite` from `apps/web`; `components.json` registers `@coss`. `native-select.tsx` is the one shadcn component left, because coss has none. |
| `packages/db/drizzle/` | `bun run db:generate`. ESLint ignores this folder. |
| The driver's `dist/` folder | `bun run build:driver`. It is gitignored. |
| `AGENTS.md` and `next-env.d.ts` inside apps/web | `next dev` writes them. Both are gitignored. |

## Build dashboard pages on the shell's seams

These patterns live in `apps/web` so every page gets them the same way.

- **A failed request keeps the page and the typed input.** Call a server action from a form through `useFormAction(action, initial, kindError)` in `src/components/kit/use-form-action.ts`, or `fieldError` for a `{ error }` state, and spread its `form` onto the `<form>`. A request that throws (offline, a 500, a redeploy) becomes the form's own error state, shown where the form shows its other errors. It submits through `onSubmit`, so React does not reset the fields afterwards. A form that should empty after success clears its own state. The action is a client function, which a native submit cannot post, so the spread props make the form `inert` until hydration; a submit button outside the form (`form="id"`) must also take `disabled={!ready}`. Use `useFormAction` for every action form, including ones with no typed input. `reachable()` alone is only for a form with its own hydration gate, as Home and Settings have through `useHydrated`. Redirects and `notFound` still navigate.
- **A refusal points at its field.** An action's error state carries `field`, the input's `name`, when the refusal is about one input. The form spreads `refusalProps(state, name, messageId)` from `src/components/kit/field-refusal.ts` onto that input (`aria-invalid` and `aria-describedby`) and calls `useFocusRefused(formRef, state)`. A dirty settings form calls `useLeaveGuard(dirty)`. A delete that cannot be undone goes through `ConfirmButton` in `src/components/kit/confirm-button.tsx`. A state a workflow task settles in the background re-reads the page with `LiveRefresh` instead of asking the owner to reload.
- **A page that fails to render keeps the shell.** `app/(dashboard)/error.tsx` renders `ErrorState` inside `Page`, so the sidebar and live status stay and Try again re-fetches the page. `app/error.tsx` covers sign-in and the invite landing, and `app/global-error.tsx` covers the root layout. There is no `loading.tsx`: its Suspense boundary commits a 200 before a page can call `notFound()`, so pages a role cannot open would stop answering 404. A slow navigation shows instead as an accent line under the sidebar link (`NavPending`, from `useLinkStatus`), after 250 ms.
- **Every page has its own tab title.** Export `metadata = pageTitle("Members", "Settings")` from `src/lib/page-title.ts`, most specific part first. The root layout's template adds "Marshal Factory". A title from data uses `generateMetadata`, which authorizes first like the page. A client that must change the title live sets `document.title = documentTitle(...)`, as `InboxTitle` does.
- **Focus is visible on every stop.** Use the `focus-ring` utility, or `focus-ring-inset` for a row that touches a clipping edge. Both show 2 px of `--ring` for keyboard focus only. `Page` gives `<main id="content">`, the target of the shell's skip link.
- **Text holds 4.5:1 in both themes.** `text-muted-foreground` is for meta, and `text-faint-foreground` is the lightest text that still passes on a muted or accent fill. Keep opacity variants such as `text-muted-foreground/60` for icons, separators and placeholders only. Accent text uses `text-primary-text`, because the dark `--primary` fill is tuned for white text on it, not for text on the background.
- **Motion stops for reduced motion.** `globals.css` stops `animate-spin`, `animate-pulse`, `animate-ping` and `animate-skeleton` under `prefers-reduced-motion`. A motion loop with `repeat: Infinity` must check `useReducedMotion()` itself, because `MotionConfig reducedMotion="user"` only drops transforms.
- **One page title.** A page names itself once, in the header band of `Page` in `src/components/shell/page.tsx`. With `title`, that name is the page's h1 and the content opens with a plain muted lede, not a second large heading. With `crumb`, the content names the page (a job's title, a settings section) in one `PageHeading`, the only size an in-content page title takes. Sections under it are `h2` at `text-sm font-medium`. Home's greeting is the one hero heading.
- **Radius.** The radius follows how deep a surface sits, not what it holds. Rows and inline boxes use `rounded-md`, a card inside a panel or column (a board card, the Inbox card on its desk) `rounded-lg`, a panel and coss `Card` `rounded-xl`, and the hero prompt box, the Home composer alone, `rounded-2xl`. Pills are `rounded-full`, and inputs and buttons keep coss's `rounded-lg`. A surface takes its radius from this ladder; only small marks such as a trace bar or a keycap use a fraction of `--radius`.
- **Control height.** An action in content, a card, a form, a dialog, an empty state or the Inbox desk is the default `Button` size (h-8, h-9 on narrow screens). `size="sm"` (h-7) is only for dense bands: the page header band, a pager, a list's filter row, an inline action in a hairline row. A page outside the shell, such as sign-in, uses `size="lg"`. One action keeps one size and variant wherever it appears, so Add passkey looks the same in Setup and in Account. Keep every tap target at least 24 px square.

## Write comments for the why only

- Do not write a comment that narrates what the next line does.
- Prefer a better name to a comment. Commit 3926c15, "refactor: name the turn-spend query's table and drop narrating comments", and commit 61da24e, "refactor(workflows): name the drop watch and the gone snapshot instead of commenting them", show the pattern.
- Keep a comment when it explains a non-obvious why, such as a platform limit or a race.
- Write every user-facing string as a full sentence with a period. `NO_TEXT` in `apps/web/src/jobs/refusals.ts` is the model.

## Commit with a scoped Conventional Commit

- Start the subject with a Conventional Commit type (`feat`, `fix`, `refactor`, `test`, `docs`) and scope it by package, app or phase, such as `fix(driver)` or `docs(p4-0)`.
- Write the subject as a lowercase statement of the behavior after the change. Two real examples:
  - `fix(inbox): the inbox tests read a fixed now, not the real clock`
  - `feat(web): the New job form picks a harness and a model`
- Open pull requests against `main`.

## Run the manual live checks by hand

The scripts `apps/web/scripts/*-check.ts` exercise a feature against a real database and a real sandbox. CI does not run them. Each one loads `apps/web/src/services.ts`, so it needs `DATABASE_URL` and the other variables that file reads. Each prints JSON lines for you to read.

`apps/web/scripts/lens-check.ts` builds a fake owner principal so it can call the Lens route without a session. That shortcut belongs only in the script. Never copy it into app code.

`apps/workflows/scripts/sandbox-check.ts` proves the sandbox backend against a real Incus, which no test in CI reaches. Run it on the host after a change to `packages/sandbox/src/incus`, `packages/sandbox/provision` or `deploy/incus`. [deploy/README.md](../deploy/README.md#4-incus-and-zfs) has the command.
