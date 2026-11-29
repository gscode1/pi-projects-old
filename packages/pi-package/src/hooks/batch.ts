// The terminating-batch state of one run (01 §4 rules 1-2, D21, D81). pi terminates a batch only when every result in
// it terminates, so a terminal tool must run alone: the package reads the batch from the assistant `message_end` it
// caches and blocks every non-terminal sibling with `terminate: true`. After an accepted terminal tool, every later
// call in the run is blocked too (projectd rejects role tools then with `E_STALE_RUN`; built-ins rely on this hook).
// The same cache holds the raw `toolCall.arguments` the S21 fallback forwards with a terminal tool's `req` (03 §2.4).

import { isToolName, TOOLS } from "@pp/protocol";

export const TERMINAL_BATCH_REASON = "E_TERMINAL_BATCH: not executed: the terminal call must be last and alone";
export const AFTER_TERMINAL_REASON = "E_TERMINAL_BATCH: not executed: a terminal call was already accepted in this run";

export function isTerminalTool(name: string): boolean {
  return isToolName(name) && TOOLS[name].terminal;
}

interface CachedCall {
  name: string;
  /** Exactly what the model sent: pi coerces a copy before `execute` (`"5"` → `5`, `"x"` → `["x"]`). */
  args: unknown;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

/** The tool calls of an assistant message, or `undefined` for any other message. */
export function toolCallsOf(message: unknown): Map<string, CachedCall> | undefined {
  if (!isRecord(message) || message.role !== "assistant" || !Array.isArray(message.content)) return undefined;
  const calls = new Map<string, CachedCall>();
  for (const c of message.content as unknown[]) {
    if (!isRecord(c) || c.type !== "toolCall" || typeof c.id !== "string" || typeof c.name !== "string") continue;
    calls.set(c.id, { name: c.name, args: c.arguments });
  }
  return calls;
}

export class BatchState {
  /** The tool calls of the last assistant message (the batch now being preflighted). */
  private calls = new Map<string, CachedCall>();
  /** Ids of the batch that held the first accepted terminal call: its terminal siblings may still run (D21). */
  private acceptedBatch: ReadonlySet<string> | undefined;

  /** From every assistant `message_end`. */
  setBatch(calls: Map<string, CachedCall>): void {
    this.calls = calls;
  }

  has(toolCallId: string): boolean {
    return this.calls.has(toolCallId);
  }

  rawArgs(toolCallId: string): unknown {
    return this.calls.get(toolCallId)?.args;
  }

  get terminalAccepted(): boolean {
    return this.acceptedBatch !== undefined;
  }

  /** A terminal tool returned a result that is not an error: projectd accepted it. */
  accept(toolCallId: string): void {
    if (this.acceptedBatch !== undefined) return;
    this.acceptedBatch = this.calls.has(toolCallId) ? new Set(this.calls.keys()) : new Set([toolCallId]);
  }

  /** The block reason for this call, or `undefined` to let it run. */
  check(toolName: string, toolCallId: string): string | undefined {
    const terminal = isTerminalTool(toolName);
    if (this.acceptedBatch !== undefined && !(terminal && this.acceptedBatch.has(toolCallId))) {
      return AFTER_TERMINAL_REASON;
    }
    if (terminal || !this.calls.has(toolCallId)) return undefined;
    for (const c of this.calls.values()) if (isTerminalTool(c.name)) return TERMINAL_BATCH_REASON;
    return undefined;
  }

  /** At settle: the next prompt is a new run. */
  reset(): void {
    this.calls = new Map();
    this.acceptedBatch = undefined;
  }
}
