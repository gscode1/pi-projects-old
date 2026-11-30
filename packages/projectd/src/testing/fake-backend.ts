import { appendFileSync } from "node:fs";
import type { Clock } from "../clock/index.ts";
import type {
  BackendCommand,
  BackendEvent,
  BackendState,
  ChildBackend,
  CommandResult,
  ContextUsage,
  SessionStats,
  StreamingBehavior,
} from "../backend/types.ts";
import { testModule } from "./sentinel.ts";

testModule("__pp_test_sentinel__ fake-backend");

export type FakeMethod = "prompt" | "steer" | "abort" | "clear_queue" | "close_stdin";

export type FakeTraceEntry =
  | { mono: number; kind: "call"; method: FakeMethod; text?: string; streamingBehavior?: StreamingBehavior }
  | { mono: number; kind: "event"; event: BackendEvent };

/**
 * T1 stand-in for a pi child (06 §2: no pi, fake clock, exact trace assertions). Commands answer from per-method
 * queues (default `ok`); `onCommand` lets a test react, e.g. emit `agent_start` after a `prompt`. Every call and
 * event lands in `trace` with the fake clock's monotonic time.
 */
export class FakeBackend implements ChildBackend {
  readonly trace: FakeTraceEntry[] = [];
  state: BackendState = { model: "faux/model", isStreaming: false, sessionFile: null };
  commands: BackendCommand[] = [];
  /** What `getContextUsage` answers (K5 at 80 %). */
  context: ContextUsage | null = null;
  stats: SessionStats = { input_tokens: 0, output_tokens: 0, cache_tokens: 0, cost_micros: 0 };
  onCommand: ((method: FakeMethod, text?: string) => void) | undefined;

  private readonly clock: Clock;
  private readonly rpcLog: string | undefined;
  private logSeq = 0;
  private readonly toolNames = new Map<string, string>();
  private readonly listeners = new Set<(e: BackendEvent) => void>();
  private readonly outputListeners = new Set<(text: string) => void>();
  private readonly queued = new Map<FakeMethod, CommandResult[]>();
  private exited = false;

  /** `rpcLog`: the path the real backend would write (`logs/rpc-<run>.jsonl`); tool starts and ends are logged to it. */
  constructor(clock: Clock, opts: { rpcLog?: string } = {}) {
    this.clock = clock;
    this.rpcLog = opts.rpcLog;
  }

  /** Queues the next answers for `method`, in order. */
  respond(method: FakeMethod, ...results: CommandResult[]): void {
    this.queued.set(method, [...(this.queued.get(method) ?? []), ...results]);
  }

  emit(event: BackendEvent): void {
    if (this.exited) throw new Error("FakeBackend: event after exit");
    if (event.type === "agent_start") this.state = { ...this.state, isStreaming: true };
    if (event.type === "agent_settled") this.state = { ...this.state, isStreaming: false };
    if (event.type === "turn_end") {
      this.stats = {
        input_tokens: this.stats.input_tokens + event.usage.input_tokens,
        output_tokens: this.stats.output_tokens + event.usage.output_tokens,
        cache_tokens: this.stats.cache_tokens + event.usage.cache_tokens,
        cost_micros: this.stats.cost_micros + event.usage.cost_micros,
      };
    }
    if (event.type === "exit") this.exited = true;
    this.trace.push({ mono: this.clock.monotonicMs(), kind: "event", event });
    this.logTool(event);
    for (const l of [...this.listeners]) l(event);
  }

  prompt(text: string, opts?: { streamingBehavior?: StreamingBehavior }): Promise<CommandResult> {
    return this.command("prompt", text, opts?.streamingBehavior);
  }
  steer(text: string): Promise<CommandResult> {
    return this.command("steer", text);
  }
  abort(): Promise<CommandResult> {
    return this.command("abort");
  }
  clearQueue(): Promise<CommandResult> {
    return this.command("clear_queue");
  }
  getState(): Promise<BackendState> {
    return Promise.resolve({ ...this.state });
  }
  getSessionStats(): Promise<SessionStats> {
    return Promise.resolve({ ...this.stats });
  }
  getContextUsage(): Promise<ContextUsage | null> {
    return Promise.resolve(this.context === null ? null : { ...this.context });
  }
  getCommands(): Promise<BackendCommand[]> {
    return Promise.resolve(this.commands.map((c) => ({ ...c })));
  }
  closeStdin(): void {
    this.record("close_stdin");
    this.onCommand?.("close_stdin");
  }
  onEvent(listener: (event: BackendEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  onOutput(listener: (text: string) => void): () => void {
    this.outputListeners.add(listener);
    return () => this.outputListeners.delete(listener);
  }
  /** Raw live text, as `RpcBackend` derives it from pi's session events (the attach stream, 04 §3). */
  emitOutput(text: string): void {
    for (const l of [...this.outputListeners]) l(text);
  }

  /** The content-free RPC log lines of `RpcBackend` that the resume prompt reads (04 §7.2, ADR 0001 S9). */
  private logTool(e: BackendEvent): void {
    if (this.rpcLog === undefined || (e.type !== "tool_start" && e.type !== "tool_end")) return;
    if (e.type === "tool_start") this.toolNames.set(e.toolCallId, e.toolName);
    const line = {
      seq: this.logSeq++,
      ts_mono: this.clock.monotonicMs(),
      ts_wall: this.clock.wallMs(),
      dir: "in",
      type: e.type === "tool_start" ? "tool_execution_start" : "tool_execution_end",
      toolCallId: e.toolCallId,
      toolName: e.type === "tool_start" ? e.toolName : (this.toolNames.get(e.toolCallId) ?? ""),
      ...(e.type === "tool_end" ? { isError: e.isError } : {}),
    };
    appendFileSync(this.rpcLog, `${JSON.stringify(line)}\n`);
  }

  /** The trace without times, for exact sequence assertions. */
  sequence(): string[] {
    return this.trace.map((t) => (t.kind === "call" ? `call:${t.method}` : `event:${t.event.type}`));
  }

  private record(method: FakeMethod, text?: string, streamingBehavior?: StreamingBehavior): void {
    const entry: FakeTraceEntry = { mono: this.clock.monotonicMs(), kind: "call", method };
    if (text !== undefined) entry.text = text;
    if (streamingBehavior !== undefined) entry.streamingBehavior = streamingBehavior;
    this.trace.push(entry);
  }

  private command(method: FakeMethod, text?: string, sb?: StreamingBehavior): Promise<CommandResult> {
    this.record(method, text, sb);
    if (this.exited) return Promise.resolve({ ok: false, error: "child exited" });
    const result = this.queued.get(method)?.shift() ?? { ok: true };
    this.onCommand?.(method, text);
    return Promise.resolve(result);
  }
}
