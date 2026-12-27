import { describe, expect, test } from "bun:test";
import { ESLint } from "eslint";

const eslint = new ESLint({ cwd: `${import.meta.dir}/..` });

const coreErrors = async (code: string, file = "packages/core/src/probe.ts") => {
  const [result] = await eslint.lintText(code, { filePath: file });
  return (result?.messages ?? []).filter((m) => m.ruleId?.startsWith("no-restricted")).map((m) => m.ruleId);
};

describe("packages/core import boundary", () => {
  test.each([
    ['import { readFileSync } from "node:fs";\nexport const x = readFileSync;', "no-restricted-imports"],
    ['import pg from "pg";\nexport const x = pg;', "no-restricted-imports"],
    ['import { sql } from "drizzle-orm";\nexport const x = sql;', "no-restricted-imports"],
    ['import type { Db } from "@factory/db";\nexport type X = Db;', "no-restricted-imports"],
    ['export { x } from "../../db/src/index";', "no-restricted-imports"],
    ['export const x = () => import("node:fs");', "no-restricted-syntax"],
    ["export const x = process.env.HOME;", "no-restricted-globals"],
    ['export const x = Buffer.from("a");', "no-restricted-globals"],
  ])("refuses %p", async (code, rule) => {
    expect(await coreErrors(code)).toEqual([rule]);
  });

  test("allows zod and sibling modules", async () => {
    expect(await coreErrors('import { z } from "zod";\nimport { STAGES } from "./stages";\nexport const x = [z, STAGES];')).toEqual([]);
  });

  test("lets core tests import bun:test, and nothing else outside core", async () => {
    expect(await coreErrors('import { test } from "bun:test";\nexport const x = test;', "packages/core/src/probe.test.ts")).toEqual([]);
    expect(await coreErrors('import pg from "pg";\nexport const x = pg;', "packages/core/src/probe.test.ts")).toEqual(["no-restricted-imports"]);
  });

  test("applies only to packages/core", async () => {
    expect(await coreErrors('import pg from "pg";\nexport const x = pg;', "packages/db/src/probe.ts")).toEqual([]);
  });
});

describe("packages/events import boundary", () => {
  const eventsErrors = (code: string, file = "packages/events/src/probe.ts") => coreErrors(code, file);

  test.each([
    ['import pg from "pg";\nexport const x = pg;', "no-restricted-imports"],
    ['import type { Db } from "@factory/db";\nexport type X = Db;', "no-restricted-imports"],
    ['import { readFileSync } from "node:fs";\nexport const x = readFileSync;', "no-restricted-imports"],
    ["export const x = process.env.HOME;", "no-restricted-globals"],
  ])("refuses %p", async (code, rule) => {
    expect(await eventsErrors(code)).toEqual([rule]);
  });

  test("allows zod, @factory/core and sibling modules", async () => {
    expect(await eventsErrors('import { z } from "zod";\nimport { Stage } from "@factory/core";\nimport { clip } from "./limits";\nexport const x = [z, Stage, clip];')).toEqual([]);
  });
});

describe("packages/driver boundaries", () => {
  test.each([
    ['import { append } from "@factory/db";\nexport const x = append;', "packages/driver/src/bin/probe.ts"],
    ['import { SandboxClient } from "@factory/sandbox";\nexport const x = SandboxClient;', "packages/driver/src/bin/probe.ts"],
    ['import type { Db } from "@factory/db";\nexport type X = Db;', "packages/driver/src/report-mcp/probe.ts"],
    ['import { follow } from "./bin/follow";\nexport const x = follow;', "packages/driver/src/host.ts"],
  ])("refuses %p in %p", async (code, file) => {
    expect(await coreErrors(code, file)).toEqual(["no-restricted-imports"]);
  });

  test("lets the sandbox side import events and core, and the host import protocol and sandbox", async () => {
    expect(await coreErrors('import { parseLine } from "@factory/events";\nimport { TurnId } from "@factory/core";\nexport const x = [parseLine, TurnId];', "packages/driver/src/bin/probe.ts")).toEqual([]);
    expect(await coreErrors('import { turnPaths } from "./protocol";\nimport { SandboxClient } from "@factory/sandbox";\nexport const x = [turnPaths, SandboxClient];', "packages/driver/src/host.ts")).toEqual([]);
  });
});

describe("apps/web write boundary", () => {
  test.each([
    "append",
    "appendTurnLines",
    "recordTurnFact",
    "moveStage",
    "unsealConnection",
    "unsealRepoSecrets",
    "sourceOutbound",
    "unseal",
    "claimSlackMessage",
    "reopenSlackMessage",
    "openSlackMessage",
    "editSlackMessage",
    "resolveSlackMessage",
    "failSlackMessage",
    "retryStuckSlackMessages",
  ])("refuses importing %p from @factory/db", async (name) => {
    expect(await coreErrors(`import { ${name} } from "@factory/db";\nexport const x = ${name};`, "apps/web/src/jobs/probe.ts")).toEqual(["no-restricted-imports"]);
  });

  test("lets apps/web read a source's inbound secrets, which verify deliveries and exchange link codes", async () => {
    expect(await coreErrors('import { sourceInbound } from "@factory/db";\nexport const x = sourceInbound;', "apps/web/src/identity-links/probe.ts")).toEqual([]);
  });

  test.each([
    ['import { SandboxClient } from "@factory/sandbox";\nexport const x = SandboxClient;'],
    ['import { driverHost } from "@factory/driver/host";\nexport const x = driverHost;'],
    ['import { collectChanges } from "@factory/driver/src/bin/changes";\nexport const x = collectChanges;'],
  ])("apps/web may not import SandboxClient or driverHost: %p", async (code) => {
    expect(await coreErrors(code, "apps/web/src/lens/probe.ts")).toEqual(["no-restricted-imports"]);
  });

  test.each([
    ['import { incusSandboxes } from "@factory/sandbox";\nexport const x = incusSandboxes;', "no-restricted-imports"],
    ['import * as sandbox from "@factory/sandbox";\nexport const x = sandbox;', "no-restricted-imports"],
    ['import { buildBaseSnapshot } from "@factory/sandbox";\nexport const x = buildBaseSnapshot;', "no-restricted-imports"],
    ['export const x = () => import("@factory/sandbox");', "no-restricted-syntax"],
    ['export const x = () => import("@factory/driver/host");', "no-restricted-syntax"],
    ['import { driverHost } from "../../../../packages/driver/src/host";\nexport const x = driverHost;', "no-restricted-imports"],
    ['import { incusSandboxes } from "../../../packages/sandbox/src/incus";\nexport const x = incusSandboxes;', "no-restricted-imports"],
  ])("apps/web outside services.ts holds no exec surface: %p", async (code, rule) => {
    expect(await coreErrors(code, "apps/web/src/lens/probe.ts")).toEqual([rule]);
  });

  test("lets apps/web build a Lens from the raw sandbox API", async () => {
    expect(await coreErrors('import { createLens } from "@factory/driver/lens";\nimport { incusSandboxes } from "@factory/sandbox";\nexport const x = [createLens, incusSandboxes];', "apps/web/src/services.ts")).toEqual([]);
  });

  test.each([
    ['import { spawn } from "node:child_process";\nexport const x = spawn;', "apps/web/src/lens/probe.ts"],
    ['import { exec } from "child_process";\nexport const x = exec;', "apps/web/src/jobs/probe.ts"],
    ['import { spawn } from "node:child_process";\nexport const x = spawn;', "apps/web/src/services.ts"],
    ['import { spawn } from "node:child_process";\nexport const x = spawn;', "apps/web/src/components/job/probe.tsx"],
  ])("apps/web starts no processes outside the local Lens: %p in %p", async (code, file) => {
    expect(await coreErrors(code, file)).toEqual(["no-restricted-imports"]);
  });

  test("lets the local Lens spawn a shell, and nothing else it imports changes", async () => {
    const file = "apps/web/src/lens/local-lens.ts";
    expect(await coreErrors('import { spawn } from "node:child_process";\nimport { createLens } from "@factory/driver/lens";\nexport const x = [spawn, createLens];', file)).toEqual([]);
    expect(await coreErrors('import { incusSandboxes } from "@factory/sandbox";\nexport const x = incusSandboxes;', file)).toEqual(["no-restricted-imports"]);
    expect(await coreErrors('import { append } from "@factory/db";\nexport const x = append;', file)).toEqual(["no-restricted-imports"]);
  });

  test("apps/web may not render raw HTML, so sandbox bytes reach the page as text", async () => {
    const code = "export const Line = ({ text }: { text: string }) => <span dangerouslySetInnerHTML={{ __html: text }} />;";
    expect(await coreErrors(code, "apps/web/src/components/job/probe.tsx")).toEqual(["no-restricted-syntax"]);
    expect(await coreErrors("export const Line = ({ text }: { text: string }) => <span>{text}</span>;", "apps/web/src/components/job/probe.tsx")).toEqual([]);
  });

  test.each([
    ['import type { SourceLink } from "@factory/sources/link";\nexport type X = SourceLink;', "apps/web/src/github/probe.ts", "no-restricted-imports"],
    ['import type { SourceLink } from "@factory/sources/link";\nexport type X = SourceLink;', "apps/web/src/services.ts", "no-restricted-imports"],
    ['export const x = () => import("@factory/sources/link");', "apps/web/src/github/probe.ts", "no-restricted-syntax"],
    ['import { slackApi } from "@factory/sources/slack-api";\nexport const x = slackApi;', "apps/web/src/slack/probe.ts", "no-restricted-imports"],
    ['export const x = () => import("@factory/sources/slack-api");', "apps/web/src/slack/probe.ts", "no-restricted-syntax"],
  ])("apps/web may not import the source link, which holds source credentials: %p in %p", async (code, file, rule) => {
    expect(await coreErrors(code, file)).toEqual([rule]);
  });

  test("lets apps/web claim through intake, and workflows import the source link", async () => {
    expect(await coreErrors('import { intake } from "@factory/sources";\nexport const x = intake;', "apps/web/src/jobs/probe.ts")).toEqual([]);
    expect(await coreErrors('import type { SourceLink } from "@factory/sources/link";\nexport type X = SourceLink;', "apps/workflows/src/probe.ts")).toEqual([]);
  });

  test("allows the read and dispatch paths", async () => {
    expect(await coreErrors('import { claimJob, readJobFeed, reviveTurn } from "@factory/db";\nexport const x = [claimJob, readJobFeed, reviveTurn];', "apps/web/src/jobs/probe.ts")).toEqual([]);
  });

  test("/repos may save, delete and list repo secrets but never unseal them, by name or through a namespace", async () => {
    const page = "apps/web/src/app/(dashboard)/repos/probe.tsx";
    expect(await coreErrors('import { deleteRepoSecret, listRepoSecrets, saveRepoSecret } from "@factory/db";\nexport const x = [deleteRepoSecret, listRepoSecrets, saveRepoSecret];', page)).toEqual([]);
    expect(await coreErrors('import { unsealRepoSecrets } from "@factory/db";\nexport const x = unsealRepoSecrets;', page)).toEqual(["no-restricted-imports"]);
    expect(await coreErrors('import * as db from "@factory/db";\nexport const x = db.unsealRepoSecrets;', page)).toContain("no-restricted-imports");
    expect(await coreErrors('import { unsealRepoSecrets } from "@factory/db";\nexport const x = unsealRepoSecrets;', "apps/workflows/src/turn/probe.ts")).toEqual([]);
  });
});

describe("server actions admit the caller first", () => {
  const RULE = "factory/actions-require-principal";
  const actionErrors = async (code: string) => {
    const [result] = await eslint.lintText(code, { filePath: "apps/web/src/jobs/probe.ts" });
    return (result?.messages ?? []).map((m) => m.ruleId).filter((rule) => rule === RULE);
  };
  const gate = 'import { requireCan, requirePrincipal } from "../principal";\n';

  test.each([
    ['"use server";\nexport async function act() { return 1; }'],
    [`"use server";\n${gate}export async function act(form: FormData) { const x = form.get("a"); await requirePrincipal(); return x; }`],
    [`"use server";\n${gate}export const act = async () => { return requirePrincipal(); };`],
    [`"use server";\n${gate}export async function act(action: "change_settings") { await requireCan(action); }`],
    [`"use server";\n${gate}export async function act() { await requireCan(); }`],
    ['"use server";\nexport async function act() { await requireSomethingElse(); return 1; }'],
  ])("refuses an action that does not start with an admission gate: %p", async (code) => {
    expect(await actionErrors(code)).toContain(RULE);
  });

  test.each([
    [`"use server";\n${gate}export async function act() { const me = await requirePrincipal(); return me; }`],
    [`"use server";\n${gate}export const act = async () => { await requirePrincipal(); return 1; };`],
    [`"use server";\n${gate}export async function act() { await requireCan("change_settings"); }`],
    [`"use server";\n${gate}export const act = async () => { const me = await requireCan("manage_members"); return me; };`],
    ["export async function helper() { return 1; }"],
  ])("allows an action that starts with await requirePrincipal() or await requireCan(<literal>), and ignores other modules: %p", async (code) => {
    expect(await actionErrors(code)).toEqual([]);
  });
});
