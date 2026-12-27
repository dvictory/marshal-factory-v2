import { AttemptNumber, JobId, RepoFullName, SandboxGroupId, type SandboxId, TurnId, type TurnProgress } from "@factory/core";
import { type SandboxApi, SandboxClient } from "@factory/sandbox";
import { GitHttpRepo, LocalSandboxApi } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { Refused } from "../failure";
import type { CloneCredential, RepoAccess, TurnDeps } from "./deps";
import { prepareWorkspace } from "./ensure-sandbox";

let api: LocalSandboxApi;
let origin: GitHttpRepo;
let sandboxes: SandboxClient;
let sandboxId: SandboxId;
let n = 0;

beforeAll(async () => {
  api = new LocalSandboxApi();
  mkdirSync(`${api.root}/workspace`);
  origin = new GitHttpRepo("demo", { "README.md": "hello\n", "src/app.ts": "export {};\n" });
  sandboxes = new SandboxClient(api as unknown as SandboxApi, { pollMs: 10 });
  sandboxId = (await sandboxes.create({ name: "prepare", groupId: SandboxGroupId.parse("sbg-local000000000000000"), source: { kind: "base-image" }, networkPolicy: { type: "allow-all" } })).id;
});
afterAll(() => {
  api?.dispose();
  origin?.dispose();
});

const progress = (key: string, baseBranch = "main"): TurnProgress => ({
  job: { id: JobId.parse(`dashboard:${key}`), key, repo: RepoFullName.parse("ski043/marshal-factory-demo"), harness: "claude", model: null },
  attempt: AttemptNumber.parse(1),
  attemptVersion: 0,
  sandbox: { state: "attached", name: key, sandboxId, credential: null },
  baseBranch,
  workspace: null,
  setup: { state: "none" },
  turn: {
    id: TurnId.parse(`turn_${key}`),
    n: 1,
    kind: "start",
    prompt: "x",
    model: null,
    resume: null,
    life: { phase: "pending" },
    credential: null,
    ingestedSeq: 0,
    finished: null,
    prRequestSeq: null,
    prSettled: false,
    lastReport: null,
    baseRefresh: null,
  },
});

const minted: string[] = [];
const revoked: string[] = [];
const mint = async (): Promise<CloneCredential> => {
  minted.push(origin.token);
  const url = new URL(origin.cloneUrl);
  url.username = "";
  url.password = "";
  return { cloneUrl: url.toString(), token: origin.token, revoke: async () => void revoked.push(origin.token) };
};

const deps = (access: () => Promise<RepoAccess>, over: Partial<TurnDeps> = {}) =>
  ({ sandboxes, workspace: { rootInSandbox: `${api.root}/workspace`, user: null }, driver: { root: `${api.root}/factory` }, source: { mode: "clone", access, mint }, log: () => {}, ...over }) as unknown as TurnDeps;

const granted = async (): Promise<RepoAccess> => ({ kind: "granted" });

function filesUnder(dir: string): string[] {
  return [...new Bun.Glob("**/*").scanSync({ cwd: dir, dot: true, onlyFiles: true })].map((path) => `${dir}/${path}`);
}

test("a clone checks out the origin's main with the token, then leaves no trace of it anywhere in the workspace", async () => {
  const key = `clone-${n++}`;
  const prepared = await prepareWorkspace(deps(granted), progress(key), sandboxId);
  expect(prepared).toEqual({ kind: "prepared", path: `/workspace/${key}`, baseSha: origin.head, mode: "clone" });
  expect(origin.requests.some((r) => r.authorized), "the clone authenticated with the token").toBe(true);
  const checkout = `${api.root}/workspace/${key}`;
  expect(readFileSync(`${checkout}/README.md`, "utf8")).toBe("hello\n");
  expect(readFileSync(`${checkout}/.git/config`, "utf8")).toContain(`url = ${new URL(origin.cloneUrl).origin}/demo.git`);
  const traces = filesUnder(`${api.root}/workspace`).filter((path) => readFileSync(path).includes(origin.token));
  expect(traces, "files holding the token").toEqual([]);
  expect(JSON.stringify(await sandboxes.get(sandboxId))).not.toContain(origin.token);
});

test("a second prepare reuses the checkout and returns the same base", async () => {
  const key = `clone-${n++}`;
  const first = await prepareWorkspace(deps(granted), progress(key), sandboxId);
  writeFileSync(`${api.root}/workspace/${key}/README.md`, "edited before the fact was recorded\n");
  expect(await prepareWorkspace(deps(granted), progress(key), sandboxId)).toEqual(first);
});

test("a token found anywhere under the workspace root fails the prepare and removes the checkout", async () => {
  const key = `clone-${n++}`;
  writeFileSync(`${api.root}/workspace/.leak-${key}`, `token=${origin.token}\n`);
  try {
    await expect(prepareWorkspace(deps(granted), progress(key), sandboxId)).rejects.toBeInstanceOf(Refused);
  } finally {
    writeFileSync(`${api.root}/workspace/.leak-${key}`, "");
  }
  expect(existsSync(`${api.root}/workspace/${key}`), "the checkout was removed").toBe(false);
});

test("a repo the App can't reach returns the block without touching the sandbox", async () => {
  const execs = api.execs.length;
  const blocked = await prepareWorkspace(deps(async () => ({ kind: "blocked", outcome: "failed_github_not_installed" })), progress(`clone-${n++}`), sandboxId);
  expect(blocked).toEqual({ kind: "blocked", outcome: "failed_github_not_installed" });
  expect(api.execs.length).toBe(execs);
});

test("a clone mints one token, revokes it after the clone, and no command text carries it; a reused checkout mints none", async () => {
  const key = `clone-${n++}`;
  const [execs, mints, revokes] = [api.execs.length, minted.length, revoked.length];
  await prepareWorkspace(deps(granted), progress(key), sandboxId);
  expect(minted.length - mints, "minted for the clone").toBe(1);
  expect(revoked.length - revokes, "revoked after it").toBe(1);
  expect(api.execs.slice(execs).filter((command) => command.includes(origin.token)), "commands holding the token").toEqual([]);
  await prepareWorkspace(deps(granted), progress(key), sandboxId);
  expect(minted.length - mints, "a reused checkout mints nothing").toBe(1);
});

test("an attempt that works from another branch than GitHub's default gets that branch, and origin/HEAD names it", async () => {
    const from = new GitHttpRepo("two-branches", { "README.md": "on main\n" });
    try {
      const develop = from.commitOn("develop", { "README.md": "on develop\n" });
      const url = new URL(from.cloneUrl);
      url.username = "";
      url.password = "";
      const source = { mode: "clone", access: granted, mint: async () => ({ cloneUrl: url.toString(), token: from.token, revoke: async () => {} }) };
      const key = `clone-${n++}`;
      expect(await prepareWorkspace(deps(granted, { source } as Partial<TurnDeps>), progress(key, "develop"), sandboxId)).toMatchObject({ kind: "prepared", baseSha: develop });
      const checkout = `${api.root}/workspace/${key}`;
      expect(readFileSync(`${checkout}/README.md`, "utf8")).toBe("on develop\n");
      const originHead = Bun.spawnSync(["git", "-C", checkout, "symbolic-ref", "refs/remotes/origin/HEAD"]).stdout.toString().trim();
      expect(originHead).toBe("refs/remotes/origin/develop");
    } finally {
      from.dispose();
    }
});

test("a repo without the attempt's branch is refused, not retried", async () => {
  const bare = new GitHttpRepo("no-main", { "README.md": "x\n" }, { branch: "trunk" });
  try {
    const url = new URL(bare.cloneUrl);
    url.username = "";
    url.password = "";
    const source = { mode: "clone", access: granted, mint: async () => ({ cloneUrl: url.toString(), token: bare.token, revoke: async () => {} }) };
    await expect(prepareWorkspace(deps(granted, { source } as Partial<TurnDeps>), progress(`clone-${n++}`), sandboxId)).rejects.toBeInstanceOf(Refused);
  } finally {
    bare.dispose();
  }
});

test("a prepare whose earlier holder was killed while holding the lock goes ahead at once", async () => {
  const key = `scratch-${n++}`;
  const bin = `${api.root}/slow-git-${key}`;
  mkdirSync(bin);
  writeFileSync(`${bin}/git`, `#!/bin/sh\n[ -e ${bin}/stall ] && exec perl -e 'sleep 300' ${key}\nexec "$REAL_GIT" "$@"\n`, { mode: 0o755 });
  writeFileSync(`${bin}/stall`, "");
  const slowId = (
    await sandboxes.create({
      name: key,
      groupId: SandboxGroupId.parse("sbg-local000000000000000"),
      source: { kind: "base-image" },
      networkPolicy: { type: "allow-all" },
      env: { PATH: `${bin}:${api.root}/.bin:${process.env.PATH}`, REAL_GIT: Bun.which("git") ?? "git" },
    })
  ).id;
  const scratch = deps(granted, { source: { mode: "scratch" } });
  const first = prepareWorkspace(scratch, progress(key), slowId).catch(() => "killed");
  for (let i = 0; i < 200 && Bun.spawnSync(["pgrep", "-f", `sleep 300.*${key}`]).exitCode !== 0; i++) await Bun.sleep(25);
  Bun.spawnSync(["pkill", "-9", "-f", key]);
  expect(await first).toBe("killed");
  rmSync(`${bin}/stall`);
  const started = Date.now();
  expect(await prepareWorkspace(scratch, progress(key), slowId)).toMatchObject({ kind: "prepared", mode: "scratch" });
  expect(Date.now() - started, "no wait for a stale lock").toBeLessThan(10_000);
}, 30_000);
