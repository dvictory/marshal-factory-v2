# Slack

The owner connects a Slack app on `/setup/slack`: the page shows the app manifest with this factory's URLs, takes the bot token, signing secret, client id and client secret, and a notification destination. `connectSlack` checks the token with `auth.test` and stores the workspace. A linked owner or member then files jobs with `/factory` or the *Send to factory* message shortcut. Slack's requests reach `/api/slack/commands` and `/api/slack/interactions`, which verify the signature, check the workspace, and act only as a linked factory user.

## Sub-features

- `slack-checklist` lists `Connect Slack` as the last setup step under `Optional` (`data-optional`), not counted in the steps left, and marks it done once the connection is `connected`. Local.
- `slack-saved-activity` records `Connect Slack` as one `source.saved` on `source:slack`, which names no credential, and `/activity` lists `octocat saved the connection to Slack`. Local.
- `slack-manifest` shows the manifest in `[data-manifest]` with `/api/slack/commands`, `/api/slack/interactions` and `/account/link/slack/callback` under this factory's base URL, with a `Copy the manifest` button and `Download the manifest`. The app is named `Marshal Factory`. Local.
- `slack-save` saves the four credentials sealed with state `connecting` and starts `connectSlack`. Local for the save. `connectSlack` is not registered locally, so its queued run fails and the row stays `connecting` until the check runs it in-process against the saved row with `FakeSlack`. A save with several bad fields names each under its field in one submit.
- `slack-connected` shows `[data-slack-state="connected"]` and the workspace name. Local.
- `slack-destination` changes only `config.notify` with `Save destination`. Local.
- `slack-health` shows why notifications are off (`[data-slack-blocked]`: a refused channel or an owner with no Slack link), how many are stuck (`[data-slack-stuck]`) and the last delivery error (`[data-slack-last-error]`). Local, from seeded rows; `slackSync` is not registered locally, and its behavior against `FakeSlack` is covered by `apps/workflows/src/slack/slack-sync.test.ts`.
- `slack-command` answers a signed `/factory` from a linked user with the composer, an unlinked user with the link prompt (no Slack id in it), and a bad signature with 401. Local, by posting signed requests to the public routes.
- `slack-health` lists the recorded requests on `/health` as the Slack source's deliveries (`delivery:slack:<trigger id>`), with `slack.command` as the last event. Local.
- `slack-file` files the job as the linked user and replaces the composer through the `response_url`. Covered by `apps/web/src/slack/handler.test.ts`: locally the reply would go to `hooks.slack.com`, which the check does not call.
- `slack-act` turns a press on a notification into the dashboard inbox's intent as the linked user, one intent per press (`trigger_id`), records the press time on the row, and replaces the message with a pending line until the item changes or 3 minutes pass. Covered by `apps/web/src/slack/act.test.ts`; the local run posts no notifications, because `slackSync` is not registered locally.
- Real Slack (the manifest accepted, the slash command, the shortcut, Sign in with Slack) is not verifiable locally. The PR's manual check covers it.

## How to get to it (user POV)

- Open `Setup` in the sidebar, then `Connect Slack`, or go to `/setup/slack`.
- Fill `Bot User OAuth Token`, `Signing Secret`, `Client ID` and `Client Secret`, pick `Send notifications to`, and click `Connect Slack`.
- A refused save keeps every pasted value, marks the field it is about `aria-invalid`, focuses it, and says why in the card's footer. The page sits in the dashboard shell under `Setup > Slack`, and re-reads itself every few seconds while the token is being checked.
- Later, change `Send notifications to` and `Channel ID` under `Notifications` and click `Save destination`.

## Driving it with Playwright

Preconditions: the baseline, on a run where Slack is not yet connected. `bun .claude/skills/verify/checks/slack.ts` runs every local sub-feature and writes `composer.json` and `link-prompt.json` (the Block Kit replies) to its evidence folder.

- `page.locator('li[data-step="slack"]')` is the checklist row; read its `data-state`.
- `page.getByLabel("Bot User OAuth Token")` and the other labels fill the form. `getByRole("button", { name: "Connect Slack" })` submits; read the `[role=status]:not(svg)` inside `getByRole("form", { name: "Slack credentials" })`. The destination form is `Slack notifications`.
- `page.locator("[data-slack-state]")` holds the connection state.
- Signed requests come from `FakeSlack` (`packages/testing/src/slack.ts`), built with the run's `VERIFY_BASE_URL` as origin and posted with `fetch`, no cookie.
- `db.sh rows "select state, config from source_connections"` shows the row; `inbound` and `outbound` are sealed.

## Gotchas

- The check saves FakeSlack's signing secret, so run it before anything else seeds a Slack connection, or after `down.sh` and `up.sh`.
- The account-links check seeds its own Slack row with another team id and signing secret. Run the two on separate runs.
