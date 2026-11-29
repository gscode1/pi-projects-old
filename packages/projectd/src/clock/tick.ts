// The tick source and gap detection of 01 §6. A tick only reads and enqueues (01 §3.1); this module decides when one
// runs and whether the time since the previous one is a gap. Handling a gap (grace window, timer coalescing) is M5-7.

import type { Clock } from "./index.ts";

export interface ClockSample {
  mono: number;
  wall: number;
}

export interface GapCheck {
  /** Monotonic and wall deltas since the previous tick, ms. */
  dmMs: number;
  dwMs: number;
  /** `skew`: |dw − dm| > threshold (suspend or NTP step); `stall`: dm > tick + threshold (event-loop stall). */
  gap: "skew" | "stall" | null;
}

export function sample(clock: Clock): ClockSample {
  return { mono: clock.monotonicMs(), wall: clock.wallMs() };
}

/** 01 §6 gap rule, with `clock.tick` and `clock.gap_threshold` (04 §6). */
export function detectGap(prev: ClockSample, cur: ClockSample, o: { tickMs: number; thresholdMs: number }): GapCheck {
  const dmMs = cur.mono - prev.mono;
  const dwMs = cur.wall - prev.wall;
  let gap: GapCheck["gap"] = null;
  if (Math.abs(dwMs - dmMs) > o.thresholdMs) gap = "skew";
  else if (dmMs > o.tickMs + o.thresholdMs) gap = "stall";
  return { dmMs, dwMs, gap };
}

/** Starts calling `onTick`; returns a stop function. Real builds tick every `clock.tick` of real time. */
export type TickSource = (onTick: () => void) => () => void;

export function intervalTicks(tickMs: number): TickSource {
  return (onTick) => {
    const timer = setInterval(onTick, tickMs);
    return () => clearInterval(timer);
  };
}

/** Runs `onGap` for each tick whose delta since the previous tick is a gap (01 §6 → `int.gap`). */
export function gapWatcher(
  clock: Clock,
  o: { tickMs: number; thresholdMs: number },
  onGap: (check: GapCheck) => void,
): () => void {
  let prev = sample(clock);
  return () => {
    const cur = sample(clock);
    const check = detectGap(prev, cur, o);
    prev = cur;
    if (check.gap !== null) onGap(check);
  };
}
