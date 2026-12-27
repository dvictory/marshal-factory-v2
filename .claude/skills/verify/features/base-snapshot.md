# Base snapshot

The Snapshots detail on `/health` shows the owner a one-line `Base sandbox snapshot` status in place of the plain `Base` reading a member sees. It reads the newest `base_snapshots` row and the rows for that row's provision hash and group, and shows one of five states: not started, building since a time, failed while reconcile still retries, failed after 3 builds in a row with a `Build again` button, or ready since a time. Jobs and subscription sign-ins fail until the snapshot is ready, and every state but ready says so in faint text on the row.

## Sub-features

- `base-card` shows the state as the row's `data-base-snapshot` attribute, with a decorative sweeping glyph bar beside the `Building` badge, (on the `Base sandbox snapshot` region) (`not_started`, `building`, `failed`, `exhausted`, `ready`) and as a badge with a short time or retry line. A failed build's error shows in a block under the row. Local, with seeded rows.
- `base-again` starts `buildBaseSnapshot` from the `Build again` button when reconcile stopped retrying. Local for the queued start: the local worker has no `buildBaseSnapshot`, so its run fails and no build row appears. A real build is deployed only.
- `base-reconcile` starts the build from the minute tick. Deployed only, because the local worker does not register `reconcile` or `buildBaseSnapshot`.

## How to get to it (user POV)

- Open `/health` as the owner and select the `Snapshots` row (or press `5`). The row sits at the top of its detail card. The `Snapshot builds` bars under the checks list show every build's result.

## Driving it with Playwright

Preconditions:

- Baseline from the README.
- The local factory seeds a `ready` row the first time any task runs, so drive the card before you start a job, or delete the rows first.

- **Not started.** With an empty `base_snapshots` table, open `/health`. The card reads `Not started`.
- **Other states.** Insert rows with `createDatabase(DATABASE_URL)` and `schema.baseSnapshots` from a script under `.verify/current/`, because `db.sh` is read-only. A `building` row needs `lease_owner` and `heartbeat_at`, a `failed` row needs `error` and `finished_at`, and a `ready` row needs `snapshot_id` and `finished_at`. Reload `/health` after each insert and read `[data-base-snapshot]`.
- **Build again.** With 3 `failed` rows for one hash and group, click the `Build again` button. While the start is on its way the button reads `Starting…`, is disabled and has `aria-busy`, so a second click sends nothing. The URL becomes `/health?base=not_started` locally, the page opens on Snapshots with `The build could not start. Try again.` on screen, and `logs/workflows.log` shows `Task Not found: local/buildBaseSnapshot`.

## Gotchas

- The dashboard cannot hash `base.sh`, so the row describes the newest row's provision. After a deploy that changes `base.sh`, it shows the old provision until reconcile starts the new build, within 5 minutes (the next minute the cron finds due).
- Seeding rows breaks the README rule that a proof takes the owner's path. Report the card states as proven from seeded rows, and the reconcile start as not verified locally.
