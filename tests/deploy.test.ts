import { claimLimits } from "../apps/workflows/src/queue/limits";
import { ingressOf } from "@factory/core";
import { egressGatewayConfig, incusConfig } from "@factory/sandbox";
import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");
const assignments = (text: string) => Object.fromEntries([...text.matchAll(/^([A-Z_]+)=(.*)$/gm)].map(([, name, value]) => [name!, value!]));
const templates = Object.fromEntries(readdirSync(join(ROOT, "deploy/env")).map((file) => [file, assignments(read(`deploy/env/${file}`))]));
const units = Object.fromEntries(readdirSync(join(ROOT, "deploy/systemd")).map((file) => [file, read(`deploy/systemd/${file}`)]));
const settings = (unit: string, key: string) => [...units[unit]!.matchAll(new RegExp(`^${key}=(.*)$`, "gm"))].map(([, value]) => value!);
const environmentOf = (unit: string) => settings(unit, "EnvironmentFile").map((path) => path.replace("/etc/marshal-factory/", ""));

test("every variable an env template sets is documented in .env.example, and only one template sets it", () => {
  const documented = new Set([...read(".env.example").matchAll(/^(?:# )?([A-Z_]+)=/gm)].map(([, name]) => name));
  const names = Object.values(templates).flatMap((values) => Object.keys(values));
  expect(names.filter((name) => !documented.has(name))).toEqual([]);
  expect(names).toEqual([...new Set(names)]);
});

test("each secret is generated on the host, and what only the owner knows is left empty", () => {
  const secrets = Object.values(templates).flatMap((values) => Object.entries(values)).filter(([name]) => /SECRET|_KEY$|TOKEN/.test(name) && !name.startsWith("FACTORY_INCUS_"));
  expect(secrets.length).toBeGreaterThan(0);
  for (const [name, value] of secrets) expect(["", "@GENERATE@"], name).toContain(value);
  expect(templates["factory.env"]!.FACTORY_ENCRYPTION_KEY).toBe("@GENERATE@");
});

test("each unit reads templates that exist and runs files that exist", () => {
  for (const unit of Object.keys(units).filter((name) => name.endsWith(".service"))) {
    for (const file of environmentOf(unit)) expect(Object.keys(templates), unit).toContain(file);
    const [command = ""] = settings(unit, "ExecStart");
    const [, script, name] = /^\/usr\/local\/bin\/bun (run )?(\S+)/.exec(command) ?? [];
    if (script) expect(Object.keys((JSON.parse(read("package.json")) as { scripts: object }).scripts), unit).toContain(name!);
    else expect(existsSync(join(ROOT, name!)), `${unit} runs ${name}`).toBe(true);
    expect(units[unit], "a local-dev switch left in a file must not reach a deployed service").toContain("FACTORY_ENV=production");
  }
  expect(settings("factory-reconcile.timer", "OnCalendar")).toEqual(["minutely"]);
});

test("the gateway that faces the sandboxes holds no database URL and no key", () => {
  expect(environmentOf("factory-egress.service")).toEqual(["incus.env"]);
  expect(Object.keys(templates["incus.env"]!).filter((name) => /DATABASE|ENCRYPTION|SECRET|TOKEN|API_KEY/.test(name))).toEqual([]);
});

test("the shipped settings load, and leave a 64 GiB host a quarter of its memory", () => {
  const env = { ...templates["factory.env"], ...templates["incus.env"], ...templates["worker.env"] };
  const config = incusConfig(env);
  expect(config.maxSandboxes * Number.parseInt(config.memory, 10)).toBeLessThanOrEqual(48);
  expect(ingressOf(env)).toBe("poll");
  expect(claimLimits(env).long).toBeLessThanOrEqual(config.maxSandboxes);
  expect(egressGatewayConfig(env, config.bridgeAddress!)).toMatchObject({ listenHost: "10.77.0.1", llm: { host: "llm.factory.internal", path: "/api/llm" } });
});

test("the bridge the setup script makes is the one the settings name", () => {
  const setup = read("deploy/incus/setup.sh");
  expect(setup).toContain(`BRIDGE_ADDRESS=\${FACTORY_BRIDGE_ADDRESS:-${templates["incus.env"]!.FACTORY_INCUS_BRIDGE_ADDRESS}}`);
  const defaults = incusConfig({});
  for (const [name, value] of [["POOL", defaults.pool], ["PROJECT", defaults.project], ["BRIDGE", defaults.network]]) expect(setup).toMatch(new RegExp(`^${name}=\\$\\{FACTORY_INCUS_[A-Z]+:-${value}\\}$`, "m"));
});

test("Postgres admits every connection the shipped worker cap can open", () => {
  const allowed = Number(/^max_connections = (\d+)$/m.exec(read("deploy/postgres/factory.conf"))?.[1]);
  const { running } = claimLimits(templates["worker.env"]!);
  expect(allowed).toBeGreaterThanOrEqual(running * 5 + 20);
});
