// M8-5 (T2, D234): `sr-01-hung-tool-resume` on pp-faux. The hung call is pp-chaos's (the real run's plan, unchanged); the
// watchdog's per-tool rung (R2) fires after `limits.code.per_tool` (20 s in the dry run: the hang is before the shell
// gate, so no shell is registered and R2 keeps the wall-clock limit, D278), so this trial takes about 30 s. Its own file lets
// the T2 runner overlap it with the other scenarios.

import { describe, expect, it } from "vitest";
import { loadSuite } from "../src/scenario.ts";
import { dryRunT4 } from "./t4-trial.ts";

describe("T4 hung tool on pp-faux (dry run)", () => {
  it("sr-01-hung-tool-resume passes its predicates and is recorded", { timeout: 4 * 60_000 }, async () => {
    const s = loadSuite().find((x) => x.id === "sr-01-hung-tool-resume");
    expect(s, "scenario").toBeDefined();
    if (s !== undefined) await dryRunT4(s);
  });
});
