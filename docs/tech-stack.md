# Software Factory V2: Tech Stack

Status: living reference. Last verified against package.json files on 2026-12-23.

Companion to [prd.md](../prd.md) and [architecture.md](architecture.md). The baseline is V1's stack, with Neon, Vercel, Modal and T3 replaced by software that runs on one Ubuntu host.

Incus on ZFS runs the agents' sandboxes and their snapshots, Postgres holds the state and the task queue, and systemd runs the dashboard, the worker, the egress gateway and the one-minute reconcile timer. [The host](#the-host) lists how the code reaches each one.

This page names version families, not pins. The `package.json` files at the root, in `apps/` and in `packages/` are the source of truth for versions. Every dependency there is pinned exactly, with no `^` or `~` range. The root `package.json` pins Bun in its `packageManager` field. `packages/sandbox/provision/base.sh` pins the tools in the sandbox base snapshot.

## Runtime and tooling

| Choice | Use | Why |
|---|---|---|
| **TypeScript 5** (strict) | Everything | Same as V1 |
| **Bun 1.x** | Package manager, workspaces, scripts, test runner, local dev | Same as V1. Fast installs and tests |
| Production runtime | **Worker, reconcile and egress gateway: Bun**, `/usr/local/bin/bun` in the systemd units. **Web: Node 24**, through `next start` | Shared packages avoid Bun-only APIs (`bun:sqlite`, `Bun.serve`), so the dashboard can import them under Node |
| **zod 4** | Every boundary: webhooks, events, ACP payloads, recipe, settings, env | Same as V1 |
| **ESLint 9** + `typescript-eslint` boundary rules in `eslint.config.js` | Keeps `packages/core` and `packages/events` pure, keeps the sandbox-side driver away from credentials, and stops `apps/web` from importing write paths | V1 had a lint-boundary regression; keep it |

## Web (dashboard)

| Choice | Use |
|---|---|
| **Next.js 16** (App Router) | Dashboard, server actions, route handlers for webhooks and SSE |
| **React 19** | UI |
| **Tailwind CSS 4** + **coss ui** on **Base UI** (`@base-ui/react`) | Theme tokens and primitives from the coss registry, installed with the shadcn CLI. One blue accent (`--primary`, `--ring`); stage colours are `--stage-*` tokens in `globals.css` |
| **lucide-react** | Icons |
| **motion** | Board transitions |
| **next-themes** | Dark/light |
| ASCII accents | Our own glyph primitives in `apps/web/src/components/ascii/`: a static block-letter mark and box-drawing art, and a sweeping indeterminate bar. They stay monochrome and hold a still frame under reduced motion. The asciicn registry was measured and not installed: its loader and progress bar alone added 11.6 KB gzip to `/inbox` and its engine fails our strict type check |
| Diff tab | Our own review in `apps/web/src/components/job/diff.tsx` and `apps/web/src/components/job/review/`. No diff library is installed |
| Forms | No form library is installed |
| Chat/timeline UI | Built on the coss primitives. The timeline renders *factory events*, not AI SDK messages, so we own the component |
| SSE | Native `ReadableStream` route handlers, `EventSource` in the browser |

## Auth

| Choice | Use |
|---|---|
| **Better Auth** | Sessions, GitHub OAuth, Drizzle adapter (`apps/web/src/auth.ts`) |
| `@better-auth/passkey` | Passkeys added after a GitHub sign-in, on `@simplewebauthn`. The browser client is `apps/web/src/lib/auth-client.ts` |
| Owner | One owner per deployment. `FACTORY_OWNER_GITHUB_LOGIN` names the owner, and the `owner_binding` table pins that GitHub account on first sign-in |

## Data

| Choice | Use |
|---|---|
| **Postgres 17** | All durable state, and the task queue (`task_runs`) |
| **Drizzle ORM** + **drizzle-kit** | Schema, migrations, queries (same as V1) |
| **pg** (node-postgres) | Driver. Pooled for web, direct for migrations |
| Postgres `LISTEN`/`NOTIFY` | Live updates. `packages/db/src/store.ts` calls `pg_notify('events', ...)`, and `apps/web/src/services.ts` holds one `LISTEN` connection per process |

No Key Value instance or Redis client is part of the stack.

## The host

| Choice | Use |
|---|---|
| **Incus** (6.0 LTS or newer) | Sandboxes. `packages/sandbox/src/incus` calls its REST API over a unix socket or HTTPS with a client certificate, using `node:http` and `node:https`. No Incus client library is installed |
| **ZFS** | The Incus storage pool. A snapshot of a sandbox is a ZFS snapshot, and a sandbox made from it is a clone |
| **Postgres task queue** | `packages/db/src/task-queue.ts` claims rows with `FOR UPDATE SKIP LOCKED`, and `apps/workflows/src/queue` runs them. No queue library is installed |
| **systemd** | Services and the one-minute timer, in `deploy/systemd` |

## Integrations

| Choice | Use |
|---|---|
| **GitHub App** over the REST API | `packages/github` calls `api.github.com` with `fetch`. It signs the App JWT and verifies webhook HMACs with `node:crypto`. No Octokit package is installed. Installation tokens, PRs, merges, reverts, comments, webhooks and the App manifest flow live there. The App's credentials are stored in the `github_app` table |

Planned, not installed: Linear and Slack sources. Neither has a package or a dependency yet.

## Sandbox side (the base snapshot)

`packages/sandbox/provision/base.sh` provisions the base sandbox snapshot on Debian 12. `build-incus-image.sh` runs it into the Incus image every builder sandbox starts from. Its pins live in that script, not in a `package.json`.

| Choice | Use |
|---|---|
| Base snapshot | Built by `base.sh` and captured as a ZFS snapshot inside the sandbox group (`packages/sandbox/src/base-snapshot.ts`). No Dockerfile is involved |
| **@agentclientprotocol/sdk** (ACP TypeScript SDK) | Installed in the snapshot for the harness adapters |
| **Claude Code** via `@agentclientprotocol/claude-agent-acp` | Harness (the adapter bundles the Claude Agent SDK) |
| **Codex** via `@agentclientprotocol/codex-acp` | Harness |
| **Cursor CLI** (`agent --force --approve-mcps acp`) | Harness, from a checksummed tarball |
| **Grok Build** (`grok agent --always-approve stdio`) | Harness, from `@xai-official/grok` |
| **Docker**, rootless, with Compose and Buildx | Containers for the agents' test suites, in virtual machine sandboxes only. The packages come from Docker's own Debian repository, each pinned by version and checksum, because Debian 12 ships Docker 20.10 without Compose |
| **chrome-headless-shell** (Chrome for Testing) and **agent-browser** | The agents' headless browser, driven from the shell. The shell comes from a checksummed zip, `agent-browser` from npm ([spike 06](archive/spikes/06-agent-browser.md)) |
| **pstack** (`michael-denyer/pstack-claude`, MIT) and the factory skill | The agents' skills: `poteto-mode`, its workflow skills and its principles, fetched from GitHub by pinned commit with their licence files, plus the factory's own rules skill, which ships in the driver bundle and the driver writes each turn. Claude loads them as local plugins, Codex, Grok and Cursor from `~/.agents/skills` ([spike 07](archive/spikes/07-pstack-in-sandboxes.md)) |
| Driver bundles | `driver.mjs` and `report-mcp.mjs`, built by `bun run build:driver` and uploaded per turn. `report-mcp` is the `factory-report` MCP server, written against the protocol directly with no MCP SDK |
| git, no `gh` | The agent has no `gh` and no GitHub write token. PR actions go through `factory-report` tools |

`packages/driver/src/bin/harness.ts` holds the command and credentials for each harness.

## Testing

| Choice | Use |
|---|---|
| `bun test` | Unit and integration tests across `apps/`, `packages/` and `tests/` |
| Throwaway Postgres | `packages/testing/src/postgres.ts` starts a `postgres:17` container in Docker. Only `SKIP_DB_TESTS=1` skips those tests |
| Fakes in `packages/testing` | GitHub (`github.ts`, `git-http.ts`), Sandbox (`sandbox.ts`, `local-sandbox.ts`), the Incus REST API (`incus.ts`) and an ACP agent (`fake-acp.ts`), so the pipeline runs with no network. There are no Linear or Slack fakes |
| Repo checks in `tests/` | Doc links, lint boundaries and version pins |

`packages/testing/src/redis.ts` can start a throwaway Redis, but no test calls it.

## Explicitly not used

- **Neon** (Postgres, Auth, Realtime, Functions), replaced by Postgres on the host, Better Auth, Postgres `LISTEN`/`NOTIFY` and the dashboard process.
- **Render** (Web Service, Workflows, Sandboxes, Cron Job, Postgres), replaced by the host above. The [archive](archive/README.md) keeps the measurements the factory made on it.
- **Firecracker**. Incus offers KVM virtual machines through the same API as containers.
- **Vercel**, replaced by `next start` under systemd.
- **Modal**, replaced by Incus.
- **T3 Code**: the harness abstraction is ACP, threads are ACP sessions plus sandbox disk, and the UI is the dashboard.
- **The Mac runner and launchd**, replaced by the task queue and a systemd timer.
