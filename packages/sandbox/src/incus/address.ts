import { randomInt } from "node:crypto";
import { isIPv4 } from "node:net";

const toNumber = (address: string): number => address.split(".").reduce((sum, octet) => sum * 256 + Number(octet), 0);
const toAddress = (value: number): string => [24, 16, 8, 0].map((shift) => Math.floor(value / 2 ** shift) % 256).join(".");

/** Left to the gateway and to a person who wants a fixed address on the bridge. */
const RESERVED_AT_START = 10;

/** An Incus bridge's `ipv4.address`, such as `10.77.0.1/22`: the gateway's own address and the subnet's length. */
export function parseBridge(cidr: string): { gateway: string; first: number; last: number } {
  const [gateway = "", prefix = ""] = cidr.split("/");
  const bits = Number(prefix);
  if (!isIPv4(gateway) || !/^\d{1,2}$/.test(prefix) || bits < 8 || bits > 28) throw new Error(`the sandbox bridge needs an IPv4 subnet from /8 to /28, not ${JSON.stringify(cidr)}`);
  const size = 2 ** (32 - bits);
  const base = Math.floor(toNumber(gateway) / size) * size;
  return { gateway, first: base + RESERVED_AT_START, last: base + size - 2 };
}

/** Random rather than lowest, so the address of a sandbox that just ended is unlikely to belong to another one a moment later. */
export function freeAddress(cidr: string, taken: ReadonlySet<string>, random: (max: number) => number = randomInt): string {
  const { gateway, first, last } = parseBridge(cidr);
  const span = last - first + 1;
  const offset = random(span);
  for (let step = 0; step < span; step++) {
    const address = toAddress(first + ((offset + step) % span));
    if (address !== gateway && !taken.has(address)) return address;
  }
  throw new Error(`every address on the sandbox bridge ${cidr} is taken`);
}
