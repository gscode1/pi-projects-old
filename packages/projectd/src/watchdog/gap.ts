// Clock-gap handling (01 §6, D73, D160-D163). The detection is `clock/tick.ts`; this is what a gap does to the
// watchdog: one grace window per child, the coordinator's run time without the gap, and the due waits that move
// instead of firing.

import type { Db } from "../store/db.ts";
import type { ChildSignals } from "../rpc/signals.ts";

/** A wait expiry that came due during a gap moves this far ahead of the tick that saw the gap (01 §6). */
export const GAP_DEFER_MS = 5 * 60_000;

/**
 * One child's grace after `int.gap`: no R0/R2/R4/R6 until `until`, and the start window counts from `windowFrom`.
 * A second gap inside the window restarts it; windows never add up (D161).
 */
export class GapGrace {
  until = 0;
  windowFrom = 0;

  /** Baselines (`last_event_at`, open tools, open span) are reset to `now`, and one idle window of grace opens. */
  open(now: number, idleMs: number, signals: ChildSignals | undefined): void {
    signals?.rebase(now);
    this.until = now + idleMs;
    this.windowFrom = now;
  }

  /** The start window's start: a gap during launch or dispatch restarts it instead of ending it at once. */
  windowStart(base: number): number {
    return Math.max(base, this.windowFrom);
  }
}

/**
 * The part of a monotonic delta that no tick explains. A suspend leaves the monotonic clock behind (the delta is
 * small), but where it does not, and after an event-loop stall, this much of the delta is not run time (D73, D162).
 */
export function gapExcessMs(dmMs: number, tickMs: number): number {
  return Math.max(0, dmMs - tickMs);
}

/** `waiting_coordinator` expiries already due when a gap is seen move to `now + 5 min` instead of firing (D163). */
export function deferWaitExpiries(db: Db, wallNow: number): number {
  return db
    .prepare(
      `UPDATE threads SET wait_expires_at = ? WHERE state = 'waiting_coordinator' AND wait_expires_at IS NOT NULL
         AND wait_expires_at <= ?`,
    )
    .run(wallNow + GAP_DEFER_MS, wallNow).changes as number;
}
