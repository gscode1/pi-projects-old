// Active time (01 §6): the sum of monotonic deltas while a thread is `running` or `stalled`, persisted in
// `threads.active_ms` at every tick and, within one tick, at every state exit. Deadlines pause in every other state
// (P49). A restart or a monotonic jump never adds more than the monotonic delta: the first sight of a thread only sets
// its baseline, and wall time is never read.

import type { Clock } from "../clock/index.ts";
import type { Db } from "../store/db.ts";

export class ActiveTime {
  private readonly marks = new Map<string, number>();

  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
  ) {}

  /** Accrues every thread that is accruing or just stopped; call it before the actors' tick. */
  tick(): void {
    const now = this.clock.monotonicMs();
    const rows = this.db.prepare("SELECT id FROM threads WHERE state IN ('running', 'stalled')").all() as {
      id: string;
    }[];
    const add = this.db.prepare("UPDATE threads SET active_ms = active_ms + ? WHERE id = ?");
    const live = new Set<string>();
    for (const { id } of rows) {
      live.add(id);
      const prev = this.marks.get(id);
      if (prev !== undefined && now > prev) add.run(Math.round(now - prev), id);
      this.marks.set(id, now);
    }
    for (const [id, prev] of [...this.marks]) {
      if (live.has(id)) continue;
      if (now > prev) add.run(Math.round(now - prev), id);
      this.marks.delete(id);
    }
  }
}
