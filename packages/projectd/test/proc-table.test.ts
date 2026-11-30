// The local process table (os/proc.ts) must enumerate the real system: D70's leaderless-group proofs read it, and on
// macOS a single unparsable `ps -A` row (`nobody` has uid -2) made `list()` fail as a whole.

import { describe, expect, it } from "vitest";
import { parsePsTime, sampleProcessGroups, systemProcessTable } from "../src/os/proc.ts";

describe("systemProcessTable", () => {
  it("lists every process of this machine, including this one with its start time", () => {
    const table = systemProcessTable.list();
    expect(table).toBeDefined();
    const self = table?.find((p) => p.pid === process.pid);
    expect(self).toBeDefined();
    expect(self?.startMs).toBe(systemProcessTable.get(process.pid)?.startMs);
  });
});

describe("parsePsTime (D278)", () => {
  it("reads the macOS and procps forms of `ps -o time`", () => {
    expect(parsePsTime("0:00.05")).toBe(50);
    expect(parsePsTime("1:02.50")).toBe(62_500);
    expect(parsePsTime("00:00:07")).toBe(7000);
    expect(parsePsTime("1:02:03")).toBe(3_723_000);
    expect(parsePsTime("2-03:00:00")).toBe(2 * 86_400_000 + 3 * 3_600_000);
    expect(parsePsTime("  0:10.00 ")).toBe(10_000);
  });

  it("refuses anything else, so a wrong figure never reads as quiet", () => {
    for (const bad of ["", "-", "abc", "1:2:3:4", "12"]) expect(parsePsTime(bad)).toBeUndefined();
  });
});

describe("sampleProcessGroups (D278)", () => {
  it("sees this process in its own group with a non-negative CPU time", () => {
    const pgid = systemProcessTable.get(process.pid)?.pgid;
    expect(pgid).toBeDefined();
    if (pgid === undefined) return;
    const got = sampleProcessGroups([pgid, 2_000_000_000]);
    expect(got.get(pgid)?.pids).toContain(process.pid);
    expect(got.get(pgid)?.cpuMs).toBeGreaterThanOrEqual(0);
    expect(got.has(2_000_000_000)).toBe(false);
  });
});
