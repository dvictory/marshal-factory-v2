# Health

`/health` shows every signed-in person why jobs might stall. It follows devl's status console. The header carries one overall pill (`Everything is working` or `N need attention`). The `Checks` list holds five rows: Sources, Provider connections, Sandboxes, Reconcile and Snapshots. Each row carries a status dot, `Warning` or `Problem` when it is not ok, a one-line reading and when it was last updated. Selecting a row shows its detail card beside the list (under it on a phone): the level, the reasons behind it, its readings and the owner's fix link. The page opens on the worst check, or on Snapshots when `?base=` carries a base build notice, which then leaves the URL so a reload or Back does not show it again. A focused row shows the focus ring; the selected row has the blue left bar. Provider connections with only the server's key read `–` under Updated, and their detail has no Updated line. The Reconcile row counts its steps as ran, failed and not due. Under the list, `Snapshot builds` draws the newest 90 builds of the base image and of each enabled repo's warm snapshot as bars, after devl's uptime bars, with each image's state (a warm snapshot takes the state `/repos` shows, from the overview's `state`: `Stale` for a ready snapshot left only on an older base, and `Retired` only when no usable snapshot is left) and the share of builds that succeeded. Hovering or arrowing over a bar (←, →, Home, End, Esc, listed in the `?` sheet under `Health build chart`) shows the build's start in UTC, its duration and result, and for an owner the first line of a failed build's error. `healthOf` in `packages/core/src/health.ts` decides the levels from the readings that `healthReadings` in `apps/web/src/health-readings.ts` loads. The `reconcile` workflow task writes the tick and sweep readings to the `heartbeats` table. Owners also see fix links, the GitHub App's webhook state (a sentence in the Sources detail only when the webhook points here; any other state is one of the check's reasons, said once), and in Snapshots the base snapshot row with a failed build's error and `Build again` ([Base snapshot](./base-snapshot.md)). The Sandboxes, Reconcile and Snapshots descriptions name what the host runs: live Incus sandboxes, the queue task a systemd timer starts when something is due, and the base image as a Render sandbox snapshot. The sidebar has a `Health` link for everyone.

## Sub-features

- `health-sections` are the five rows of the `Checks` listbox, each an `option` named `<title>, <level>` with `data-level` (`ok`, `warn`, `error`). Click a row, press its number (`1` to `5`) or `J`/`K` from anywhere on the page, or move with the arrows inside the list, to select it. The selected row's detail is a `region` named after its title, with `data-section` and `data-level`. The other four detail regions stay in the page, hidden. The reasons are the `li` items under `[data-reasons]`. The header pill carries `data-overall`. Local.
- `health-sources` lists one row per source that recorded a delivery, plus GitHub, and Linear or Slack once its `source_connections` row exists, when it has none, as `[data-source]`. Each row shows the last delivery's event, verdict, age and the count in the last 24 hours. A Linear or Slack delivery shows up without a code change, because the read asks for every source in `SOURCES`. Local, with a signed webhook to `/api/github/webhook`.
- `health-hook` is the owner's `[data-hook]` line (`no_app`, `here`, `elsewhere`, `missing`, `unknown`), read live from GitHub's `/app/hook/config`. It holds a sentence only for `here`; the other states are a reason in the list above it. Members get no hook line, and the page makes no GitHub call for them. Local, through the fake GitHub.
- `health-readings` are the Sandboxes and Reconcile rows: live sandboxes in the factory's group against the group's `concurrencyLimit`, the last tick's steps, and the last sweep. Local only from readings the check writes, because `reconcile` is not registered locally.
- `health-builds` is the `Snapshot builds` region, one `[data-image]` row per image (`base`, or the repo name). It reads `base_snapshots` and `warm_snapshots` through `snapshotHistory`. Local, with seeded rows.
- `health-fix-links` are the owner's `[data-fix]` links to `/setup/github-app`, `/settings/harnesses` and `/repos`. Local.
- `health-nav` is the sidebar `Health` link, shown to owners and members. Local.

## How to get to it (user POV)

- Click `Health` in the sidebar.

## Driving it with Playwright

```sh
bun .claude/skills/verify/checks/health.ts
```

The check selects a row before it reads that row's detail region, as the owner would.

1. The check clears `heartbeats`, serves the fake GitHub with no webhook, and opens `/health` through the sidebar link. Reconcile is `error` with `data-tick="never"`, Sandboxes is `warn`, Sources is `error` with `data-hook="missing"`, and the owner sees the Sources and Provider connections fix links. Snapshots offers `Open Repositories` only while a warm snapshot is not ready, since Repositories cannot fix the base image; a check without a configuration reading time (Provider connections on the server key alone) shows `–` for Updated, not `never`.
2. It points the fake App's webhook at the run and sends a signed `discussion` delivery. It then writes a 5-minute-old sweep that fills the group (4 of 4) and a tick whose `sweep` step has failed for 10 minutes, through `recordHeartbeat`. After a reload, the GitHub row shows `discussion.created`, Sources is `ok`, Sandboxes is `error`, and Reconcile is `error` with the stale tick and the repeated failure as reasons. The owner's `sweep` step row shows the failure's message.
3. It writes a fresh healthy reading, then an older full one. Sandboxes and Reconcile read `ok`, which proves an older write does not replace a newer reading.
4. It clears hubot's seat (`freshSeat`), invites `hubot` through `/members`, and opens `/health` as hubot. Hubot sees the same readings and the last delivery, but no fix links and no hook line. The check then writes a sweep whose group is `not_listed` and a tick whose `sweep` step failed for the first time. Hubot's step row shows the error class and not the message, Reconcile is `warn`, and Sandboxes is `warn`. Last, it writes a tick a minute later whose `sweep` step skipped the minute and carries a streak of two failures 10 minutes apart. The row reads `last run failed` with the class, and Reconcile is `error`.
5. Neither browser log has a page error or a 5xx.

## Gotchas

- The local factory registers no `reconcile` task, so the Sandboxes and Reconcile readings come from the check's own `recordHeartbeat` calls, the function `reconcile` calls. `apps/workflows/src/reconcile/reconcile.test.ts` proves that `reconcile` writes them.
- Snapshots stays `warn` on a fresh run until a job makes the local workflows server seed a ready base snapshot.
- `/api/health` is a separate public liveness probe that only pings the database. This page does not change it.
