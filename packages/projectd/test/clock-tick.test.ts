// 01 §6 gap rule and the PP_CLOCK line format (04 §8.1), driven by the T1 fake clock.

import { describe, expect, it } from "vitest";
import { detectGap, gapWatcher } from "../src/clock/tick.ts";
import { FakeClock } from "../src/testing/clock.ts";
import { ClockFileError, parseClockLine } from "../src/testing/clock-file.ts";
import { readTestHooks, TestHookError } from "../src/testing/hooks.ts";

const o = { tickMs: 30_000, thresholdMs: 30_000 };

describe("gap detection (01 §6)", () => {
  it("classifies skew (suspend, NTP step) and event-loop stalls; a lockstep tick is never a gap", () => {
    const at = (mono: number, wall: number) => ({ mono, wall });
    expect(detectGap(at(0, 0), at(30_000, 30_000), o).gap).toBeNull();
    expect(detectGap(at(0, 0), at(30_000, 60_001), o).gap).toBe("skew");
    expect(detectGap(at(0, 0), at(30_000, -1), o).gap).toBe("skew");
    expect(detectGap(at(0, 0), at(60_001, 60_001), o).gap).toBe("stall");
    expect(detectGap(at(0, 0), at(60_000, 60_000), o).gap).toBeNull();
  });

  it("a 4 h lockstep advance on the fake clock raises no gap; one suspend raises one", () => {
    const clock = new FakeClock();
    const gaps: string[] = [];
    const tick = gapWatcher(clock, o, (g) => gaps.push(g.gap ?? ""));
    for (let i = 0; i < 480; i++) {
      clock.advance(30_000);
      tick();
    }
    expect(gaps).toEqual([]);
    clock.advanceWall(3_600_000);
    tick();
    expect(gaps).toEqual(["skew"]);
  });
});

describe("PP_CLOCK lines (04 §8.1)", () => {
  it("accepts lockstep lines up to clock.tick and unequal lines of any size", () => {
    expect(parseClockLine('{"mono_ms":30000,"wall_ms":30000}', 30_000)).toEqual({ mono_ms: 30_000, wall_ms: 30_000 });
    expect(parseClockLine('{"mono_ms":1000,"wall_ms":86400000}', 30_000).wall_ms).toBe(86_400_000);
    expect(() => parseClockLine('{"mono_ms":30001,"wall_ms":30001}', 30_000)).toThrow(/exceeds clock.tick/);
    expect(() => parseClockLine('{"mono_ms":-1,"wall_ms":0}', 30_000)).toThrow(ClockFileError);
    expect(() => parseClockLine("tick", 30_000)).toThrow(ClockFileError);
    expect(() => parseClockLine('{"mono_ms":1}', 30_000)).toThrow(ClockFileError);
  });

  it("test hooks parse PP_CLOCK, PP_TEST_EXTENSIONS, PP_TEST_FAUX_DIR and PP_TEST_CHAOS_DIR", () => {
    const h = readTestHooks({
      PP_CLOCK: "file:/tmp/c.jsonl",
      PP_TEST_EXTENSIONS: "pp-faux, /abs/ext.ts, pp-chaos",
      PP_TEST_FAUX_DIR: "/tmp/faux",
      PP_TEST_CHAOS_DIR: "/tmp/chaos",
    });
    expect(h.clockFile).toBe("/tmp/c.jsonl");
    expect(h.testExtensions[0]).toMatch(/pp-faux\/src\/index\.ts$/);
    expect(h.testExtensions[1]).toBe("/abs/ext.ts");
    expect(h.testExtensions[2]).toMatch(/pp-chaos\/src\/index\.ts$/);
    expect(h.fauxDir).toBe("/tmp/faux");
    expect(h.chaosDir).toBe("/tmp/chaos");
    expect(readTestHooks({})).toEqual({
      bootId: undefined,
      faultRules: [],
      clockFile: undefined,
      testExtensions: [],
      fauxDir: undefined,
      chaosDir: undefined,
      fetchLoopback: false,
    });
    expect(() => readTestHooks({ PP_CLOCK: "real" })).toThrow(TestHookError);
    expect(() => readTestHooks({ PP_TEST_EXTENSIONS: "pp-nope" })).toThrow(TestHookError);
    expect(() => readTestHooks({ PP_TEST_CHAOS_DIR: "rel/dir" })).toThrow(TestHookError);
    expect(() => readTestHooks({ PP_TEST_FAUX_DIR: "rel/dir" })).toThrow(TestHookError);
  });
});
