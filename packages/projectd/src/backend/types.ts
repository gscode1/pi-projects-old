// `ChildBackend` (04 §4, P66): the RPC-level interface over one child's `SpawnResult`. `RpcBackend` (M2) implements
// it for pi's JSONL RPC; `FakeBackend` (src/testing) implements it for T1. Events are already the 01 §3.1 signals,
// so the watchdog and run-end logic never see pi's raw event names.

export interface TurnUsage {
  input_tokens: number;
  output_tokens: number;
  cache_tokens: number;
  cost_micros: number;
}

export type SpanKind = "retry" | "compaction";

/** 01 §3.1 "pi event → signal mapping"; `activity` is any other pi event (it only moves `last_event_at`). */
export type BackendEvent =
  | { type: "agent_start" }
  | { type: "agent_settled"; aborted: boolean }
  | { type: "tool_start"; toolCallId: string; toolName: string }
  | { type: "tool_end"; toolCallId: string; isError: boolean }
  | { type: "span_start"; span: SpanKind }
  | { type: "span_end"; span: SpanKind }
  | { type: "turn_end"; usage: TurnUsage }
  | { type: "message_end"; stopReason: string | null; errorMessage: string | null }
  | { type: "activity"; piType: string }
  | { type: "exit"; code: number | null; signal: string | null };

/** pi's `{success, error}` command response; `ok: false` on `prompt` is a preflight failure (S5, 01 T5/T6). */
export type CommandResult = { ok: true; cleared?: readonly string[] } | { ok: false; error: string };

export interface BackendState {
  model: string | null;
  isStreaming: boolean;
  sessionFile: string | null;
}

/** One RPC `get_commands` entry (03 §1.6 check 5): an extension command, a prompt template or a skill. */
export interface BackendCommand {
  name: string;
  source: string;
}

export interface SessionStats {
  input_tokens: number;
  output_tokens: number;
  cache_tokens: number;
  cost_micros: number;
}

/** pi's own context estimate (`get_session_stats.contextUsage`); `percent` is 0-100, null right after a compaction. */
export interface ContextUsage {
  tokens: number | null;
  window: number;
  percent: number | null;
}

export type StreamingBehavior = "steer" | "followUp";

export interface ChildBackend {
  prompt(text: string, opts?: { streamingBehavior?: StreamingBehavior }): Promise<CommandResult>;
  steer(text: string): Promise<CommandResult>;
  abort(): Promise<CommandResult>;
  /** `ok: true` carries the text pi dropped from its steering and follow-up queues (`cleared`, 01 §3.5 step 2). */
  clearQueue(): Promise<CommandResult>;
  getState(): Promise<BackendState>;
  getSessionStats(): Promise<SessionStats>;
  /** The session's context fill (K5 at `coordinator.rotate_context_pct`); null when pi cannot say. */
  getContextUsage(): Promise<ContextUsage | null>;
  getCommands(): Promise<BackendCommand[]>;
  /** Closing stdin is the last polite stop step before signals (`stop.stdin_close`, 01 §3.5). */
  closeStdin(): void;
  /** Returns an unsubscribe function. */
  onEvent(listener: (event: BackendEvent) => void): () => void;
  /** The child's live text for `pp attach` (04 §3), raw: the attach hub sanitizes it. Optional: only threads attach. */
  onOutput?(listener: (text: string) => void): () => void;
}
