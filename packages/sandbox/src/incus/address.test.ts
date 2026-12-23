import { expect, test } from "bun:test";
import { freeAddress, parseBridge } from "./address";

test("an address comes from the bridge's subnet, past the reserved start and never the gateway or the broadcast", () => {
  expect(parseBridge("10.77.0.1/22")).toEqual({ gateway: "10.77.0.1", first: (10 * 256 + 77) * 65_536 + 10, last: (10 * 256 + 77) * 65_536 + 1_022 });
  expect(freeAddress("10.77.0.1/22", new Set(), () => 0)).toBe("10.77.0.10");
  expect(freeAddress("10.77.0.1/22", new Set(), (max) => max - 1)).toBe("10.77.3.254");
  expect(freeAddress("192.168.5.20/28", new Set(), () => 0)).toBe("192.168.5.26");
  expect(freeAddress("192.168.5.26/28", new Set(), () => 0)).toBe("192.168.5.27");
});

test("a taken address is skipped, and a full subnet says so", () => {
  const taken = new Set<string>();
  for (let i = 0; i < 5; i++) taken.add(freeAddress("10.0.0.1/28", taken));
  expect(taken.size).toBe(5);
  expect(() => freeAddress("10.0.0.1/28", taken)).toThrow("every address on the sandbox bridge");
});

test("a bridge without a usable IPv4 subnet is refused", () => {
  for (const cidr of ["none", "", "10.0.0.1", "10.0.0.1/30", "10.0.0.1/4", "fd42::1/64"]) expect(() => parseBridge(cidr), cidr).toThrow("needs an IPv4 subnet");
});
