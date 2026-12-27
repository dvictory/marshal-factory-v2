import { expect, test } from "bun:test";
import { incusConfig } from "./config";

test("an empty environment is a container factory on the local socket, sized for a 64 GB host", () => {
  const config = incusConfig({});
  expect(config).toEqual({
    endpoint: { kind: "unix", socketPath: "/var/lib/incus/unix.socket" },
    project: "factory",
    pool: "factory",
    network: "factorybr0",
    bridgeAddress: null,
    instanceType: "container",
    imageAlias: "factory-base",
    groupId: "sbg-factory" as typeof config.groupId,
    memory: "4GiB",
    cpus: 2,
    disk: "20GiB",
    maxSandboxes: 12,
  });
  expect(config.maxSandboxes * Number.parseInt(config.memory), "GiB for sandboxes, which leaves 16 for the host").toBe(48);
});

test("the VM toggle brings its own image, and an explicit image wins", () => {
  expect(incusConfig({ FACTORY_INCUS_INSTANCE_TYPE: "virtual-machine" }).imageAlias).toBe("factory-base-vm");
  expect(incusConfig({ FACTORY_INCUS_INSTANCE_TYPE: "virtual-machine", FACTORY_INCUS_IMAGE: "mine" }).imageAlias).toBe("mine");
  expect(() => incusConfig({ FACTORY_INCUS_INSTANCE_TYPE: "firecracker" })).toThrow("FACTORY_INCUS_INSTANCE_TYPE");
});

test("an https daemon needs both the client certificate and the server certificate to pin", () => {
  const tls = { FACTORY_INCUS_URL: "https://127.0.0.1:8443", FACTORY_INCUS_CLIENT_CERT: "/c", FACTORY_INCUS_CLIENT_KEY: "/k", FACTORY_INCUS_SERVER_CERT: "/s" };
  expect(incusConfig(tls).endpoint).toEqual({ kind: "https", url: "https://127.0.0.1:8443", certFile: "/c", keyFile: "/k", serverCertFile: "/s" });
  for (const name of ["FACTORY_INCUS_CLIENT_CERT", "FACTORY_INCUS_CLIENT_KEY", "FACTORY_INCUS_SERVER_CERT"]) expect(() => incusConfig({ ...tls, [name]: "" })).toThrow("needs FACTORY_INCUS_CLIENT_CERT");
});

test("a value that is no limit or could leave its place in a path is refused by name", () => {
  const bad = { FACTORY_MAX_SANDBOXES: "0", FACTORY_SANDBOX_MEMORY: "lots", FACTORY_SANDBOX_CPUS: "2.5", FACTORY_INCUS_PROJECT: "a/b", FACTORY_INCUS_NETWORK: "../x", FACTORY_INCUS_URL: "http://127.0.0.1:8443" };
  for (const [name, value] of Object.entries(bad)) expect(() => incusConfig({ [name]: value }), name).toThrow(name);
});
