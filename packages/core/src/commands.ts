import { z } from "zod";
import type { TurnId } from "./ids";

export const COMMAND_LIMITS = { textMax: 2_000, wallMs: 120_000, outputBytes: 256 * 1_024, chunkBytes: 4_096 } as const;

export const CommandId = z
  .string()
  .regex(/^cmd_[a-z2-7]{24}$/)
  .brand<"CommandId">();
export type CommandId = z.infer<typeof CommandId>;

export type CommandOutcome = "ok" | "exit_nonzero" | "timeout" | "lost" | "refused";

export type CommandFact =
  | { kind: "turn_requested"; turn: TurnId }
  | { kind: "pr_settled"; turn: TurnId; failure: string | null }
  | { kind: "command_requested"; id: CommandId; text: string; by: string }
  | { kind: "command_started"; id: CommandId; runId: string; at?: Date }
  | { kind: "command_ended"; id: CommandId; outcome: CommandOutcome; exitCode: number | null };

export interface EndedCommand {
  id: CommandId;
  text: string;
  by: string;
  outcome: CommandOutcome;
  exitCode: number | null;
}

export interface OpenCommand {
  id: CommandId;
  text: string;
  by: string;
  runId: string | null;
  /** When command.started was recorded; null before it, or when the reader does not carry it. */
  startedAt?: Date | null;
}

export interface CommandsView {
  open: OpenCommand | null;
  unpushed: readonly EndedCommand[];
}

export const NO_COMMANDS: CommandsView = { open: null, unpushed: [] };

export function commandsOf(facts: readonly CommandFact[]): CommandsView {
  const requested = new Map<CommandId, OpenCommand>();
  const ended: { command: EndedCommand; at: number }[] = [];
  const turns: { turn: TurnId; at: number }[] = [];
  const pushedBy = new Set<TurnId>();
  facts.forEach((fact, at) => {
    switch (fact.kind) {
      case "turn_requested":
        turns.push({ turn: fact.turn, at });
        return;
      case "pr_settled":
        if (fact.failure === null || fact.failure === "no_changes") pushedBy.add(fact.turn);
        return;
      case "command_requested":
        requested.set(fact.id, { id: fact.id, text: fact.text, by: fact.by, runId: null });
        return;
      case "command_started": {
        const asked = requested.get(fact.id);
        if (asked) requested.set(fact.id, { ...asked, runId: fact.runId, ...(fact.at ? { startedAt: fact.at } : {}) });
        return;
      }
      case "command_ended": {
        const asked = requested.get(fact.id);
        requested.delete(fact.id);
        if (asked && fact.outcome !== "refused") ended.push({ command: { id: fact.id, text: asked.text, by: asked.by, outcome: fact.outcome, exitCode: fact.exitCode }, at });
        return;
      }
    }
  });
  const pushed = (end: number) => turns.some((t) => t.at > end && pushedBy.has(t.turn));
  return {
    open: [...requested.values()][0] ?? null,
    unpushed: ended.filter((e) => !pushed(e.at)).map((e) => e.command),
  };
}

/**
 * A command whose run ended without its end, and whose stop-command keeps failing, is ended lost this long after it
 * started, and its sandbox is terminated so whatever survived the stop dies with it. runCommand's run lasts at most 5
 * minutes, so this leaves the reactor's backoff about 15 minutes of stop attempts.
 */
export const COMMAND_STOP_DEADLINE_MS = 20 * 60_000;

/** How long a reactor run waits before it asks the queue whether a running command's run is alive. */
export const COMMAND_POLL_MS = 15_000;

const TIMEOUT_EXITS: ReadonlySet<number> = new Set([124, 137]);

/** `timeout -k 5 120` exits 124, or 137 after the kill. A command that exits so on its own before the wall is an ordinary failure. */
export function commandOutcomeOf(exitCode: number, elapsedMs: number): CommandOutcome {
  if (exitCode === 0) return "ok";
  return TIMEOUT_EXITS.has(exitCode) && elapsedMs >= COMMAND_LIMITS.wallMs ? "timeout" : "exit_nonzero";
}
