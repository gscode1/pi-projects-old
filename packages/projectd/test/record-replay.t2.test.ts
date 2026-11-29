// M2-6 (06 §4.4): a recorded trial (pi session file + projectd RPC log) converts to a pp-faux script that replays on
// a fresh child with the same assistant messages, tool calls and usage, and the same RPC event sequence.

import { readFileSync } from "node:fs";
import { scriptFromRecording } from "@pp/faux/record";
import { batch, error, text, tool } from "@pp/faux/script";
import { describe, expect, it } from "vitest";
import { parseRpcLog } from "../src/rpc/events.ts";
import { startChild, type T2Child } from "./t2-harness.ts";

async function runTrial(c: T2Child, prompts: string[]): Promise<{ session: string; rpcLog: string }> {
  for (const p of prompts) {
    const from = c.events.length;
    expect(await c.backend.prompt(p)).toEqual({ ok: true });
    await c.waitFor((e) => e.type === "agent_settled", 30_000, from);
  }
  const { sessionFile } = await c.backend.getState();
  if (sessionFile === null) throw new Error("no session file");
  return { session: readFileSync(sessionFile, "utf8"), rpcLog: readFileSync(c.rpcLog, "utf8") };
}

/** What a replay must reproduce: role, content, stop reason and usage of each message (not ids of entries or times). */
function messages(session: string): unknown[] {
  return session
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => JSON.parse(l) as { type: string; message?: Record<string, unknown> })
    .filter((e) => e.type === "message" && e.message?.["role"] !== "system")
    .map(({ message: m = {} }) => {
      if (m["role"] !== "assistant") return { role: m["role"], content: m["content"], toolCallId: m["toolCallId"] };
      return { role: "assistant", content: m["content"], stopReason: m["stopReason"], usage: m["usage"] };
    });
}

/** Inbound RPC event types, streaming deltas collapsed (their count follows random chunking, S1). */
function rpcTypes(log: string): string[] {
  const out: string[] = [];
  for (const l of parseRpcLog(log)) {
    if (l.dir !== "in") continue;
    const t = l.type === "response" ? `response:${l.command ?? ""}` : l.type;
    if (t === "message_update" && out.at(-1) === t) continue;
    out.push(t);
  }
  return out;
}

describe("record → faux replay", () => {
  it("a recorded trial replays with identical messages, tool calls, usage and event sequence", async () => {
    const u = (n: number) => ({ input: 100 * n, output: 10 * n, cacheRead: n, cacheWrite: 0, cost: 0.001 * n });
    const recorded = await startChild({
      steps: [
        tool("read", { path: "README.md" }, "call-read-1", { usage: u(1), thinking: "look first" }),
        batch([tool("ls", { path: "." }, "call-ls-1"), tool("grep", { pattern: "test", path: "." }, "call-grep-1")], {
          usage: u(2),
        }),
        text("first answer", { usage: u(3) }),
        error(429, { usage: u(0) }),
        text("second answer after a retry", { usage: u(4) }),
      ],
    });
    const prompts = ["look at the repo", "and again"];
    const trial = await runTrial(recorded, prompts);
    await recorded.kill();

    const replay = scriptFromRecording(trial);
    expect(replay.prompts).toEqual(prompts);
    expect(replay.script.steps.map((s) => s.kind)).toEqual(["tools", "tools", "text", "error", "text"]);

    const again = await startChild(replay.script);
    const replayed = await runTrial(again, replay.prompts);
    expect(messages(replayed.session)).toEqual(messages(trial.session));
    expect(rpcTypes(replayed.rpcLog)).toEqual(rpcTypes(trial.rpcLog));
  });
});
