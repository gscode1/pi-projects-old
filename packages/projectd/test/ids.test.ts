import { decodeTime } from "ulid";
import { describe, expect, it } from "vitest";
import { createIdGen, threadId, ULID_PATTERN } from "../src/ids.ts";
import { FakeClock } from "../src/testing/clock.ts";

describe("ids (04 §0, R-E2)", () => {
  it("ULIDs carry the injected wall time and stay monotonic when the wall clock steps back", () => {
    const clock = new FakeClock({ wallMs: 1_800_000_000_000 });
    const next = createIdGen(clock);
    const a = next();
    expect(a).toMatch(ULID_PATTERN);
    expect(decodeTime(a)).toBe(1_800_000_000_000);
    clock.advanceWall(-60_000);
    const b = next();
    expect(b > a).toBe(true);
    clock.advanceWall(120_000);
    expect(next() > b).toBe(true);
  });

  it("a seeded prng makes ids reproducible", () => {
    const seq = () => {
      let i = 0;
      const next = createIdGen(new FakeClock({ wallMs: 1_800_000_000_000 }), () => ((i += 7) % 100) / 100);
      return [next(), next()];
    };
    expect(seq()).toEqual(seq());
  });

  it("thread ids are t<seq>", () => {
    expect(threadId(12)).toBe("t12");
    expect(() => threadId(0)).toThrow(RangeError);
  });
});
