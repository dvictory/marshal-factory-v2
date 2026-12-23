export const CRASH_POINTS = [
  "after-reserve",
  "after-create",
  "after-attach",
  "after-prepare",
  "after-setup-launch",
  "after-setup",
  "after-refresh-fetch",
  "after-input",
  "after-turn-started",
  "after-driver-start",
  "ingest-before-commit",
  "ingest-after-commit",
  "after-finished-ingested",
  "after-turn-ended",
  "after-pr-start",
] as const;
export type CrashPoint = (typeof CRASH_POINTS)[number];

export interface IngestBatch {
  from: number;
  to: number;
}

export type CrashHook = (point: CrashPoint, batch?: IngestBatch) => void | Promise<void>;

export const noCrash: CrashHook = () => {};

/** A queue retry reaches these points again with the same arguments, so a self-kill there would kill every retry too. */
const REACHED_AGAIN_BY_A_RETRY = ["after-prepare", "after-setup-launch", "after-setup", "after-refresh-fetch", "after-input", "ingest-before-commit", "ingest-after-commit", "after-finished-ingested", "after-pr-start"] as const;
type ReachedOnce = Exclude<CrashPoint, (typeof REACHED_AGAIN_BY_A_RETRY)[number]>;

export type SelfKill = { point: ReachedOnce; seq: null } | { point: "ingest-after-commit"; seq: number };

const isReachedOnce = (point: CrashPoint): point is ReachedOnce => !(REACHED_AGAIN_BY_A_RETRY as readonly string[]).includes(point);

export function parseSelfKill(spec: string): SelfKill {
  const match = /^([a-z-]+)(?:@seq(\d+))?$/.exec(spec);
  const point = CRASH_POINTS.find((p) => p === match?.[1]);
  const seq = match?.[2] === undefined ? null : Number(match[2]);
  if (point === "ingest-after-commit" && seq !== null) return { point, seq };
  if (point && seq === null && isReachedOnce(point)) return { point, seq };
  throw new Error(`crashAt ${JSON.stringify(spec)} must be ingest-after-commit@seq<N> or one of ${CRASH_POINTS.filter(isReachedOnce).join(", ")}`);
}

/** The batch that holds seq N commits once, so only the run that committed it dies there. */
export function selfKillAt(kill: SelfKill): CrashHook {
  return (at, batch) => {
    if (at !== kill.point) return;
    if (kill.seq !== null && (!batch || kill.seq < batch.from || kill.seq > batch.to)) return;
    console.error(JSON.stringify({ level: "warn", msg: "crashAt: SIGKILL", point: at, batch }));
    process.kill(process.pid, "SIGKILL");
  };
}
