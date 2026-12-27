import { HARD_DEADLINE_GRACE_MS, NO_LLM_USAGE, RepoFullName, SandboxId, SnapshotId, TurnId } from "@factory/core";
import { describeDb, freshDatabase, type TestDatabase, NO_LIMIT, started } from "@factory/testing";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { claimJob } from "./jobs";
import { admitLlmCall, closeLlmAccess, type LlmCallRequest, llmTurnToken, settleLlmCall, turnOfLlmToken } from "./llm";
import { migrate } from "./migrate";
import { createDatabase, type Database } from "./pool";
import { rebuild } from "./projections";
import { seedRepo } from "./repos";
import { llmCalls, llmClosedTurns } from "./schema";
import { sealingKeysFrom } from "./sealed";
import { loadTurnProgress, recordTurnFact, type TurnFact } from "./turns";

const key = sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: randomBytes(32).toString("base64") });
const turnA = TurnId.parse("turn_aaaaaaaaaaaaaaaaaaaaaaaa");

describe("the per-turn token", () => {
  test("is the same every time for a turn, names it, and differs between turns and keys", () => {
    const token = llmTurnToken(key, turnA);
    expect(llmTurnToken(key, turnA)).toBe(token);
    expect(turnOfLlmToken(key, token)).toBe(turnA);
    expect(llmTurnToken(key, TurnId.parse("turn_bbbbbbbbbbbbbbbbbbbbbbbb"))).not.toBe(token);
    expect(turnOfLlmToken(sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: randomBytes(32).toString("base64") }), token)).toBeNull();
  });

  test("a token for another turn with this turn's MAC, a truncated MAC, or junk names no turn", () => {
    const [version, , tag] = llmTurnToken(key, turnA).split(".");
    expect(turnOfLlmToken(key, `${version}.${Buffer.from("turn_bbbbbbbbbbbbbbbbbbbbbbbb").toString("base64url")}.${tag}`)).toBeNull();
    expect(turnOfLlmToken(key, llmTurnToken(key, turnA).slice(0, -2))).toBeNull();
    for (const junk of ["", "sft1", "sft1..", "Bearer x", `sft2.${llmTurnToken(key, turnA).slice(5)}`]) expect(turnOfLlmToken(key, junk)).toBeNull();
  });

  test("during a key rotation, a token minted under the previous key still names its turn, and new tokens use the current key", () => {
    const oldKey = randomBytes(32).toString("base64");
    const minted = llmTurnToken(sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: oldKey }), turnA);
    const newKey = randomBytes(32).toString("base64");
    const rotating = sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: newKey, FACTORY_ENCRYPTION_KEY_PREVIOUS: oldKey });
    expect(turnOfLlmToken(rotating, minted)).toBe(turnA);
    expect(llmTurnToken(rotating, turnA)).toBe(llmTurnToken(sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: newKey }), turnA));
    expect(turnOfLlmToken(sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: newKey }), minted)).toBeNull();
  });
});

describeDb("the LLM call ledger on Postgres", () => {
  let database: TestDatabase;
  let pg: Database;
  const now = new Date("2026-11-25T12:00:00Z");
  const deadline = new Date("2026-11-25T15:00:00Z");

  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 6);
    await seedRepo(pg.db, RepoFullName.parse("acme/web"));
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  const sandboxId = SandboxId.parse("sbx-llm1");
  const claim = () => claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Create hello.txt", repo: RepoFullName.parse("acme/web"), claimedBy: "owner" }, NO_LIMIT).then(started);
  const record = async (turn: TurnId, fact: TurnFact) => recordTurnFact(pg.db, await loadTurnProgress(pg.db, turn), fact);
  async function runningTurn(): Promise<TurnId> {
    const { turn } = await claim();
    for (const fact of [
      { kind: "sandbox_reserved", name: "fx-llm", recipeHash: null, baseBranch: "main" },
      { kind: "sandbox_attached", name: "fx-llm", sandboxId, snapshotId: SnapshotId.parse("snp-llm1"), credential: "proxy" },
      { kind: "workspace_prepared", path: "/workspace/llm", baseSha: "c".repeat(40), mode: "scratch" },
      { kind: "turn_started", runId: "trn-llm", sandboxId, deadline, credential: "proxy" },
    ] satisfies TurnFact[])
      await record(turn, fact);
    return turn;
  }
  const call = (turn: TurnId, over: Partial<LlmCallRequest> = {}): LlmCallRequest => ({
    id: randomUUID(),
    turn,
    endpoint: "messages",
    model: "claude-opus-5-5",
    reserveNanoUsd: 1_000,
    now,
    ...over,
  });

  test("a call is admitted only while its turn runs and before its deadline plus grace", async () => {
    const { turn: pending } = await claim();
    expect(await admitLlmCall(pg.db, call(pending))).toEqual({ kind: "refused", reason: "not_running" });
    expect(await admitLlmCall(pg.db, call(TurnId.parse("turn_nonexistent00000000000")))).toEqual({ kind: "refused", reason: "unknown_turn" });

    const turn = await runningTurn();
    expect(await admitLlmCall(pg.db, call(turn))).toEqual({ kind: "admitted" });
    const late = new Date(deadline.getTime() + HARD_DEADLINE_GRACE_MS);
    expect(await admitLlmCall(pg.db, call(turn, { now: late }))).toEqual({ kind: "refused", reason: "expired" });

    await record(turn, { kind: "turn_ended", outcome: "done", lastSeq: 0, costUsd: null });
    expect(await admitLlmCall(pg.db, call(turn)), "recording turn.ended revokes the token").toEqual({ kind: "refused", reason: "not_running" });
  });

  test("settling replaces the reserve with the measured cost exactly once, and the turn cost sums the settled calls", async () => {
    const turn = await runningTurn();
    const first = call(turn, { reserveNanoUsd: 5_000 });
    const second = call(turn, { reserveNanoUsd: 5_000 });
    await admitLlmCall(pg.db, first);
    await admitLlmCall(pg.db, second);

    const usage = { ...NO_LLM_USAGE, input: 10, output: 2 };
    expect(await settleLlmCall(pg.db, first.id, { usage, costNanoUsd: 1_200, end: "complete", upstreamStatus: 200, now })).toBe(true);
    expect(await settleLlmCall(pg.db, first.id, { usage, costNanoUsd: 9_999, end: "client_gone", upstreamStatus: 200, now }), "a second settle is a no-op").toBe(false);
    expect(await settleLlmCall(pg.db, second.id, { usage: null, costNanoUsd: 0, end: "upstream_status", upstreamStatus: 529, now })).toBe(true);
    const third = call(turn, { reserveNanoUsd: 8_800 });
    expect(await admitLlmCall(pg.db, third)).toEqual({ kind: "admitted" });
    await settleLlmCall(pg.db, third.id, { usage, costNanoUsd: 300, end: "complete", upstreamStatus: 200, now });
    expect(await closeLlmAccess(pg.db, turn, { settleMs: 0 })).toBe(1.5e-6);
    const [row] = await pg.db.select().from(llmCalls).where(eq(llmCalls.id, first.id));
    expect(row).toMatchObject({ costNanoUsd: 1_200, end: "complete", usage });
  });

  test("the turn cost waits for open calls, then counts a call still open at its reserve", async () => {
    const turn = await runningTurn();
    const open = call(turn, { reserveNanoUsd: 3_000 });
    await admitLlmCall(pg.db, open);
    const waited = closeLlmAccess(pg.db, turn, { settleMs: 5_000, pollMs: 20 });
    await Bun.sleep(100);
    await settleLlmCall(pg.db, open.id, { usage: NO_LLM_USAGE, costNanoUsd: 700, end: "client_gone", upstreamStatus: 200, now });
    expect(await waited).toBe(7e-7);

    const other = await runningTurn();
    await admitLlmCall(pg.db, call(other, { reserveNanoUsd: 3_000 }));
    expect(await closeLlmAccess(pg.db, other, { settleMs: 50, pollMs: 10 })).toBe(3e-6);
  });

  test("closing a turn's model access refuses its calls while turns.state still reads running, and closing again changes nothing", async () => {
    const turn = await runningTurn();
    await admitLlmCall(pg.db, call(turn));
    expect(await closeLlmAccess(pg.db, turn, { settleMs: 0 })).toBe(1e-6);
    expect(await admitLlmCall(pg.db, call(turn)), "turn.ended is not written yet").toEqual({ kind: "refused", reason: "not_running" });
    expect(await closeLlmAccess(pg.db, turn, { settleMs: 0 }), "an end_turn retry").toBe(1e-6);
    expect(await pg.db.select().from(llmClosedTurns).where(eq(llmClosedTurns.turnId, turn))).toHaveLength(1);
  });

  test("calls racing the close are either in the ledger before the sum or refused", async () => {
    for (let round = 0; round < 5; round++) {
      const turn = await runningTurn();
      const calls = Array.from({ length: 12 }, () => call(turn, { reserveNanoUsd: 1 }));
      const admissions = calls.map((c) => admitLlmCall(pg.db, c));
      const cost = await closeLlmAccess(pg.db, turn, { settleMs: 0 });
      const admitted = (await Promise.all(admissions)).filter((a) => a.kind === "admitted").length;
      expect(Math.round(cost * 1e9), `round ${round}: the sum holds every admitted call`).toBe(admitted);
      expect(await admitLlmCall(pg.db, call(turn)), "none after the close").toEqual({ kind: "refused", reason: "not_running" });
    }
  });

  test("db:rebuild keeps the ledger and the close", async () => {
    const turn = await runningTurn();
    await admitLlmCall(pg.db, call(turn));
    await closeLlmAccess(pg.db, turn, { settleMs: 0 });
    await rebuild(pg.db);
    expect(await closeLlmAccess(pg.db, turn, { settleMs: 0 })).toBe(1e-6);
    expect(await admitLlmCall(pg.db, call(turn)), "the close survives the rebuild").toEqual({ kind: "refused", reason: "not_running" });
  });
});
