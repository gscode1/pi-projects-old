// Test-only module, never in a release bundle.
//
// Record → faux replay (06 §4.4, plan §3 M2): a recorded trial becomes a pp-faux script. The assistant messages and
// their tool calls come from the pi session file; the timing comes from projectd's RPC log `logs/rpc-<run>.jsonl`,
// which holds no content (04 §7.2). Replaying the script on a fresh child reproduces the run at $0.

import type { Script, Step, ToolArgs, ToolCallSpec, Usage } from "./script.ts";
import { testModule } from "./sentinel.ts";

testModule("__pp_test_sentinel__ pp-faux/record");

/** The RPC log fields this module reads (projectd `rpc/events.ts` `RpcLogLine`). */
type LogLine = { dir?: string; type?: string; role?: string; ts_mono?: number };

export interface Recording {
  /** The pi session file (JSONL, session format v3). */
  session: string;
  /** The RPC log of the run(s) that wrote it; optional, it only adds pacing. */
  rpcLog?: string;
}

export interface Replay {
  script: Script;
  /** The user prompts, in order, to send again. */
  prompts: string[];
}

/** Below this a recorded stream is too short to pace; pi-ai's faux default speed is used. */
const MIN_PACED_MS = 50;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

function lines(text: string): unknown[] {
  return text
    .split("\n")
    .filter((l) => l.trim() !== "")
    .flatMap((l) => {
      try {
        return [JSON.parse(l) as unknown];
      } catch {
        return []; // a torn last line after a kill
      }
    });
}

function usageOf(u: unknown): Usage | undefined {
  if (!isObj(u)) return undefined;
  return {
    input: num(u["input"]),
    output: num(u["output"]),
    cacheRead: num(u["cacheRead"]),
    cacheWrite: num(u["cacheWrite"]),
    cost: isObj(u["cost"]) ? num(u["cost"]["total"]) : 0,
  };
}

function userText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b): b is Record<string, unknown> => isObj(b) && b["type"] === "text")
    .map((b) => String(b["text"]))
    .join("");
}

/** Streaming duration of each assistant message, in order (message_start → message_end in the RPC log). */
function durations(rpcLog: string | undefined): number[] {
  if (rpcLog === undefined) return [];
  const out: number[] = [];
  let start: number | undefined;
  for (const l of lines(rpcLog) as LogLine[]) {
    if (l.dir !== "in" || l.role !== "assistant") continue;
    if (l.type === "message_start") start = l.ts_mono;
    if (l.type === "message_end" && start !== undefined && l.ts_mono !== undefined) {
      out.push(l.ts_mono - start);
      start = undefined;
    }
  }
  return out;
}

function stepOf(m: Record<string, unknown>, ms: number | undefined): Step {
  const usage = usageOf(m["usage"]);
  const blocks = Array.isArray(m["content"]) ? m["content"].filter(isObj) : [];
  const text = blocks
    .filter((b) => b["type"] === "text")
    .map((b) => String(b["text"]))
    .join("");
  const thinking = blocks
    .filter((b) => b["type"] === "thinking")
    .map((b) => String(b["thinking"]))
    .join("");
  const calls: ToolCallSpec[] = blocks
    .filter((b) => b["type"] === "toolCall")
    // Parsed from JSON, so every value is a JSON value.
    .map((b) => ({
      name: String(b["name"]),
      id: String(b["id"]),
      args: (isObj(b["arguments"]) ? b["arguments"] : {}) as ToolArgs,
    }));
  const withUsage = <T extends Step>(s: T): T => (usage === undefined ? s : { ...s, usage });
  switch (m["stopReason"]) {
    case "aborted":
      // The provider was still streaming when the run was aborted: replay it as a hang that the abort ends.
      return { kind: "hang" };
    case "error": {
      const message = typeof m["errorMessage"] === "string" ? m["errorMessage"] : "recorded provider error";
      const status = /^(\d{3})\b/.exec(message)?.[1];
      return withUsage({ kind: "error", status: status === undefined ? 500 : Number(status), message });
    }
    case "length":
      return withUsage({ kind: "length", ...(text === "" ? {} : { text }) });
    default: {
      const out = (usage?.output ?? 0) > 0 && ms !== undefined && ms >= MIN_PACED_MS;
      const paced = out ? { tps: Math.max(1, Math.round((usage?.output ?? 0) / (ms / 1000))) } : {};
      const extra = { ...(thinking === "" ? {} : { thinking }), ...paced };
      if (calls.length > 0) return withUsage({ kind: "tools", calls, ...(text === "" ? {} : { text }), ...extra });
      return withUsage({ kind: "text", text, ...extra });
    }
  }
}

/** Converts a recorded trial to a pp-faux script plus the prompts that drove it. */
export function scriptFromRecording(r: Recording): Replay {
  const times = durations(r.rpcLog);
  const steps: Step[] = [];
  const prompts: string[] = [];
  for (const e of lines(r.session)) {
    if (!isObj(e) || e["type"] !== "message" || !isObj(e["message"])) continue;
    const m = e["message"];
    if (m["role"] === "user") prompts.push(userText(m["content"]));
    if (m["role"] === "assistant") {
      steps.push(stepOf(m, times[steps.length]));
    }
  }
  // The recorded model is not carried over: the replay runs on pp-faux's own model, which settings.json selects.
  return { script: { steps }, prompts };
}
