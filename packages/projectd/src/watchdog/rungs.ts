// The rung table of 01 §3.3 as one pure function: the tick reads signals, this picks the first matching rung, and the
// actor requests the successor. First match wins, in table order: R1, R0, R8, R8c, R7, R2, R6, R4. No progress signal
// or fingerprint exists in v1 (D1), and threads have no turn cap: the coordinator's R7 turn cap is the caller's `cap`.

import type { WatchdogLimits } from "./limits.ts";
import { BASH_DUE_MARGIN_MS } from "./shell-stuck.ts";

export type Rung = "R1" | "R0" | "R8" | "R8c" | "R7" | "R2" | "R6" | "R4";

/** `launching`/`dispatching` are before `agent_start`; `streaming` after it; `idle` is no run in flight. */
export type RungRunState = "launching" | "dispatching" | "streaming" | "idle";

/** A cap guard that failed at a `turn_end` check (§7): the rung is flagged there, not by the tick. */
export type CapFailure = "thread" | "project" | "turns";

export interface RungInput {
  /** Monotonic ms. */
  now: number;
  limits: WatchdogLimits;
  runState: RungRunState;
  /** `ChildHost.isAlive` (identity check + `kill(-pgid, 0)`), or false after `rpc.exit`. */
  pgidAlive: boolean;
  /** Monotonic start of the start window (spawn while launching, dispatch while dispatching). */
  windowStartedAt: number;
  /** No R0/R2/R4/R6 before this (one idle window after `int.gap`, 01 §6). */
  graceUntil: number;
  /** Time against the deadline: `threads.active_ms` (D9), or the coordinator's gap-adjusted run time (D73). */
  elapsedMs: number;
  deadlineMs: number;
  /** R8c: `threads.extensions` and `threads.steer_sent_period` (D76). Absent for the coordinator. */
  steer?: { extensions: number; sentPeriod: number | null };
  cap: CapFailure | null;
  /** Oldest non-exempt open tool, oldest open span (monotonic start times) and the last `rpc.*` event. */
  oldestToolAt: number | null;
  /**
   * What R2's per-tool limit measures, where it differs from `oldestToolAt`: the oldest open tool without a `bash` call
   * that has a registered shell (D278). Those calls still count as an open tool for R4, so idle cannot fire under them.
   */
  perToolAt?: number | null;
  /**
   * D278: the earliest `due_at` (monotonic ms) among open `bash` calls with a registered shell. Those calls are not in
   * `oldestToolAt`; R2 fires for one only once it is still open a minute past its `due_at`, i.e. the package did not act.
   */
  bashDueAt?: number | null;
  spanAt: number | null;
  lastEventAt: number;
}

export function selectRung(i: RungInput): Rung | null {
  const l = i.limits;
  if (!i.pgidAlive) return "R1";
  const graced = i.now >= i.graceUntil;
  if (
    graced &&
    (i.runState === "launching" || i.runState === "dispatching") &&
    i.now - i.windowStartedAt > l.startWindowMs
  ) {
    return "R0";
  }
  const live = i.runState === "dispatching" || i.runState === "streaming";
  if (live && i.elapsedMs >= i.deadlineMs) return "R8";
  if (
    i.runState === "streaming" &&
    i.steer !== undefined &&
    l.checkpointLeadMs !== null &&
    i.elapsedMs >= i.deadlineMs - l.checkpointLeadMs &&
    i.steer.sentPeriod !== i.steer.extensions
  ) {
    return "R8c";
  }
  if (i.cap !== null) return "R7";
  if (!graced || i.runState !== "streaming") return null;
  const perToolAt = i.perToolAt === undefined ? i.oldestToolAt : i.perToolAt;
  if (perToolAt !== null && i.now - perToolAt > l.perToolMs) return "R2";
  if (i.bashDueAt != null && i.now > i.bashDueAt + BASH_DUE_MARGIN_MS) return "R2";
  if (i.spanAt !== null && i.now - i.spanAt > l.spanMs) return "R6";
  if (i.spanAt === null && i.oldestToolAt === null && i.now - i.lastEventAt > l.idleMs) return "R4";
  return null;
}
