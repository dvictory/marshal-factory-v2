# Sign-in and the owner gate

The owner named at deploy (`FACTORY_OWNER_GITHUB_LOGIN`) and the members the owner invited can use the dashboard. A signed-out visitor is sent to `/sign-in` from every page, and every API and live stream answers 401. The first owner sign-in binds the owner to that GitHub account id. An invited login joins through its invite link ([members](./members.md)), and every other account is refused.

One admission check decides this. `admit()` in `apps/web/src/auth.ts` runs in the proxy, the live streams and the lens route. Pages and server actions call `requirePrincipal()`, or `requireCan(action)` for owner-only surfaces, from `apps/web/src/principal.ts`. They share one admission per request (React `cache()`), so a layout and its page run it once. A Better Auth `session.create.before` hook runs the same rule through `admitUser()`, so no session is ever created for a person who is not admitted.

## Sub-features

- `auth-redirect` sends every dashboard page to `/sign-in?next=<path>` when signed out, and sign-in returns to that path. Local.
- `auth-401` answers 401 on `/api/board/stream`, `/api/activity/stream`, `/api/jobs/<id>/stream` and `/api/jobs/<id>/lens/<kind>` when signed out. Local.
- `auth-public` leaves `/api/health`, `/api/github/webhook` and the app icons `/icon.svg` and `/apple-icon.png` public, so the sign-in tab shows the favicon. Local.
- `auth-bind` binds the owner on first sign-in. Local (`up.sh` does it, and `doctor.sh` checks the binding).
- `auth-refuse` refuses a GitHub account that is neither the owner nor a member and leaves no session behind. Local.
- `auth-no-linking` refuses a GitHub account whose verified email matches an existing user with `account_not_linked`, instead of attaching it to that user. Covered by `apps/web/src/auth.test.ts`; the local sign-in script cannot set a GitHub email.
- `auth-refuse-invite` explains `invite_invalid` and `invite_expired` on `/sign-in/error`. Local ([members](./members.md)).
- `auth-signout` ends the session with `Sign out`. Local.
- `auth-owner-nav` shows `Repositories` and `Settings` in the sidebar only to a role that may `change_settings`. Inside Settings, `General`, `Harnesses` and `Integrations` need `change_settings`, `Members` needs `manage_members`, and `Account` is open to everyone. The owner sees every section, a member only Account. Local.
- `auth-passkey` lets a signed-in person add a passkey on `/settings/account`, sign in with it from `/sign-in`, and remove it, after which it no longer signs in. A passkey whose user is no longer admitted gets no session and lands on `/sign-in/error?error=<reason>`. Removing a member, or an owner rebind to another GitHub account, deletes their passkeys. A passkey must verify the user, so the virtual authenticator needs `isUserVerified: true`. Adding one needs a session under a day old. `generate-authenticate-options` and `verify-authentication` answer 429 past 10 requests a minute from one IP. Local, with a Chrome virtual authenticator. The relying party id is the hostname of `VERIFY_BASE_URL`, which `up.sh` sets to `localhost`.

## How to get to it (user POV)

- Open any page while signed out.
- Open the account menu (the login at the bottom of the sidebar) and choose `Sign out`.
- Open the account menu and choose `Account`, then `Add passkey`. Later, on `/sign-in`, choose `Sign in with a passkey`.

## Driving it with Playwright

Preconditions:

- Baseline from the README. `bun .claude/skills/verify/checks/auth-gate.ts` runs the first three sub-features.

- **Redirects and 401s.** `openDashboard("auth", { as: "anonymous" })`, then `page.goto` each page and `page.request.get(path, { maxRedirects: 0 })` each stream. Pages land on `/sign-in`, streams return 401, and `/api/health` returns 200.
- **Refused account.** Before any invite, run `bun .claude/skills/verify/scripts/sign-in.ts /tmp/hubot.json hubot` with the run's env loaded (`set -a; . .verify/current/env; set +a`). It exits 1 with `sign-in as hubot was refused: 302 /sign-in/error?error=not_invited`. `db.sh sql "select count(*) from sessions"` is unchanged.
- **Sign out.** As the owner, click `getByRole("button", { name: "Sign out" })`. The page lands on `/sign-in`, and a reload of `/` redirects again.
- **Passkey.** `bun .claude/skills/verify/checks/passkey.ts` runs it. It attaches a CDP virtual authenticator (`WebAuthn.enable`, then `WebAuthn.addVirtualAuthenticator` with `protocol: "ctap2"`, `transport: "internal"`, `hasResidentKey`, `hasUserVerification`, `isUserVerified` and `automaticPresenceSimulation`). On `/settings/account` it fills `getByRole("textbox", { name: "Passkey name (optional)" })`, clicks `Add passkey`, and waits for the name in `getByRole("list", { name: "Passkeys" })`. It signs out, clicks `Sign in with a passkey`, and lands on `/` with the `Account` link reading `octocat`. It then clicks `Remove <name>`, signs out, and the next passkey sign-in shows an alert on `/sign-in` that the factory does not know that passkey. It pairs each step with `db.sh rows` on `passkeys` and `sessions`, and signs the owner back in at the end.
- **Passkey refused by admission.** The sign-in page sends a 403 from `verify-authentication` to `/sign-in/error?error=<reason>`. To see it locally, add a passkey, sign out, and point `owner_binding.github_id` at another id with `docker exec` and `psql` (`db.sh` is read-only). `Sign in with a passkey` then lands on `/sign-in/error?error=owner_account_mismatch` and `sessions` stays empty. Restore the id afterwards.

## Gotchas

- The sign-in helper fakes GitHub's OAuth responses inside its own process. The dashboard never calls GitHub, so no GitHub OAuth app is needed.
- The passkey sign-in routes are rate-limited per IP (10 a minute each, in memory). Rerunning `checks/passkey.ts` many times within a minute gets a 429 alert on `/sign-in`; wait a minute or restart the web service.
- A virtual authenticator lives in one browser context. `openDashboard` opens a new context per check, so add the passkey and sign in with it in the same check.
- Chrome refuses an IP address as a relying party id. Open the run at `localhost`, as `VERIFY_BASE_URL` does, never at `127.0.0.1`.
- Sign-out deletes the session row. Run `sign-in.ts .verify/current/owner.json` again before you drive as the owner.
