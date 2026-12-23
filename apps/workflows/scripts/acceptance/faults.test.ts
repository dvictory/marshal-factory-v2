import { describe, expect, test } from "bun:test";
import { type SandboxApi, SandboxClient } from "@factory/sandbox";
import { FAKE_DEFAULT_GROUP, FakeSandboxApi } from "@factory/testing";
import { hostFaults, type HostFaultsDeps, localFaults, type RunControl, spawnCommand } from "./faults";

function fakeRuns(attempts = 3) {
  const cancelled: string[] = [];
  const runs: RunControl = { cancel: async (id) => void cancelled.push(id), load: async (id) => (id === "trn-gone" ? null : { attempts, state: "canceled" }) };
  return { runs, cancelled };
}

function live(over: Partial<HostFaultsDeps> = {}) {
  const commands: (readonly string[])[] = [];
  const api = new FakeSandboxApi();
  const faults = hostFaults({ env: {}, runs: fakeRuns().runs, sandboxes: new SandboxClient(api as unknown as SandboxApi), command: async (argv) => void commands.push(argv), ...over });
  return { api, commands, faults };
}

describe("hostFaults", () => {
  test("restartWeb restarts the web unit, and an empty FACTORY_WEB_UNIT keeps the default", async () => {
    const { commands, faults } = live({ env: { FACTORY_WEB_UNIT: "" } });
    await faults.restartWeb();
    expect(commands).toEqual([["systemctl", "restart", "factory-web.service"]]);
  });

  test("FACTORY_WEB_UNIT picks another unit, and anything that is not a unit name is refused before a command runs", async () => {
    const { commands, faults } = live({ env: { FACTORY_WEB_UNIT: "factory-web@b.service" } });
    await faults.restartWeb();
    expect(commands).toEqual([["systemctl", "restart", "factory-web@b.service"]]);
    expect(() => live({ env: { FACTORY_WEB_UNIT: "web; reboot" } })).toThrow("FACTORY_WEB_UNIT is not a systemd unit name");
  });

  test("a refused restart rejects with what the command said", async () => {
    await expect(spawnCommand(["sh", "-c", "echo access denied >&2; exit 4"])).rejects.toThrow("exited 4: access denied");
    await spawnCommand(["true"]);
  });

  test("cancelRun cancels the named run, and its attempts and state are read back", async () => {
    const { runs, cancelled } = fakeRuns(2);
    const { faults } = live({ runs });
    await faults.cancelRun("trn-1");
    expect(cancelled).toEqual(["trn-1"]);
    expect(await faults.runAttempts("trn-1")).toBe(2);
    expect(await faults.runStatus("trn-1")).toBe("canceled");
    await expect(faults.runStatus("trn-gone")).rejects.toThrow("no run trn-gone");
  });

  test("terminateSandbox ends the sandbox and sandboxStatus reads it back", async () => {
    const { api, faults } = live();
    const created = (await api.create({ sandboxGroupId: FAKE_DEFAULT_GROUP, name: "factory-turn" })) as { id: string };
    expect(await faults.sandboxStatus(created.id)).toBe("running");
    await faults.terminateSandbox(created.id);
    expect(await faults.sandboxStatus(created.id)).toBe("terminated");
    expect(() => faults.terminateSandbox("not-a-sandbox")).toThrow("expected sbx-");
  });
});

describe("localFaults", () => {
  test("reaches the local queue and refuses what only a host has", async () => {
    const { runs, cancelled } = fakeRuns(1);
    const faults = localFaults(runs);
    await faults.cancelRun("local-run");
    expect(cancelled).toEqual(["local-run"]);
    expect(await faults.runAttempts("local-run")).toBe(1);
    for (const refused of [faults.restartWeb(), faults.terminateSandbox("sbx-1"), faults.sandboxStatus("sbx-1")]) await expect(refused).rejects.toThrow("needs a live run");
  });
});
