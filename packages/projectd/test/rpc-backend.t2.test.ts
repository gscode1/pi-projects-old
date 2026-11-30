// M2-4 (T2): RpcBackend against real pi 1.7.0 children over pp-faux. First tests S4 (concurrent tools, one hung)
// and S14 (token accounting), then the prompt → settled trace (plan §2.2, §3 M2).

import { readFileSync } from "node:fs";
import { batch, slow, text, tool, type Step } from "@pp/faux/script";
import { describe, expect, it } from "vitest";
import type { BackendEvent, TurnUsage } from "../src/backend/types.ts";
import { realClock } from "../src/clock/index.ts";
import { parseRpcLog } from "../src/rpc/events.ts";
import { eventTypes, startChild } from "./t2-harness.ts";

const isType =
  <T extends BackendEvent["type"]>(t: T) =>
  (e: BackendEvent): e is Extract<BackendEvent, { type: T }> =>
    e.type === t;

describe("RpcBackend prompt → settled (T2)", () => {
  it("traces a faux prompt to agent_settled with usage parsed, and logs it without content", async () => {
    const u = { input: 1234, output: 56, cacheRead: 7, cacheWrite: 8, cost: 0.0421 };
    const c = await startChild({ steps: [text("hello from faux", { usage: u })] });
    expect(await c.backend.getState()).toMatchObject({ model: "pp-faux/faux-1", isStreaming: false });
    expect(await c.backend.prompt("say hello")).toEqual({ ok: true });
    await c.waitFor(isType("agent_settled"));
    expect(eventTypes(c.events)).toEqual([
      "agent_start",
      "activity:turn_start",
      "activity:message_start", // the session's system message (prompt sections and tools)
      "activity:message_end",
      "activity:message_start", // the user prompt
      "activity:message_end",
      "activity:message_start",
      "activity:message_update",
      "message_end",
      "turn_end",
      "activity:agent_end",
      "agent_settled",
    ]);
    const turn = c.events.map((x) => x.e).find(isType("turn_end"));
    expect(turn?.usage).toEqual({ input_tokens: 1234, output_tokens: 56, cache_tokens: 15, cost_micros: 42_100 });
    expect(c.events.map((x) => x.e).find(isType("message_end"))).toEqual({
      type: "message_end",
      stopReason: "stop",
      errorMessage: null,
    });
    expect(c.events.map((x) => x.e).find(isType("agent_settled"))).toEqual({ type: "agent_settled", aborted: false });
    const raw = readFileSync(c.rpcLog, "utf8");
    expect(raw).not.toContain("hello from faux");
    expect(raw).not.toContain("say hello");
    const log = parseRpcLog(raw);
    expect(log[0]).toMatchObject({ dir: "out", type: "get_state" });
    expect(log.filter((l) => l.dir === "out").map((l) => l.type)).toEqual(["get_state", "prompt"]);
    expect(log.find((l) => l.type === "turn_end")?.usage).toEqual(turn?.usage);
    expect(log.every((l, i) => l.seq === i)).toBe(true);
    await c.kill();
    await c.waitFor(isType("exit"));
    expect(c.backend.protocolErrors).toBe(0);
  });
});

describe("S4: concurrent tools, one hung", () => {
  it("open_tools holds only the hung call once its sibling ended, 10/10", { timeout: 60_000 }, async () => {
    const RUNS = 10;
    const steps: Step[] = [];
    for (let i = 0; i < RUNS; i++) {
      steps.push(
        batch([tool("bash", { command: "sleep 1" }, `fast-${i}`), tool("bash", { command: "sleep 600" }, `hung-${i}`)]),
      );
    }
    const c = await startChild({ steps });
    let passes = 0;
    for (let i = 0; i < RUNS; i++) {
      const from = c.events.length;
      expect(await c.backend.prompt(`run ${i}`)).toEqual({ ok: true });
      await c.waitFor((e) => e.type === "tool_start" && e.toolCallId === `hung-${i}`, 20_000, from);
      const both = [...c.signals.openTools.keys()].sort();
      await c.waitFor((e) => e.type === "tool_end" && e.toolCallId === `fast-${i}`, 20_000, from);
      const atEnd = [...c.signals.openTools.keys()];
      await new Promise((r) => setTimeout(r, 300));
      const later = [...c.signals.openTools.keys()];
      const oldest = c.signals.oldestOpenTool();
      if (
        JSON.stringify(both) === JSON.stringify([`fast-${i}`, `hung-${i}`]) &&
        JSON.stringify(atEnd) === JSON.stringify([`hung-${i}`]) &&
        JSON.stringify(later) === JSON.stringify([`hung-${i}`]) &&
        oldest?.toolCallId === `hung-${i}` &&
        oldest.name === "bash"
      ) {
        passes++;
      }
      expect(await c.backend.abort()).toEqual({ ok: true });
      await c.waitFor((e) => e.type === "agent_settled" && e.aborted, 20_000, from);
      expect(c.signals.openTools.size).toBe(0);
    }
    expect(passes).toBe(RUNS);
  });
});

describe("S14: token accounting", () => {
  it(
    "get_session_stats equals Σ turn_end at settle and leads it by at most the in-flight turn; stats p50 < 50 ms",
    { timeout: 60_000 },
    async () => {
      const TURNS = 20;
      const usageOf = (i: number) => ({
        input: 1000 + i,
        output: 50 + i,
        cacheRead: 10,
        cacheWrite: 5,
        cost: 0.001 * (i + 1),
      });
      const rowOf = (i: number): TurnUsage => {
        const u = usageOf(i);
        return {
          input_tokens: u.input,
          output_tokens: u.output,
          cache_tokens: u.cacheRead + u.cacheWrite,
          cost_micros: Math.round(u.cost * 1e6),
        };
      };
      const steps: Step[] = [];
      for (let i = 0; i < TURNS - 1; i++) {
        steps.push(slow(400, tool("read", { path: "README.md" }, `read-${i}`, { usage: usageOf(i) })));
      }
      steps.push(text("done", { usage: usageOf(TURNS - 1) }));
      const c = await startChild({ steps });
      // A plain RPC round trip on the same child and runner: the yardstick for "stats is not slow" (#108).
      const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] ?? Infinity;
      const roundTrips = async () => {
        const out: number[] = [];
        for (let i = 0; i < 20; i++) {
          const t0 = realClock.monotonicMs();
          await c.backend.getState();
          out.push(realClock.monotonicMs() - t0);
        }
        return median(out);
      };
      const baselineBefore = await roundTrips();
      const add = (a: TurnUsage, b: TurnUsage): TurnUsage => ({
        input_tokens: a.input_tokens + b.input_tokens,
        output_tokens: a.output_tokens + b.output_tokens,
        cache_tokens: a.cache_tokens + b.cache_tokens,
        cost_micros: a.cost_micros + b.cost_micros,
      });
      const samples: { turns: number; lead: "none" | "in_flight_turn"; ms: number }[] = [];
      const pending: Promise<void>[] = [];
      c.backend.onEvent((e) => {
        if (e.type !== "turn_end") return;
        const t0 = realClock.monotonicMs();
        pending.push(
          c.backend.getSessionStats().then((stats) => {
            // Compared when the answer arrives: RpcBackend has applied every record pi wrote before it.
            const turns = c.signals.turns;
            const sum = c.signals.usage;
            const lead = JSON.stringify(stats) === JSON.stringify(sum) ? "none" : "in_flight_turn";
            if (lead === "in_flight_turn") expect(stats, `after ${turns} turns`).toEqual(add(sum, rowOf(turns)));
            samples.push({ turns, lead, ms: realClock.monotonicMs() - t0 });
          }),
        );
      });
      await c.backend.prompt("read it twenty times");
      await c.waitFor(isType("agent_settled"), 40_000);
      await Promise.all(pending);
      const final = await c.backend.getSessionStats();
      expect(c.signals.turns).toBe(TURNS);
      const expected = Array.from({ length: TURNS }, (_, i) => rowOf(i)).reduce(add);
      expect(c.signals.usage).toEqual(expected);
      expect(final).toEqual(expected);
      expect(samples).toHaveLength(TURNS);
      const ms = samples.map((s) => s.ms).sort((a, b) => a - b);
      const p50 = ms[Math.floor(ms.length / 2)] ?? Infinity;
      console.log(
        `S14: ${samples.filter((s) => s.lead === "none").length}/${TURNS} stats calls equal Σ turn_end, ` +
          `${samples.filter((s) => s.lead !== "none").length} lead by the in-flight turn; ` +
          `latency p50 ${p50.toFixed(1)} ms, max ${ms.at(-1)?.toFixed(1)} ms`,
      );
      // "stats < 50 ms" (ADR 0001, S14) is ~2 ms on macOS and CI when idle. A loaded runner slows every RPC, so the
      // bound scales with a plain round trip measured here before and after (the slower of the two): the median must
      // stay under max(50 ms, 10x that), and no single call may exceed max(250 ms, 100x that). A regression where
      // stats does real work still fails by a factor; a stalled runner (310 ms seen, #108) moves the baseline too.
      const baseline = Math.max(baselineBefore, await roundTrips());
      console.log(`S14: RPC round-trip baseline p50 ${baseline.toFixed(1)} ms`);
      expect(p50).toBeLessThan(Math.max(50, 10 * baseline));
      expect(ms.at(-1)).toBeLessThan(Math.max(250, 100 * baseline));
    },
  );
});
