// The per-child watchdog signals of 01 §3.1 that come from the RPC stream: `last_event_at`, `open_tools`,
// `open_span`, `turns`, `usage`. `run_state`, `active_ms` and `pgid_alive` are the actor's (M5). Fed by any
// `ChildBackend` (RpcBackend in T2, FakeBackend in T1); the tick only reads it.

import type { BackendEvent, SpanKind, TurnUsage } from "../backend/types.ts";
import type { Clock } from "../clock/index.ts";

export interface OpenTool {
  name: string;
  startedAt: number;
}

export class ChildSignals {
  /** Monotonic ms of the last event of any kind. */
  lastEventAt: number;
  /** `toolCallId → {name, started_at}`; role tools are exempt (04 §1.1, D81) and never enter it. */
  readonly openTools = new Map<string, OpenTool>();
  openSpan: { kind: SpanKind; startedAt: number } | null = null;
  turns = 0;
  usage: TurnUsage = { input_tokens: 0, output_tokens: 0, cache_tokens: 0, cost_micros: 0 };

  constructor(
    private readonly clock: Clock,
    private readonly exempt: ReadonlySet<string>,
  ) {
    this.lastEventAt = clock.monotonicMs();
  }

  /** Subscribe with `backend.onEvent((e) => signals.apply(e))`. */
  apply(e: BackendEvent): void {
    const now = this.clock.monotonicMs();
    this.lastEventAt = now;
    switch (e.type) {
      case "tool_start":
        if (!this.exempt.has(e.toolName)) this.openTools.set(e.toolCallId, { name: e.toolName, startedAt: now });
        break;
      case "tool_end":
        this.openTools.delete(e.toolCallId);
        break;
      case "span_start":
        this.openSpan = { kind: e.span, startedAt: now };
        break;
      case "span_end":
        this.openSpan = null;
        break;
      case "turn_end":
        this.turns++;
        this.usage = {
          input_tokens: this.usage.input_tokens + e.usage.input_tokens,
          output_tokens: this.usage.output_tokens + e.usage.output_tokens,
          cache_tokens: this.usage.cache_tokens + e.usage.cache_tokens,
          cost_micros: this.usage.cost_micros + e.usage.cost_micros,
        };
        break;
      case "agent_settled":
      case "exit":
        // Nothing runs after a settle or an exit: a tool pi never ended is gone with the run.
        this.openTools.clear();
        this.openSpan = null;
        break;
      default:
        break;
    }
  }

  /** `int.gap` (01 §6): nothing is known about the time that passed, so every baseline restarts at `now`. */
  rebase(now: number): void {
    this.lastEventAt = now;
    for (const t of this.openTools.values()) t.startedAt = now;
    if (this.openSpan !== null) this.openSpan.startedAt = now;
  }

  /**
   * The oldest non-exempt open tool, which R2 compares with the per-tool limit (01 §3.3). `skip` leaves out the calls
   * that are judged by their own `due_at` instead (a `bash` call with a registered shell, D278).
   */
  oldestOpenTool(skip?: (toolCallId: string) => boolean): (OpenTool & { toolCallId: string }) | undefined {
    let oldest: (OpenTool & { toolCallId: string }) | undefined;
    for (const [toolCallId, t] of this.openTools) {
      if (skip?.(toolCallId) === true) continue;
      if (oldest === undefined || t.startedAt < oldest.startedAt) oldest = { toolCallId, ...t };
    }
    return oldest;
  }
}
