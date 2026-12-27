import { type Exclusive, IncusSandboxes } from "./api";
import { incusConfig } from "./config";
import { incusTransport } from "./transport";

export { type Exclusive, INCUS_TIMINGS, type IncusDeps, IncusSandboxes, type IncusTimings, MAKE_ROOM_IDLE_MS, oneAtATime } from "./api";
export { DEFAULT_MAX_SANDBOXES, type IncusConfig, incusConfig, type IncusEndpoint, type InstanceType } from "./config";
export { egressGateway, type EgressGateway, egressGatewayConfig } from "./egress";
export { janitor, type Sweep } from "./janitor";
export { IncusError } from "./rest";
export { type IncusTransport, incusTransport } from "./transport";

export function incusSandboxes(env: Record<string, string | undefined>, exclusive?: Exclusive): IncusSandboxes {
  const config = incusConfig(env);
  return new IncusSandboxes({ transport: incusTransport(config.endpoint), config, ...(exclusive ? { exclusive } : {}) });
}
