// Delivered-id state in the child (01 §4 "Delivered-id state in the child", D17): set from each coordinator
// `run_start{run_gen, delivered}`. The nudge (M3-3) reads it; projectd stays the authority for acks, which a
// terminal tool writes for every delivered event at once (D303).

import type { RunStartPayload } from "@pp/protocol";

export type DeliveredEvent = RunStartPayload["delivered"][number];

export class RunTracker {
  runGen: number | undefined;
  delivered: DeliveredEvent[] = [];
  private readonly listeners: ((p: RunStartPayload) => void)[] = [];

  /** projectd sends `run_start` before every coordinator prompt write, so this replaces the previous run's state. */
  start(p: RunStartPayload): void {
    this.runGen = p.run_gen;
    this.delivered = p.delivered;
    for (const l of this.listeners) l(p);
  }

  onStart(listener: (p: RunStartPayload) => void): void {
    this.listeners.push(listener);
  }
}
