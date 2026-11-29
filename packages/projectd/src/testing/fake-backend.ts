import type { Clock } from "../clock/index.ts";
import type {
  BackendCommand,
  BackendEvent,
  BackendState,
  ChildBackend,
  CommandResult,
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
  stats: SessionStats = { input_tokens: 0, output_tokens: 0, cache_tokens: 0, cost_micros: 0 };
  onCommand: ((method: FakeMethod, text?: string) => void) | undefined;

  private readonly clock: Clock;
  private readonly listeners = new Set<(e: BackendEvent) => void>();
  private readonly queued = new Map<FakeMethod, CommandResult[]>();
  private exited = false;

  constructor(clock: Clock) {
    this.clock = clock;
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
