import { describe, expect, it } from "vitest";
import { realClock } from "../src/clock/index.ts";
import { FakeClock } from "../src/testing/clock.ts";

describe("Clock (04 §8.1)", () => {
  it("fake clock moves monotonic and wall time separately", () => {
    const c = new FakeClock({ wallMs: 1_000_000, monotonicMs: 50 });
    c.advance(30_000);
    expect([c.monotonicMs(), c.wallMs()]).toEqual([30_050, 1_030_000]);
    c.advanceMono(5_000); // event-loop stall: monotonic only
    expect([c.monotonicMs(), c.wallMs()]).toEqual([35_050, 1_030_000]);
    c.advanceWall(3_600_000); // suspend or NTP step: wall only
    expect([c.monotonicMs(), c.wallMs()]).toEqual([35_050, 4_630_000]);
    c.advanceWall(-10_000); // the wall clock may step back
    expect(c.wallMs()).toBe(4_620_000);
    expect(() => c.advanceMono(-1)).toThrow(RangeError);
  });

  it("real clock reads monotonic and wall time", () => {
    const a = realClock.monotonicMs();
    expect(realClock.monotonicMs()).toBeGreaterThanOrEqual(a);
    expect(realClock.wallMs()).toBeGreaterThan(Date.UTC(2025, 0, 1));
  });
});
