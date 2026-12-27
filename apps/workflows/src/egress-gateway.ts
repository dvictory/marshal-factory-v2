import { egressGateway, egressGatewayConfig, incusSandboxes } from "@factory/sandbox";

const log = (msg: string, fields: Record<string, unknown> = {}) => console.info(JSON.stringify({ level: "info", component: "egress-gateway", msg, ...fields }));

const incus = incusSandboxes(process.env);
const gateway = await egressGateway({ config: egressGatewayConfig(process.env, await incus.bridgeAddress()), sandboxes: () => incus.sandboxes(), log });
log("egress gateway listening", { https: gateway.httpsPort, http: gateway.httpPort });

await new Promise<void>((resolve) => {
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => resolve());
});
await gateway.close();
process.exit(0);
