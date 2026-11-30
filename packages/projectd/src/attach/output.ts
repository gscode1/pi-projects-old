// What `pp attach` shows of a thread: the plain text of pi's session events (assistant text, tool calls and their
// outcome), one record at a time. Thinking, tool output and message bodies other than the assistant's streamed text are
// not shown: attach is a window on what the thread says and does, not a copy of its context. The text is raw here; the
// hub runs it through the sanitizer before anyone can read it (03 §5).

import type { PiRecord } from "../rpc/events.ts";

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Longest tool-argument summary shown on a `> tool` line. */
const ARGS_MAX = 160;

function argsSummary(args: unknown): string {
  if (!isObj(args)) return "";
  const s = JSON.stringify(args);
  return s.length > ARGS_MAX ? `${s.slice(0, ARGS_MAX)}...` : s;
}

/** The text a pi record adds to the attach stream, or undefined when it adds none. */
export function outputText(r: PiRecord): string | undefined {
  switch (r.type) {
    case "message_update": {
      const e = r["assistantMessageEvent"];
      if (isObj(e) && e["type"] === "text_delta" && typeof e["delta"] === "string") return e["delta"];
      return undefined;
    }
    case "message_end": {
      const m = r["message"];
      return isObj(m) && m["role"] === "assistant" ? "\n" : undefined;
    }
    case "tool_execution_start": {
      const name = typeof r["toolName"] === "string" ? r["toolName"] : "?";
      const args = argsSummary(r["args"]);
      return `> ${name}${args === "" ? "" : ` ${args}`}\n`;
    }
    case "tool_execution_end":
      return r["isError"] === true ? "  (tool error)\n" : undefined;
    case "agent_start":
      return "-- run started --\n";
    case "agent_settled":
      return "-- run ended --\n";
    default:
      return undefined;
  }
}
