import { ingressOf, type SetupStep, setupChecklist } from "@factory/core";
import { loadSetupFacts } from "@factory/db";
import { requirePrincipal } from "./principal";
import { db, sealingKey } from "./services";

export async function setupSteps(): Promise<SetupStep[]> {
  const me = await requirePrincipal();
  const facts = await loadSetupFacts(db().db, sealingKey(), Boolean(process.env.ANTHROPIC_API_KEY), me.id);
  return setupChecklist({ ...facts, webhookReady: facts.webhookReady || ingressOf(process.env) === "poll" });
}
