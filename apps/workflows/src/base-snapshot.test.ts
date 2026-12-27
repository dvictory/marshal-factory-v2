import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { runBuildBaseSnapshot } from "./base-snapshot";

test("the task fails fast, naming the missing variable, before it calls anything", async () => {
  await expect(runBuildBaseSnapshot("run-test", {})).rejects.toThrow("buildBaseSnapshot needs DATABASE_URL in the environment");
  await expect(runBuildBaseSnapshot("run-test", { DATABASE_URL: "postgres://x", FACTORY_SANDBOX_GROUP_ID: "grp-1" })).rejects.toThrow("FACTORY_SANDBOX_GROUP_ID");
});

test("the base snapshot pins the same Bun as the factory runs on", () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
  const sandboxBun = read("../../../packages/sandbox/provision/base.sh").match(/^BUN_VERSION=(\S+)$/m)?.[1] ?? "unpinned";
  const { packageManager } = JSON.parse(read("../../../package.json")) as { packageManager: string };
  expect(sandboxBun).toMatch(/^\d+\.\d+\.\d+$/);
  expect(packageManager).toBe(`bun@${sandboxBun}`);
});
