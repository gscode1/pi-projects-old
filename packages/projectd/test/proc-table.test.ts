// The local process table (os/proc.ts) must enumerate the real system: D70's leaderless-group proofs read it, and on
// macOS a single unparsable `ps -A` row (`nobody` has uid -2) made `list()` fail as a whole.

import { describe, expect, it } from "vitest";
import { systemProcessTable } from "../src/os/proc.ts";

describe("systemProcessTable", () => {
  it("lists every process of this machine, including this one with its start time", () => {
    const table = systemProcessTable.list();
    expect(table).toBeDefined();
    const self = table?.find((p) => p.pid === process.pid);
    expect(self).toBeDefined();
    expect(self?.startMs).toBe(systemProcessTable.get(process.pid)?.startMs);
  });
});
