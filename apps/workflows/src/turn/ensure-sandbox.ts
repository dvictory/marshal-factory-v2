import { type CredentialSource, type RepoFullName, SANDBOX_IDLE_TAIL_MS, type SandboxId, sandboxCredential, type SnapshotId, type TurnProgress } from "@factory/core";
import { loadTurnProgress, recordTurnFact } from "@factory/db";
import type { NetworkPolicy, SandboxInfo, SandboxStatus } from "@factory/sandbox";
import { FACTORY_ROOT } from "@factory/driver/host";
import { randomBytes } from "node:crypto";
import { Refused } from "../failure";
import { createFromReadySnapshot, readySnapshot, type WarmFor } from "../snapshot-sandbox";
import type { CloneCredential, GitHubBlock, TurnDeps, WorkspaceSource } from "./deps";

const q = (arg: string) => `'${arg.replaceAll("'", `'\\''`)}'`;

export const ALIVE: SandboxStatus[] = ["creating", "running", "suspending", "suspended", "resuming"];
const IDLE_TIMEOUT_SECONDS = SANDBOX_IDLE_TAIL_MS / 1000;
/** The longest a sandbox may live (30 days). A snapshot-born sandbox would otherwise inherit the builder's short timeout, and later turns of the attempt reuse it after long waits. */
export const JOB_SANDBOX_TIMEOUT_SECONDS = 30 * 24 * 3600;

export type Attach = { kind: "attached"; sandboxId: SandboxId } | { kind: "no_snapshot" };

/** The pinned recipe's warm snapshot, when the attempt pinned one. */
export const warmOf = (p: Pick<TurnProgress, "job" | "setup">): WarmFor => (p.setup.state === "none" ? null : { repo: p.job.repo, recipeHash: p.setup.recipe });

/**
 * The sandbox does not say which snapshot a sandbox came from, so one adopted after a crash before `sandbox.attached` records
 * the snapshot a create would pick now.
 */
export async function attachSandbox(deps: TurnDeps, p: TurnProgress, name: string, policy: NetworkPolicy, credential: CredentialSource): Promise<Attach> {
  const [alive] = await deps.sandboxes.listFirstPage({ name, status: ALIVE });
  let sandbox: SandboxInfo;
  let snapshotId: SnapshotId;
  if (alive) {
    sandbox = alive;
    const current = await readySnapshot(deps, warmOf(p));
    if (!current) return { kind: "no_snapshot" };
    snapshotId = current.snapshotId;
  } else {
    const made = await createFromReadySnapshot(deps, { name, networkPolicy: policy, env: deps.sandboxEnv, idleTimeoutSeconds: IDLE_TIMEOUT_SECONDS, timeoutSeconds: JOB_SANDBOX_TIMEOUT_SECONDS }, warmOf(p));
    if (made.kind === "no_snapshot") return made;
    ({ sandbox, snapshotId } = made);
    deps.log("sandbox created", { name, sandboxId: sandbox.id, from: made.from, snapshotId });
    await deps.crash("after-create");
  }
  if (sandbox.status === "creating") await deps.sandboxes.waitUntilRunning(sandbox.id);
  const made = alive ? alive.networkPolicy : policy;
  const served = sandboxCredential(p.job.harness, credential, made.type === "allow-list" ? made.hosts : "all");
  await recordTurnFact(deps.db, p, { kind: "sandbox_attached", name, sandboxId: sandbox.id, snapshotId, credential: served });
  if (!alive) {
    const now = (await loadTurnProgress(deps.db, p.turn.id)).sandbox;
    if (now.state === "attached" && now.sandboxId !== sandbox.id) {
      deps.log("another run attached first; terminating this run's sandbox", { name, mine: sandbox.id, winner: now.sandboxId });
      await deps.sandboxes.terminate(sandbox.id);
    }
  }
  return { kind: "attached", sandboxId: sandbox.id };
}

export type Prepared = { kind: "prepared"; path: string; baseSha: string; mode: WorkspaceSource["mode"] } | { kind: "blocked"; outcome: GitHubBlock };

export const TOKEN_LEFT_EXIT = 3;
export const NO_BRANCH_EXIT = 4;

/**
 * The lock, the token file and the root fetch's git dir live under the factory root, which the agent cannot write. In the
 * workspace a symlink it planted would point root's writes anywhere, and a directory at the lock path would stop the
 * script before the token file is removed.
 */
const privateDir = (deps: Pick<TurnDeps, "driver">) => `${deps.driver.root ?? FACTORY_ROOT}/git`;
const bundleDir = (deps: Pick<TurnDeps, "driver">) => `${deps.driver.root ?? FACTORY_ROOT}/bundles`;

export const ownDir = (dir: string, mode: "0700" | "0755") => [
  `install -d -m ${mode} ${q(dir)}`,
  `if [ -L ${q(dir)} ] || [ -z "$(find ${q(dir)} -maxdepth 0 -type d -user "$(id -u)" -perm ${mode.slice(1)})" ]; then echo ${q(`${dir} is not a directory only this user owns`)} >&2; exit 1; fi`,
];

const holdLock = (deps: Pick<TurnDeps, "driver">, key: string) => [...ownDir(privateDir(deps), "0700"), `exec 9>${q(`${privateDir(deps)}/${key}.lock`)}`, "flock 9"];

/** Every exit path removes the token file and, once the token was read, scans for it. */
function withToken(tokenFile: string, root: string, user: string | null, dir: string): string[] {
  const placesGitCanKeepIt = [q(root), "/etc/gitconfig", "/root/.gitconfig", "/root/.git-credentials", "/root/.config/git"];
  return [
    "scan() {",
    `  home=${user ? `$(getent passwd ${q(user)} | cut -d: -f6)` : ""}`,
    `  left=$(grep -rlsF -e "$token" ${placesGitCanKeepIt.join(" ")} \${home:+"$home"} 2>/dev/null || true)`,
    `  if [ -n "$left" ]; then rm -rf ${dir}; echo "$left" | head -5 >&2; exit ${TOKEN_LEFT_EXIT}; fi`,
    "}",
    `token_file=${q(tokenFile)}`,
    `trap 'st=$?; rm -f "$token_file"; if [ -n "\${token:-}" ]; then scan; fi; exit $st' EXIT`,
  ];
}

const authHeader = `export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=http.extraHeader GIT_CONFIG_VALUE_0="Authorization: Basic $(printf 'x-access-token:%s' "$token" | base64 | tr -d '\\n')"`;

export async function prepareWorkspace(deps: TurnDeps, p: TurnProgress, sandboxId: SandboxId): Promise<Prepared> {
  const { source } = deps;
  const access = source.mode === "clone" ? await source.access(p.job.repo) : null;
  if (access?.kind === "blocked") return access;
  const path = `/workspace/${p.job.key}`;
  const root = deps.workspace.rootInSandbox;
  const dir = q(`${root}/${p.job.key}`);
  const { user } = deps.workspace;
  const as = user ? `runuser -u ${q(user)} -- ` : "";
  const git = `9>&- ${as}git -c user.name=factory -c user.email=factory@localhost`;
  const owned = user ? `-o ${q(user)} -g ${q(user)} ` : "";

  if (source.mode === "scratch") {
    const baseSha = await runPrepare(deps, sandboxId, [
      "set -e",
      ...holdLock(deps, p.job.key),
      `[ -d ${dir} ] || install -d ${owned}${dir}`,
      `[ -d ${dir}/.git ] || ${git} -C ${dir} init -q -b main`,
      `${git} -C ${dir} rev-parse -q --verify HEAD >/dev/null || ${git} -C ${dir} commit -q --allow-empty -m 'factory scratch'`,
      `${git} -C ${dir} rev-parse HEAD`,
    ]);
    return { kind: "prepared", path, baseSha, mode: source.mode };
  }
  const checkout = await deps.sandboxes.exec(sandboxId, [...ownDir(privateDir(deps), "0700"), `test -d ${dir}/.git`].join("\n"));
  if (checkout.exitCode === 0) return { kind: "prepared", path, baseSha: await runPrepare(deps, sandboxId, ["set -e", ...holdLock(deps, p.job.key), `${git} -C ${dir} rev-parse HEAD`]), mode: source.mode };

  const credential = await source.mint(p.job.repo);
  try {
    const tokenFile = `${privateDir(deps)}/${p.job.key}.${randomBytes(6).toString("hex")}`;
    await deps.sandboxes.writeFile(sandboxId, tokenFile, credential.token);
    const tmp = q(`${root}/.${p.job.key}.clone`);
    const baseSha = await runPrepare(deps, sandboxId, [
      "set -e",
      ...withToken(tokenFile, root, user, dir),
      ...holdLock(deps, p.job.key),
      `token=$(cat ${q(tokenFile)}); rm -f ${q(tokenFile)}`,
      `if [ ! -d ${dir}/.git ]; then`,
      `  rm -rf ${tmp}`,
      `  install -d ${owned}${tmp}`,
      `  ${authHeader}`,
      `  if ! out=$(LC_ALL=C ${git} -c credential.helper= -c core.askPass= clone -q --single-branch --branch ${q(p.baseBranch)} -- ${q(credential.cloneUrl)} ${tmp} 2>&1); then`,
      `    echo "$out" >&2`,
      `    case "$out" in *"Remote branch ${p.baseBranch} not found"*) exit ${NO_BRANCH_EXIT};; esac`,
      "    exit 1",
      "  fi",
      "  unset GIT_CONFIG_COUNT GIT_CONFIG_KEY_0 GIT_CONFIG_VALUE_0",
      // GitHub's default branch may be another one, and then the clone leaves origin/HEAD unset.
      `  ${git} -C ${tmp} remote set-head origin ${q(p.baseBranch)}`,
      `  mv ${tmp} ${dir}`,
      "fi",
      `${git} -C ${dir} rev-parse HEAD`,
    ], { via: "clone", branch: p.baseBranch });
    return { kind: "prepared", path, baseSha, mode: source.mode };
  } finally {
    await revoke(deps, credential);
  }
}

const AGENT_CONFIG_OFF = ["core.hooksPath=/dev/null", "gc.auto=0", "maintenance.auto=false", "core.alternateRefsCommand=", "core.alternateRefsPrefixes=", "core.fsmonitor=false"]
  .map((c) => `-c ${c}`)
  .join(" ");

export type Refreshed = { kind: "refreshed"; baseSha: string } | { kind: "blocked"; outcome: GitHubBlock };

/**
 * The token never reaches a process running as the agent's user, which a process the agent left behind could read, nor
 * the checkout's config, whose insteadOf or proxy would send it elsewhere: root fetches the attempt's branch into its own mirror under
 * the factory root, and the agent's user takes the new commits from a bundle.
 */
export async function refreshBase(deps: TurnDeps, p: TurnProgress, sandboxId: SandboxId): Promise<Refreshed> {
  const { source } = deps;
  if (source.mode === "scratch") throw new Refused("a scratch workspace has no origin to fetch its base branch from");
  const access = await source.access(p.job.repo);
  if (access.kind === "blocked") return access;
  const have = p.workspace?.baseSha;
  if (!have) throw new Error(`turn ${p.turn.id} refreshes its base without a workspace`);
  const root = deps.workspace.rootInSandbox;
  const dir = q(`${root}/${p.job.key}`);
  const { user } = deps.workspace;
  // The checkout's config is the agent's: what it could run gets no lock fd, no stdout, and as few hooks as git allows.
  const agentGit = `9>&- ${user ? `runuser -u ${q(user)} -- ` : ""}git ${AGENT_CONFIG_OFF}`;
  const agentLog = q(`${privateDir(deps)}/${p.job.key}.agent.log`);
  const asAgent = (command: string) => [`if ! ${agentGit} -C ${dir} ${command} >${agentLog} 2>&1; then cat ${agentLog} >&2; exit 1; fi`];
  const { baseBranch } = p;
  const mirror = q(`${privateDir(deps)}/${p.job.key}.git`);
  const bundle = q(`${bundleDir(deps)}/${p.job.key}.bundle`);
  const credential = await source.mint(p.job.repo);
  try {
    const tokenFile = `${privateDir(deps)}/${p.job.key}.${randomBytes(6).toString("hex")}`;
    const ready = await deps.sandboxes.exec(sandboxId, ["set -e", ...ownDir(privateDir(deps), "0700")].join("\n"));
    if (ready.exitCode !== 0) throw new Error(`refresh_base could not make its private directory: ${ready.stderr.trim().slice(-500)}`);
    await deps.sandboxes.writeFile(sandboxId, tokenFile, credential.token);
    const baseSha = await runPrepare(
      deps,
      sandboxId,
      [
        "set -e",
        ...withToken(tokenFile, root, user, dir),
        ...holdLock(deps, p.job.key),
        ...ownDir(bundleDir(deps), "0755"),
        `token=$(cat ${q(tokenFile)}); rm -f ${q(tokenFile)}`,
        "export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null",
        `[ -d ${mirror} ] || git init -q --bare ${mirror}`,
        authHeader,
        `if ! out=$(LC_ALL=C git -C ${mirror} -c credential.helper= -c core.askPass= -c gc.auto=0 -c maintenance.auto=false fetch -q --no-tags -- ${q(credential.cloneUrl)} ${q(`+refs/heads/${baseBranch}:refs/heads/${baseBranch}`)} 2>&1); then`,
        `  echo "$out" >&2`,
        `  case "$out" in *"couldn't find remote ref"*) exit ${NO_BRANCH_EXIT};; esac`,
        "  exit 1",
        "fi",
        "unset GIT_CONFIG_COUNT GIT_CONFIG_KEY_0 GIT_CONFIG_VALUE_0",
        `sha=$(git -C ${mirror} rev-parse --verify ${q(`refs/heads/${baseBranch}^{commit}`)})`,
        `if [ "$sha" != ${have} ]; then`,
        `  if git -C ${mirror} merge-base --is-ancestor ${have} "$sha" 2>/dev/null; then since=^${have}; else since=; fi`,
        `  git -C ${mirror} bundle create ${bundle} ${q(`refs/heads/${baseBranch}`)} $since 2>/dev/null`,
        `  chmod 0644 ${bundle}`,
        ...asAgent(`fetch -q --no-tags ${bundle} ${q(`+refs/heads/${baseBranch}:refs/remotes/origin/${baseBranch}`)}`),
        `  rm -f ${bundle}`,
        "fi",
        ...asAgent(`update-ref ${q(`refs/remotes/origin/${baseBranch}`)} "$sha"`),
        `rm -f ${agentLog}`,
        `git -C ${mirror} rev-parse --verify ${q(`refs/heads/${baseBranch}^{commit}`)}`,
      ],
      { via: "fetch", branch: baseBranch },
    );
    return { kind: "refreshed", baseSha };
  } finally {
    await revoke(deps, credential);
  }
}

export type CheckoutDeps = Pick<TurnDeps, "sandboxes" | "driver" | "workspace" | "source" | "log">;

/** One commit of the job's repo, checked out at `<workspace root>/<key>` in a sandbox that only runs the recipe's checks. */
export interface CommitTarget {
  repo: RepoFullName;
  /** The job's key: a scratch workspace's commits are in the job's own checkout, on the same machine as a local run. */
  jobKey: string;
  key: string;
  sha: string;
}

export type CheckedOut = { kind: "checked_out" } | { kind: "blocked"; outcome: GitHubBlock };

/** The checkout at `<workspace root>/<key>` is the agent's once handed over, so its HEAD is read as the agent, with git's hooks off. */
export async function checkoutHead(deps: Pick<CheckoutDeps, "sandboxes" | "workspace">, sandboxId: SandboxId, key: string): Promise<string> {
  const { user } = deps.workspace;
  const read = await deps.sandboxes.exec(sandboxId, `9>&- ${user ? `runuser -u ${q(user)} -- ` : ""}git ${AGENT_CONFIG_OFF} -C ${q(`${deps.workspace.rootInSandbox}/${key}`)} rev-parse -q --verify HEAD 2>/dev/null`);
  return read.stdout.trim();
}

/** HEAD and every change git sees in the checkout, read as the agent: two equal reads mean nothing in between edited the tree. */
export async function checkoutState(deps: Pick<CheckoutDeps, "sandboxes" | "workspace">, sandboxId: SandboxId, key: string): Promise<string> {
  const { user } = deps.workspace;
  const git = `9>&- ${user ? `runuser -u ${q(user)} -- ` : ""}git ${AGENT_CONFIG_OFF} -C ${q(`${deps.workspace.rootInSandbox}/${key}`)}`;
  const read = await deps.sandboxes.exec(sandboxId, `${git} rev-parse -q --verify HEAD 2>/dev/null; ${git} status --porcelain=v1 -uall 2>/dev/null`);
  return read.stdout;
}

/**
 * Root fetches the one commit into a directory of its own, with the token in a file and a header as prepareWorkspace
 * does, and hands the tree to the agent's user only after the token is gone and scanned for. A retry that finds the
 * checkout at the commit mints no token.
 */
export async function checkoutCommit(deps: CheckoutDeps, sandboxId: SandboxId, target: CommitTarget): Promise<CheckedOut> {
  const { source } = deps;
  const root = deps.workspace.rootInSandbox;
  const dir = q(`${root}/${target.key}`);
  const tmp = q(`${root}/.${target.key}.fetch`);
  const { user } = deps.workspace;
  const rootGit = "9>&- git";
  if ((await checkoutHead(deps, sandboxId, target.key)) === target.sha) return { kind: "checked_out" };
  const handOver = [
    `${rootGit} -C ${tmp} -c advice.detachedHead=false checkout -q --detach FETCH_HEAD`,
    `[ "$(${rootGit} -C ${tmp} rev-parse HEAD)" = ${q(target.sha)} ]`,
    ...(user ? [`chown -R ${q(user)}:${q(user)} ${tmp}`] : []),
    `rm -rf ${dir}`,
    `mv ${tmp} ${dir}`,
  ];
  const begin = ["export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null", `rm -rf ${tmp}`, `install -d -m 0700 ${tmp}`, `${rootGit} -C ${tmp} init -q`];
  if (source.mode === "scratch") {
    const origin = q(`${root}/${target.jobKey}`);
    await runPrepare(deps, sandboxId, ["set -e", ...holdLock(deps, target.key), ...begin, `${rootGit} -C ${tmp} fetch -q --no-tags --upload-pack='git -c uploadpack.allowAnySHA1InWant=true upload-pack' -- ${origin} ${q(target.sha)}`, ...handOver]);
    return { kind: "checked_out" };
  }
  const access = await source.access(target.repo);
  if (access.kind === "blocked") return access;
  const credential = await source.mint(target.repo);
  try {
    const tokenFile = `${privateDir(deps)}/${target.key}.${randomBytes(6).toString("hex")}`;
    await deps.sandboxes.execOrThrow(sandboxId, ["set -e", ...ownDir(privateDir(deps), "0700")].join("\n"));
    await deps.sandboxes.writeFile(sandboxId, tokenFile, credential.token);
    await runPrepare(deps, sandboxId, [
      "set -e",
      ...withToken(tokenFile, root, user, `${tmp} ${dir}`),
      ...holdLock(deps, target.key),
      `token=$(cat ${q(tokenFile)}); rm -f ${q(tokenFile)}`,
      ...begin,
      authHeader,
      `if ! out=$(LC_ALL=C ${rootGit} -C ${tmp} -c credential.helper= -c core.askPass= -c gc.auto=0 -c maintenance.auto=false fetch -q --no-tags --depth 1 -- ${q(credential.cloneUrl)} ${q(target.sha)} 2>&1); then`,
      `  echo "$out" >&2`,
      "  exit 1",
      "fi",
      "unset GIT_CONFIG_COUNT GIT_CONFIG_KEY_0 GIT_CONFIG_VALUE_0",
      ...handOver,
    ]);
    return { kind: "checked_out" };
  } finally {
    await revoke(deps, credential);
  }
}

async function runPrepare(deps: Pick<TurnDeps, "sandboxes">, sandboxId: SandboxId, lines: string[], { via, branch }: { via: "clone" | "fetch"; branch?: string } = { via: "clone" }): Promise<string> {
  const run = await deps.sandboxes.exec(sandboxId, lines.join("\n"));
  const stderr = run.stderr.trim().slice(-2_000);
  if (run.exitCode === TOKEN_LEFT_EXIT) throw new Refused(`the clone token was still in the sandbox after the ${via} (${stderr.slice(0, 500)}); the checkout was removed`);
  if (run.exitCode === NO_BRANCH_EXIT && branch) throw new Refused(`the repo has no ${branch} branch to ${via}: ${stderr}`);
  if (run.exitCode !== 0) throw new Error(`${via === "clone" ? "prepare_workspace" : "refresh_base"} exited ${run.exitCode}: ${stderr}`);
  return run.stdout.trim().split("\n").at(-1) ?? "";
}

async function revoke(deps: Pick<TurnDeps, "log">, credential: CloneCredential): Promise<void> {
  try {
    await credential.revoke();
  } catch (error) {
    deps.log("could not revoke the clone token; it expires within the hour", { error: String(error) });
  }
}
