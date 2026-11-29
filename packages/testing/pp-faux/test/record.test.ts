// Record → faux (06 §4.4): step mapping from a session file, pacing from the RPC log's times.
import { describe, expect, it } from "vitest";
import { scriptFromRecording } from "../src/record.ts";

const usage = { input: 10, output: 200, cacheRead: 1, cacheWrite: 2, totalTokens: 213, cost: { total: 0.5 } };
const msg = (m: Record<string, unknown>) => JSON.stringify({ type: "message", id: "x", message: m });

describe("scriptFromRecording", () => {
  it("maps stop reasons to steps, keeps tool-call ids and usage, and paces from the RPC log", () => {
    const session = [
      JSON.stringify({ type: "session", version: 3 }),
      msg({ role: "system", content: "" }),
      msg({ role: "user", content: [{ type: "text", text: "go" }] }),
      msg({
        role: "assistant",
        content: [
          { type: "thinking", thinking: "hm" },
          { type: "text", text: "calling" },
          { type: "toolCall", id: "toolu_1", name: "read", arguments: { path: "a" } },
        ],
        usage,
        stopReason: "toolUse",
      }),
      msg({ role: "toolResult", toolCallId: "toolu_1", content: [] }),
      msg({ role: "assistant", content: [], usage, stopReason: "error", errorMessage: "529 overloaded" }),
      msg({ role: "assistant", content: [{ type: "text", text: "cut" }], usage, stopReason: "length" }),
      msg({ role: "user", content: "next" }),
      msg({ role: "assistant", content: [], usage, stopReason: "aborted" }),
      '{"type":"mess', // torn by a kill
    ].join("\n");
    const at = (type: string, ts: number) => JSON.stringify({ dir: "in", type, role: "assistant", ts_mono: ts });
    const rpcLog = [
      at("message_start", 0),
      at("message_end", 2000),
      at("message_start", 5000),
      at("message_end", 5010),
    ].join("\n");
    const { script, prompts } = scriptFromRecording({ session, rpcLog });
    expect(prompts).toEqual(["go", "next"]);
    const u = { input: 10, output: 200, cacheRead: 1, cacheWrite: 2, cost: 0.5 };
    expect(script.steps).toEqual([
      {
        kind: "tools",
        calls: [{ name: "read", id: "toolu_1", args: { path: "a" } }],
        text: "calling",
        thinking: "hm",
        tps: 100,
        usage: u,
      },
      { kind: "error", status: 529, message: "529 overloaded", usage: u },
      { kind: "length", text: "cut", usage: u },
      { kind: "hang" },
    ]);
  });
});
