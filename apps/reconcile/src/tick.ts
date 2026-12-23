import { type GateReason, reconcileDue, type TaskStarter } from "@factory/core";
import { type Db, readGate, recordHeartbeat } from "@factory/db";

export type TickResult = { at: string; started: { runId: string } | null; reasons: GateReason[] };

/**
 * Starts reconcile only when something is due, so an idle factory leaves its queue empty. The tick's UTC minute names the run, so a
 * second start in the same minute returns the first run.
 */
export async function tick(tasks: TaskStarter, db: Db, now: Date): Promise<TickResult> {
  const minute = new Date(Math.floor(now.getTime() / 60_000) * 60_000);
  const at = minute.toISOString();
  const reasons = reconcileDue(await readGate(db), now);
  const started = reasons.length > 0 ? await tasks.start("reconcile", [{ at }], `reconcile:${at}`) : null;
  await recordHeartbeat(db, { name: "cron", detail: { started: started !== null, reasons } }, minute);
  return { at, started, reasons };
}
