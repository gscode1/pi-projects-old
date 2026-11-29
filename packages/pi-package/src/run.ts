// Delivered-id state in the child (01 §4 "Delivered-id state in the child", D17): set from each coordinator
// `run_start{run_gen, delivered}` and narrowed by the `unacked` list of every ack-taking tool result (M3-2). The
// nudge (M3-3) reads `unacked`; projectd stays the authority for acks.

import type { RunStartPayload } from "@pp/protocol";

export type DeliveredEvent = RunStartPayload["delivered"][number];

export class RunTracker {
  runGen: number | undefined;
  delivered: DeliveredEvent[] = [];
  private pending = new Set<string>();
  private readonly listeners: ((p: RunStartPayload) => void)[] = [];

  /** projectd sends `run_start` before every coordinator prompt write, so this replaces the previous run's state. */
  start(p: RunStartPayload): void {
    this.runGen = p.run_gen;
    this.delivered = p.delivered;
    this.pending = new Set(p.delivered.map((d) => d.event_id));
    for (const l of this.listeners) l(p);
  }

  /** From an ack-taking tool result: the delivered ids projectd still holds unacked. */
  setUnacked(ids: readonly string[]): void {
    this.pending = new Set(ids);
  }

  get unacked(): string[] {
    return [...this.pending];
  }

  onStart(listener: (p: RunStartPayload) => void): void {
    this.listeners.push(listener);
  }
}
