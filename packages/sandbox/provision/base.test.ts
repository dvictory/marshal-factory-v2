import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { brotliCompressSync } from "node:zlib";

const SCRIPT = fileURLToPath(new URL("./base.sh", import.meta.url));
const script = readFileSync(SCRIPT, "utf8");
const pin = (name: string) => new RegExp(`^${name}=(\\S+)$`, "m").exec(script)?.[1];
const lock = JSON.parse(/<<'LOCK'\n([\s\S]*?)\nLOCK\n/.exec(script)?.[1] ?? "null") as {
  lockfileVersion: number;
  packages: Record<string, { version?: string; resolved?: string; integrity?: string; dependencies?: Record<string, string> }>;
};
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const runFunction = (fn: string, ...args: string[]) => spawnSync("bash", ["-c", `source "$1"; shift; ${fn} "$@"`, "base-test", SCRIPT, ...args], { encoding: "utf8" });

test("the embedded lockfile pins exactly base.sh's versions, so a bump without a new lock fails here instead of in npm ci", () => {
  expect(lock.lockfileVersion).toBe(3);
  expect(
    lock.packages[""]?.dependencies,
    "regenerate the LOCK heredoc: write_manifest's package.json into an empty dir named lock2, seeded with the current lock, `npm install --package-lock-only --ignore-scripts` in a linux/amd64 node container, paste package-lock.json",
  ).toEqual({
    "@agentclientprotocol/claude-agent-acp": pin("CLAUDE_AGENT_ACP_VERSION")!,
    "@agentclientprotocol/codex-acp": pin("CODEX_ACP_VERSION")!,
    "@agentclientprotocol/sdk": pin("ACP_SDK_VERSION")!,
    "@xai-official/grok": pin("GROK_VERSION")!,
    "@xai-official/grok-linux-x64": pin("GROK_VERSION")!,
    "agent-browser": pin("AGENT_BROWSER_VERSION")!,
    bun: pin("BUN_VERSION")!,
  });
  expect(lock.packages["node_modules/@agentclientprotocol/claude-agent-acp"]?.version).toBe(pin("CLAUDE_AGENT_ACP_VERSION")!);
  expect(lock.packages["node_modules/@agentclientprotocol/sdk"]?.version).toBe(pin("ACP_SDK_VERSION")!);
  expect(lock.packages["node_modules/bun"]?.version).toBe(pin("BUN_VERSION")!);
});

test("the lock pins codex-acp, grok and agent-browser at the script's versions", () => {
  expect(lock.packages["node_modules/@agentclientprotocol/codex-acp"]?.version).toBe(pin("CODEX_ACP_VERSION")!);
  expect(lock.packages["node_modules/@xai-official/grok"]?.version).toBe(pin("GROK_VERSION")!);
  expect(lock.packages["node_modules/@xai-official/grok-linux-x64"]?.version).toBe(pin("GROK_VERSION")!);
  expect(lock.packages["node_modules/agent-browser"]?.version).toBe(pin("AGENT_BROWSER_VERSION")!);
  expect(lock.packages["node_modules/@agent-browser/cli-linux-x64-gnu"]?.version).toBe(pin("AGENT_BROWSER_VERSION")!);
});

test("every locked package comes from the npm registry with an integrity hash", () => {
  const unpinned = Object.entries(lock.packages).filter(([path, p]) => path !== "" && !(p.resolved?.startsWith("https://registry.npmjs.org/") && p.integrity?.startsWith("sha512-")));
  expect(unpinned.map(([path]) => path)).toEqual([]);
});

test("the downloads outside the lockfile are the Docker packages, the Cursor tarball and the Chrome for Testing zip, pinned by version and sha256", () => {
  expect([...script.matchAll(/^\s*curl .*$/gm)].map(([line]) => line.trim())).toEqual([
    'curl -fsSL --proto =https --continue-at - --speed-limit "$floor" --speed-time 8 -o "$1" "$2" && return',
  ]);
  expect([...script.matchAll(/^\s*download "(.*)$/gm)].map(([line]) => line.trim())).toEqual([
    'download "$staging/$name.deb" "$DOCKER_URL/$name~debian.12~bookworm_amd64.deb" &',
    'download "$tarball" "$CURSOR_AGENT_URL"',
    'download "$zip" "$CHROME_HEADLESS_SHELL_URL"',
  ]);
  expect(pin("CURSOR_AGENT_URL")).toBe("https://downloads.cursor.com/lab/$CURSOR_AGENT_VERSION/linux/x64/agent-cli-package.tar.gz");
  expect(pin("CURSOR_AGENT_SHA256")).toMatch(/^[0-9a-f]{64}$/);
  expect(pin("CHROME_HEADLESS_SHELL_URL")).toBe("https://storage.googleapis.com/chrome-for-testing-public/$CHROME_HEADLESS_SHELL_VERSION/linux64/chrome-headless-shell-linux64.zip");
  expect(pin("CHROME_HEADLESS_SHELL_SHA256")).toMatch(/^[0-9a-f]{64}$/);
  expect(pin("GROK_SHA256")).toMatch(/^[0-9a-f]{64}$/);
  const debs = /^DOCKER_DEBS=\(\n([\s\S]*?)^\)$/m.exec(script)?.[1]?.trim().split("\n") ?? [];
  expect(debs).toHaveLength(6);
  for (const deb of debs) expect(deb.trim()).toMatch(/^"[a-z.-]+_[$\w.-]+-1 [0-9a-f]{64}"$/);
});

test("the driver stops Docker by the name base.sh gives its unit", () => {
  const driver = readFileSync(new URL("../../driver/src/bin/containers.ts", import.meta.url), "utf8");
  for (const kind of ["socket", "service"]) expect(driver).toContain(`"${pin("DOCKER_UNIT")}.${kind}"`);
});

test("the Cursor tarball and the Grok binary are checked by sha256", () => {
  const dir = mkdtempSync(join(tmpdir(), "base-sh-"));
  const binary = new TextEncoder().encode("#!/bin/sh\necho grok\n");
  writeFileSync(join(dir, "grok.br"), brotliCompressSync(binary));
  const tarball = join(dir, "agent-cli-package.tar.gz");
  mkdirSync(join(dir, "dist-package"));
  writeFileSync(join(dir, "dist-package", "cursor-agent"), "#!/bin/sh\n");
  expect(spawnSync("tar", ["-czf", tarball, "-C", dir, "dist-package"]).status).toBe(0);
  const wrong = "0".repeat(64);

  const badGrok = runFunction("unpack_grok", join(dir, "grok.br"), wrong, join(dir, "bad", "grok"));
  expect(badGrok.status).not.toBe(0);
  expect(badGrok.stderr).toContain(`want ${wrong}`);
  expect(existsSync(join(dir, "bad", "grok"))).toBe(false);
  expect(existsSync(join(dir, "bad", "grok.part"))).toBe(false);

  const badCursor = runFunction("unpack_cursor", tarball, wrong, join(dir, "bad-cursor"));
  expect(badCursor.status).not.toBe(0);
  expect(badCursor.stderr).toContain(`want ${wrong}`);
  expect(existsSync(join(dir, "bad-cursor"))).toBe(false);

  expect(runFunction("unpack_grok", join(dir, "grok.br"), sha256(binary), join(dir, "good", "grok")).status).toBe(0);
  expect(readFileSync(join(dir, "good", "grok"), "utf8")).toBe("#!/bin/sh\necho grok\n");
  expect(statSync(join(dir, "good", "grok")).mode & 0o111).toBe(0o111);

  expect(runFunction("unpack_cursor", tarball, sha256(readFileSync(tarball)), join(dir, "good-cursor")).status).toBe(0);
  expect(existsSync(join(dir, "good-cursor", "cursor-agent"))).toBe(true);
});

test("the Chrome for Testing zip is checked by sha256 before it is unpacked", () => {
  const dir = mkdtempSync(join(tmpdir(), "base-sh-"));
  const zip = join(dir, "chrome-headless-shell-linux64.zip");
  mkdirSync(join(dir, "chrome-headless-shell-linux64"));
  writeFileSync(join(dir, "chrome-headless-shell-linux64", "chrome-headless-shell"), "#!/bin/sh\n");
  expect(spawnSync("zip", ["-qr", zip, "chrome-headless-shell-linux64"], { cwd: dir }).status).toBe(0);
  const wrong = "0".repeat(64);

  const bad = runFunction("unpack_chrome", zip, wrong, join(dir, "bad", "159"));
  expect(bad.status).not.toBe(0);
  expect(bad.stderr).toContain(`want ${wrong}`);
  expect(existsSync(join(dir, "bad"))).toBe(false);

  expect(runFunction("unpack_chrome", zip, sha256(readFileSync(zip)), join(dir, "good", "159")).status).toBe(0);
  expect(readFileSync(join(dir, "good", "159", "chrome-headless-shell"), "utf8")).toBe("#!/bin/sh\n");
});

test("pstack comes from GitHub by its pinned commit, the one host the builder already reaches", () => {
  expect(pin("PSTACK_SHA")).toMatch(/^[0-9a-f]{40}$/);
  expect(pin("PSTACK_REPO")).toBe("https://github.com/michael-denyer/pstack-claude.git");
  expect(script).toContain('git -C "$staging" fetch -q --depth 1 "$PSTACK_REPO" "$PSTACK_SHA"');
});


test("an image that already ran this very script is not provisioned again, and any edit provisions it", () => {
  const dir = mkdtempSync(join(tmpdir(), "base-installed-"));
  const probe = (marker: string) => spawnSync("bash", ["-c", 'source "$1"; INSTALLED=$2; already_installed', "base-test", SCRIPT, marker], { encoding: "utf8" }).status;
  writeFileSync(join(dir, "same"), `${sha256(readFileSync(SCRIPT))}\n`);
  writeFileSync(join(dir, "older"), `${"0".repeat(64)}\n`);
  expect(probe(join(dir, "same"))).toBe(0);
  expect(probe(join(dir, "older"))).not.toBe(0);
  expect(probe(join(dir, "absent"))).not.toBe(0);
});
