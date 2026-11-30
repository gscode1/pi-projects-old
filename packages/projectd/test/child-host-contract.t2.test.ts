// M2-2: the ChildHost contract (child-host-contract.ts) run against LocalChildHost, real processes. T2 since #164; the
// fake runs the same suite in child-host-contract.test.ts (T1).

import { describe, expect, it } from "vitest";
import type { LocalChildHost } from "../src/host/local.ts";
import { childHostContract } from "./child-host-contract.ts";
import { localHarness } from "./host-harness.ts";

const GRACE = 300;

childHostContract([localHarness]);

describe("LocalChildHost bookkeeping", () => {
  it("drops a child's record once its reap is confirmed, so a long-lived daemon does not grow per spawn (#80)", async () => {
    const h = localHarness();
    const host = h.host as LocalChildHost;
    for (let i = 0; i < 5; i++) {
      const { res } = await h.spawn({ shells: 1 });
      expect(host.ownedCount).toBe(1);
      await host.killTree(res.identity, [], { graceMs: GRACE });
      expect(await host.reap(res.identity, [], { timeoutMs: 2000 })).toMatchObject({ confirmed: true });
      expect(host.ownedCount).toBe(0);
      // Without the record the leader check falls back to the process table: still gone, still not signalled.
      expect(await host.isAlive(res.identity)).toBe(false);
      expect(await host.signal(res.identity, "SIGTERM", { kind: "leader" })).toBe("gone");
    }
  });
});
