// S20 (plan §2 stage B, the first test of M5-2): (a) which pi events bound a retry and a compaction span, so
// `rpc.span_start/end` (01 §3.1) are what pi really emits; (b) the longest silence between `rpc.*` events while a
// `high`/`xhigh` run streams, which the idle factors of 01 §3.2 (D19) must stay above. T2: real pi 1.7.0 over pp-faux.
import { readFileSync } from "node:fs";
import { error, text } from "@pp/faux/script";
import { describe, expect, it } from "vitest";
import type { BackendEvent } from "../src/backend/types.ts";
import { parseRpcLog } from "../src/rpc/events.ts";
import { startChild } from "./t2-harness.ts";

const TRIALS = 5;
const spans = (events: readonly { e: BackendEvent }[]) =>
  events.flatMap(({ e }) => (e.type === "span_start" || e.type === "span_end" ? [`${e.type}:${e.span}`] : []));

/** The pi event names the rpc log recorded, in order, without the streaming and message noise. */
const piNames = (rpcLog: string) =>
  parseRpcLog(readFileSync(rpcLog, "utf8"))
    .filter((l) => l.dir === "in" && /retry|compaction|summarization/.test(l.type))
    .map((l) => l.type);

describe("S20a: span event names", () => {
  it("a forced 503 opens and closes a retry span on auto_retry_start/end, 5/5", { timeout: 120_000 }, async () => {
    let named = 0;
    for (let i = 0; i < TRIALS; i++) {
      const c = await startChild({ steps: [error(503), text("after the retry")] });
      expect(await c.backend.prompt("go")).toEqual({ ok: true });
      await c.waitFor((e) => e.type === "agent_settled", 60_000);
      if (
        JSON.stringify(spans(c.events)) === JSON.stringify(["span_start:retry", "span_end:retry"]) &&
        JSON.stringify(piNames(c.rpcLog)) === JSON.stringify(["auto_retry_start", "auto_retry_end"])
      ) {
        named++;
      }
      expect(c.signals.openSpan).toBeNull();
      await c.kill();
    }
    expect(named).toBe(TRIALS);
  });

  // The finding that corrects the probe's wording (05 S20): pi-ai 1.7.0's retry pattern lists 429, 500, 502-504, 520,
  // 524 and 525, so a scripted 529 is a plain provider error with no span; the faux scripts use 503.
  it("a scripted 529 is not retried: no span, one error stop", { timeout: 60_000 }, async () => {
    const c = await startChild({ steps: [error(529)] });
    expect(await c.backend.prompt("go")).toEqual({ ok: true });
    await c.waitFor((e) => e.type === "agent_settled", 30_000);
    expect(spans(c.events)).toEqual([]);
    expect(piNames(c.rpcLog)).toEqual([]);
  });
});

describe("S20a: compaction", () => {
  it(
    "a run over a small context window brackets the compaction in span events, 5/5",
    { timeout: 120_000 },
    async () => {
      // pi compacts when the context passes `contextWindow − reserveTokens` and more than `keepRecentTokens` (20k) of
      // older messages exist, so two big prompts; the third scripted step answers the summarization call.
      const big = "lorem ipsum dolor sit amet ".repeat(5000);
      let named = 0;
      for (let i = 0; i < TRIALS; i++) {
        const c = await startChild({
          model: { contextWindow: 20_000, maxTokens: 500 },
          steps: [
            text("first", { usage: { input: 100, output: 50 } }),
            text("second", { usage: { input: 30_000, output: 50 } }),
            text("summary of the earlier conversation"),
          ],
        });
        for (const t of [big, big]) {
          const from = c.events.length;
          expect(await c.backend.prompt(t)).toEqual({ ok: true });
          await c.waitFor((e) => e.type === "agent_settled", 30_000, from);
        }
        const names = piNames(c.rpcLog);
        if (
          JSON.stringify(spans(c.events)) === JSON.stringify(["span_start:compaction", "span_end:compaction"]) &&
          JSON.stringify(names) === JSON.stringify(["compaction_start", "compaction_end"])
        ) {
          named++;
        }
        expect(c.signals.openSpan).toBeNull();
        await c.kill();
      }
      expect(named).toBe(TRIALS);
    },
  );
});

describe("S20b: event cadence while thinking", () => {
  // Faux cannot make a provider hide its thinking, so this records the cadence of a slow thinking stream: pi emits
  // `message_update` events as the thinking arrives, and the longest silence stays far below idle base × factor
  // (10 min × 2 at `xhigh`, 01 §3.2). What a real provider that hides thinking does is the orchestrator's real-model run.
  it("a slow thinking-and-text stream leaves no gap near the idle limit, 5/5", { timeout: 120_000 }, async () => {
    let worst = 0;
    for (let i = 0; i < TRIALS; i++) {
      const c = await startChild({
        steps: [text("the answer ".repeat(40), { thinking: "weighing the options ".repeat(60), tps: 400 })],
      });
      expect(await c.backend.prompt("think")).toEqual({ ok: true });
      await c.waitFor((e) => e.type === "agent_settled", 30_000);
      const at = c.events.map((x) => x.at);
      for (let k = 1; k < at.length; k++) worst = Math.max(worst, (at[k] as number) - (at[k - 1] as number));
      await c.kill();
    }
    expect(worst).toBeLessThan(10_000);
  });
});
