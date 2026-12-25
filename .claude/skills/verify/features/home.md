# Home

`/` is one centered composition for starting a job, adapted from devl's `assistant-start` screen: an animated orb, a greeting, the prompt box, the repository tray under it, and four starting points as pills. The composer submits the job ([New job](./new-job.md)). The header band holds one link to the Inbox. Home has no stats, no lists and no board. While a required setup step is left, the owner sees one quiet line under the greeting; the full progress lives in the sidebar card ([Setup checklist](./setup.md)), the base snapshot status on `/health` ([Base snapshot](./base-snapshot.md)), and the counts on `/spend` and `/jobs`.

## Sub-features

- `home-greeting` reads `Good morning`, `Good afternoon` or `Good evening` with the signed-in login, from the browser's clock (`dayPartAt`: 5 to 12, 12 to 18, else evening). The server renders `Hello` and the browser swaps the part of the day in before the fade-in shows it. The orb above it speeds up while a start is pending. Local.
- `home-needs-you` is the link in the header band. It reads `<n> need you` (`1 needs you`) in blue while the Inbox holds items, the same count as the sidebar `Inbox` badge, and `Inbox clear` in muted text at 0. It carries `data-needs-you=<n>` and opens `/inbox`. It updates live from the board feed. Local.
- `home-setup` is the line under the greeting for the owner while a required setup step is left: a blue dot, `Setup <done>/<total>` and `Next: <step title>`, linking to that step's page. It carries `data-setup-nudge=<href>`. It points at the step `/setup` marks next (`nextSetupStep`, through `homeSetupStep` in `home-model.ts`), so the two never disagree. It hides when that step is `File the first job`, which the composer itself is for, and never shows for optional steps or members. Local.
- `home-tray` is the strip under the prompt box. It holds the `Repository` radio group, one pill per enabled repository, and `Manage`, a link to `/repos`, for the owner. The row wraps on a narrow screen, and a long repository name truncates inside its pill. The checked pill turns blue with a check mark. One enabled repository starts checked. With more, none is checked until the owner picks one. Picking a repository resets `Harness` and `Model` to its preset. Local.
- `home-starters` is the `Starting points` group under the tray, shown while `Task` is empty or blank and hidden (keeping its space, so the centered composer does not move) once it holds text; as a long task grows the box, the hidden group gives up that height, so the box grows downward and its top stays put: Fix a bug, Add tests, Build a feature and Upgrade a dependency. A click types the starter's template into `Task`, focuses it and selects the bracketed placeholder to type over. Recent jobs are reachable through ⌘K. Local.
- `home-blank` refuses an empty or blank task in the browser, with no request: `Describe the task first.` under the box (the same place and words as the server's refusal), and the box marked invalid until the next keystroke. The box has no `required`, so the browser shows no bubble of its own. Local.
- `home-placeholder` rotates four example tasks in the empty `Task` box every 3.2 s. It wraps to up to three lines on a phone. It stops while the box holds text or the browser asks for reduced motion. The examples are decorative and hidden from assistive tech. Local.
- `home-host` is one faint line under the starting points, below the composer: `Agents run in Incus sandboxes on this factory's own host.` It shows only with the composer, not on the empty state. Local.
- `home-keys` focuses `Task` on `/` or `c` when focus is not in a field, a menu or a dialog. A held key or a key pressed during IME composition does nothing. Enter in `Task` starts the job, except during IME composition or while a start is pending. While a start is pending, `Task` is read-only and the radio groups and `Model` ignore changes, so nothing typed then is lost. Local.

## How to get to it (user POV)

- Open `/`, or choose `Home` or the `Marshal Factory` link in the sidebar.
- Choose `New job` in the command palette (⌘K). It opens `/` and focuses `Task`.

## Driving it with Playwright

Preconditions:

- Baseline from the README. `scripts/seed.sh` leaves five Inbox items and four dashboard titles for the pills.

- **Needs you.** After `checks/new-job.ts`, `getByRole("link", { name: /^\d+ needs? you$/ })` has `data-needs-you` of at least 1. A click opens `/inbox`, where `getByRole("region", { name: "Inbox items" })` lists the task. The check asserts both.
- **Repository.** `repoPill(page, <repo>)` from `scripts/drive.ts` is the pill in `getByRole("radiogroup", { name: "Repository" })`. `composerPreset(page)` reads the harness and model ids the form would post.
- **Starting points.** Click a pill in `getByRole("group", { name: "Starting points" })`. `Task` holds the template once the typing settles, with the bracketed part selected.
- **Keys.** Click the page background, press `/`, and `Task` has focus. Type, press Shift Enter, and the value holds a newline and the URL stays `/`.

## Gotchas

- The orb and placeholder are animated. Wait about 1 s after load before a screenshot, or the greeting is still fading in.
- The greeting follows the browser's clock, so a screenshot taken at night reads `Good evening`.
- In `next dev`, the Next.js indicator sits over the sidebar's account row in screenshots. `next start`, which `up.sh` runs, has none.
