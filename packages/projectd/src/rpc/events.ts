// pi 1.7.0 RPC record → 01 §3.1 signal mapping, and the content-free RPC log summary of a record (04 §7.2). Pure
// functions over parsed JSON; `RpcBackend` feeds them.

import type { BackendEvent, TurnUsage } from "../backend/types.ts";

export type PiRecord = Record<string, unknown> & { type: string };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);

/** pi-ai `Usage` (`{input, output, cacheRead, cacheWrite, cost: {total}}`) → one `usage` row's numbers (01 §7). */
export function parseUsage(u: unknown): TurnUsage {
  if (!isObj(u)) return { input_tokens: 0, output_tokens: 0, cache_tokens: 0, cost_micros: 0 };
  const cost = isObj(u["cost"]) ? num(u["cost"]["total"]) : 0;
  return {
    input_tokens: num(u["input"]),
    output_tokens: num(u["output"]),
    cache_tokens: num(u["cacheRead"]) + num(u["cacheWrite"]),
    cost_micros: Math.round(cost * 1_000_000),
  };
}

/**
 * 01 §3.1 "pi event → signal mapping". `undefined` for records that are not session events (`response`). Every other
 * record is at least `activity` (it moves `last_event_at`), `agent_end` included: it is not a run end.
 */
export function toSignal(r: PiRecord): BackendEvent | undefined {
  switch (r.type) {
    case "response":
      return undefined;
    case "agent_start":
      return { type: "agent_start" };
    case "agent_settled":
      return { type: "agent_settled", aborted: r["aborted"] === true };
    case "tool_execution_start":
      return { type: "tool_start", toolCallId: String(r["toolCallId"]), toolName: String(r["toolName"]) };
    case "tool_execution_end":
      return { type: "tool_end", toolCallId: String(r["toolCallId"]), isError: r["isError"] === true };
    case "auto_retry_start":
      return { type: "span_start", span: "retry" };
    case "auto_retry_end":
      return { type: "span_end", span: "retry" };
    case "compaction_start":
      return { type: "span_start", span: "compaction" };
    case "compaction_end":
      return { type: "span_end", span: "compaction" };
    case "turn_end":
      return { type: "turn_end", usage: parseUsage(isObj(r["message"]) ? r["message"]["usage"] : undefined) };
    case "message_end": {
      const m = isObj(r["message"]) ? r["message"] : {};
      if (m["role"] !== "assistant") return { type: "activity", piType: r.type };
      return { type: "message_end", stopReason: str(m["stopReason"]), errorMessage: str(m["errorMessage"]) };
    }
    default:
      return { type: "activity", piType: r.type };
  }
}

/** One RPC log line (04 §7.2): type, ids, times and sizes, never content. */
export interface RpcLogLine {
  seq: number;
  ts_mono: number;
  ts_wall: number;
  /** `in`: a record from pi's stdout; `out`: a command projectd wrote; `exit`: the child is gone. */
  dir: "in" | "out" | "exit";
  type: string;
  bytes?: number;
  id?: string;
  command?: string;
  success?: boolean;
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  role?: string;
  stopReason?: string;
  aborted?: boolean;
  usage?: TurnUsage;
  code?: number | null;
  signal?: string | null;
}

/** The content-free fields of a record from pi; `bytes` is the line's UTF-8 size. */
export function summarize(r: PiRecord): Omit<RpcLogLine, "seq" | "ts_mono" | "ts_wall" | "dir" | "bytes"> {
  const s: Omit<RpcLogLine, "seq" | "ts_mono" | "ts_wall" | "dir" | "bytes"> = { type: r.type };
  if (typeof r["id"] === "string") s.id = r["id"];
  if (r.type === "response") {
    if (typeof r["command"] === "string") s.command = r["command"];
    s.success = r["success"] === true;
  }
  if (typeof r["toolCallId"] === "string") s.toolCallId = r["toolCallId"];
  if (typeof r["toolName"] === "string") s.toolName = r["toolName"];
  if (r.type === "tool_execution_end") s.isError = r["isError"] === true;
  if (r.type === "agent_settled") s.aborted = r["aborted"] === true;
  if (isObj(r["message"])) {
    const m = r["message"];
    if (typeof m["role"] === "string") s.role = m["role"];
    if (typeof m["stopReason"] === "string") s.stopReason = m["stopReason"];
    if (r.type === "turn_end") s.usage = parseUsage(m["usage"]);
  }
  return s;
}

/** Parses an RPC log; a torn last line (projectd killed mid-write) is skipped. */
export function parseRpcLog(text: string): RpcLogLine[] {
  const out: RpcLogLine[] = [];
  for (const l of text.split("\n")) {
    if (l === "") continue;
    try {
      out.push(JSON.parse(l) as RpcLogLine);
    } catch {
      // only the last line can be torn
    }
  }
  return out;
}

/**
 * Tool calls that completed (`tool_execution_end`) after log line `afterSeq`, in completion order: the resume
 * prompt's completed-call list (01 §3.5, ADR 0001 S9). A call that started but has no end was interrupted.
 */
export function completedToolCalls(
  log: readonly RpcLogLine[],
  afterSeq = -1,
): { completed: { toolCallId: string; toolName: string; isError: boolean }[]; interrupted: string[] } {
  const started = new Map<string, string>();
  const completed: { toolCallId: string; toolName: string; isError: boolean }[] = [];
  for (const l of log) {
    if (l.seq <= afterSeq || l.dir !== "in" || l.toolCallId === undefined) continue;
    if (l.type === "tool_execution_start") started.set(l.toolCallId, l.toolName ?? "");
    if (l.type === "tool_execution_end") {
      const name = l.toolName ?? started.get(l.toolCallId) ?? "";
      started.delete(l.toolCallId);
      completed.push({ toolCallId: l.toolCallId, toolName: name, isError: l.isError === true });
    }
  }
  return { completed, interrupted: [...started.keys()] };
}
