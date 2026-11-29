import type { Clock } from "../clock/index.ts";
import { testModule } from "./sentinel.ts";

testModule("__pp_test_sentinel__ clock");

/**
 * T1 clock. `advance` moves both clocks in lockstep (a normal tick); `advanceMono` and `advanceWall` move one alone,
 * which is how a test simulates a suspend or an NTP step (01 §6, 04 §8.1).
 */
export class FakeClock implements Clock {
  private mono: number;
  private wall: number;

  constructor(opts: { wallMs?: number; monotonicMs?: number } = {}) {
    this.wall = opts.wallMs ?? Date.UTC(2026, 0, 1);
    this.mono = opts.monotonicMs ?? 0;
  }

  monotonicMs(): number {
    return this.mono;
  }

  wallMs(): number {
    return this.wall;
  }

  advance(ms: number): void {
    this.advanceMono(ms);
    this.advanceWall(ms);
  }

  advanceMono(ms: number): void {
    if (ms < 0) throw new RangeError("monotonic time never goes back");
    this.mono += ms;
  }

  /** May be negative: the wall clock can step back (NTP). */
  advanceWall(ms: number): void {
    this.wall += ms;
  }
}
