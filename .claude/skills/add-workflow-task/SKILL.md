---
name: add-workflow-task
description: Add a new workflow task to apps/workflows, wire its deps, give it a timeout and retry policy, start it from the dashboard or the job reactor under an idempotency key, and test it with the fakes in packages/testing. Use when a change needs a new step that runs on the queue worker, or when you register, rename or start a task.
---

# Add a workflow task

A workflow task is one function registered with `task()` in `apps/workflows/src/index.ts`. Starting it writes a row to `task_runs` in Postgres, and the `factory-worker` service claims the row and runs each attempt in a process of its own (`apps/workflows/src/queue/`). Tasks do every write that moves job state. The dashboard only starts them.

Worked example: `configureWebhook`. Read these four files before you start:

- `apps/workflows/src/ops/configure-webhook.ts` holds the logic. It takes a deps object and returns a result.
- `apps/workflows/src/ops/configure-webhook.test.ts` tests it against Postgres and `FakeGitHub`.
- `apps/workflows/src/services.ts` builds its deps in `withConfigureWebhookDeps`.
- `apps/web/src/app/(dashboard)/setup/github-app/actions.ts` starts it from a server action.

A larger example with a sandbox is `connectLogin` in `apps/workflows/src/connect/login.ts`. Commit `54bfe41` added it and shows the minimal file set.

## Steps

1. Decide whether code starts the task. A task that the dashboard, the reactor or another task starts goes into `TaskName` in `packages/core/src/dispatch.ts`. A smoke, spike or audit task that a person runs by hand stays out of `TaskName`, and steps 2 and 7 do not apply to it.

2. Add the task to both tables in `packages/core/src/dispatch.ts`. `TASK_TIMEOUT_SECONDS` holds the seconds per run. `RETRY` holds `maxRetries`, `waitDurationMs` and `backoffScaling`. Both tables use `satisfies Record<TaskName, ...>`, so typecheck fails until each has the new name. Use `maxRetries: 0` unless every step of the task is safe to repeat. `runCommand`, `configureWebhook` and `connectLogin` run once. A task that holds its worker for minutes also goes into `LONG_TASKS`, so it cannot take the slots kept for short ones.

3. Write the logic in its own file under the folder for its area, such as `apps/workflows/src/ops/` or `apps/workflows/src/job/`.
   - Export an `XDeps` interface and a function `x(deps, input)`. Pass the database, clock, `fetch`, sandboxes and the task starter in through deps. Do not read `process.env` here.
   - Parse untrusted input with a zod schema exported next to the function, as `RunCommandInput` in `apps/workflows/src/command/run-command.ts` does.
   - Throw `Refused` from `apps/workflows/src/failure.ts` for a request that cannot succeed on a retry. `classify` treats it as repeatable.
   - Keep pure decisions in `packages/core` and call them from here.

4. Make the task idempotent. The queue runs it again after a crash, and a caller can start it twice.
   - Derive every id, sandbox name and event idempotency key from the input, never from a random value or the clock. See `turnIdOf`, `sandboxNameOf` and `commandIdOf` in `packages/db/src/jobs.ts`.
   - Load the current state first and return early when the work is already done.
   - Write through the functions in `packages/db`. They dedupe by idempotency key. Never write the `jobs`, `attempts` or `turns` tables directly.

5. Add a `withXDeps(run, env = process.env)` function to `apps/workflows/src/services.ts`. Call `required(env, ...)` with every variable it needs, open the database with `openCurrentDatabase`, call `run`, and close the database in `finally`. Copy `withConfigureWebhookDeps`. Add any new variable to `.env.example`, and to the template in `deploy/env/` when a host needs it set.

6. Register the task in `apps/workflows/src/index.ts`. Copy the `configureWebhook` registration:

   ```ts
   task({ name: "x", timeoutSeconds: TASK_TIMEOUT_SECONDS.x, retry: RETRY.x }, (_ctx, input: unknown) =>
     withXDeps((deps) => x(deps, XInput.parse(input))),
   );
   ```

   A task that must know whether this run is its last attempt calls `taskAttempt("x", ctx.runId, ctx.attempt)` from `@factory/core`, as `runTurn` and `openPr` do.

7. Start the task through a `TaskStarter` with an idempotency key built from the input. A repeated key within 24 hours returns the first run.
   - From a server action, call `(await tasks()).start("x", [input], key)`. `tasks()` lives in `apps/web/src/services.ts`. The action calls `requirePrincipal()` or `requireCan("<action>")` first, and lint enforces that. See `apps/web/src/app/(dashboard)/setup/github-app/actions.ts` (key `configureWebhook:<requestId>`) and `apps/web/src/app/(dashboard)/connect/actions.ts` (key from `connectLoginKey` in `packages/core/src/connect-login.ts`).
   - From the reactor or another task, use `deps.tasks.start`. Put a key helper next to `kickKey` and `openPrKey` in `packages/core/src/dispatch.ts`. `kickJob` in `packages/db/src/wakes.ts` shows the pattern for `advanceJob`.

8. Test the logic function, not the registration.
   - Use `describeDb`, `freshDatabase({ setup: migrate })` and `createDatabase` for a real Postgres, as `configure-webhook.test.ts` does.
   - Use `FakeGitHub`, `FakeSandboxApi` and `LocalSandboxApi` from `packages/testing`. Pass `github.fetch` as the deps `fetch`.
   - For a `TaskStarter`, write a small object that records its calls. `packages/db/src/turns.test.ts` has one named `fakeTasks`.
   - Test the retry case. Call the function twice with the same input and assert one write.

9. Add a row for the task to the table in section 5.1 of `docs/architecture.md`.

10. Run `bun run typecheck`, `bun run lint` and `bun test apps/workflows`.
