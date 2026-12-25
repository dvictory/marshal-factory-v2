type Env = Record<string, string | undefined>;

/** Where people open the dashboard. Pull request bodies, Slack messages and source comments link there. */
export function publicUrlOf(env: Env): string {
  const url = env.FACTORY_PUBLIC_URL;
  if (!url) throw new Error("set FACTORY_PUBLIC_URL to the dashboard's URL");
  return url;
}

/**
 * The model proxy's URL as a sandbox reaches it. On a host with the egress gateway that is a name only the gateway
 * serves, so it differs from the address people use.
 */
export const llmUrlOf = (env: Env): string => env.FACTORY_LLM_URL || new URL("/api/llm", publicUrlOf(env)).toString();

/** Where GitHub, Linear and Slack call the factory, when only its webhook routes are on the internet. The dashboard's own URL otherwise. */
export const webhookOriginOf = (env: Env, publicUrl: string = publicUrlOf(env)): string => new URL(env.FACTORY_WEBHOOK_URL || publicUrl).origin;

/**
 * How new work gets in. `poll` needs no address the internet can reach: `pollSources` reads each source every few minutes,
 * and no webhook is asked for. `webhook` also has GitHub and Linear call `webhookOriginOf`, which the internet must then reach.
 */
export type Ingress = "poll" | "webhook";

export function ingressOf(env: Env): Ingress {
  const value = env.FACTORY_INGRESS || "poll";
  if (value !== "poll" && value !== "webhook") throw new Error(`FACTORY_INGRESS must be poll or webhook, not ${JSON.stringify(value)}`);
  return value;
}
