import { describe, expect, it } from "vitest";
import type { BackendEvent } from "../src/backend/types.ts";
import { FakeBackend } from "../src/testing/fake-backend.ts";
import { FakeClock } from "../src/testing/clock.ts";

describe("FakeBackend (04 §4, T1)", () => {
  it("records calls and events with fake-clock times for exact trace assertions", async () => {
    const clock = new FakeClock();
    const b = new FakeBackend(clock);
    const seen: BackendEvent["type"][] = [];
    b.onEvent((e) => seen.push(e.type));
    b.onCommand = (method) => {
      if (method === "prompt") b.emit({ type: "agent_start" });
    };

    expect(await b.prompt("hi")).toEqual({ ok: true });
    clock.advance(1_000);
    b.emit({ type: "turn_end", usage: { input_tokens: 10, output_tokens: 5, cache_tokens: 0, cost_micros: 42 } });
    b.emit({ type: "agent_settled", aborted: false });

    expect(b.sequence()).toEqual(["call:prompt", "event:agent_start", "event:turn_end", "event:agent_settled"]);
    expect(b.trace.map((t) => t.mono)).toEqual([0, 0, 1_000, 1_000]);
    expect(seen).toEqual(["agent_start", "turn_end", "agent_settled"]);
    expect(await b.getSessionStats()).toEqual({ input_tokens: 10, output_tokens: 5, cache_tokens: 0, cost_micros: 42 });
    expect((await b.getState()).isStreaming).toBe(false);
  });

  it("answers from queued results, then defaults to ok; refuses after exit", async () => {
    const b = new FakeBackend(new FakeClock());
    b.respond("prompt", { ok: false, error: "unknown model" });
    expect(await b.prompt("a")).toEqual({ ok: false, error: "unknown model" });
    expect(await b.prompt("b", { streamingBehavior: "followUp" })).toEqual({ ok: true });
    expect(b.trace[1]).toMatchObject({ kind: "call", method: "prompt", text: "b", streamingBehavior: "followUp" });
    b.emit({ type: "exit", code: null, signal: "SIGKILL" });
    expect(await b.abort()).toEqual({ ok: false, error: "child exited" });
    expect(() => b.emit({ type: "agent_start" })).toThrow();
  });
});
