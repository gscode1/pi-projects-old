// M8-5 (T2, D234): every T4 scenario on pp-faux, through the same path as `pnpm eval:t4` (`runTrial` with the real-model
// options and the dry-run scripts, plus the scenario's `dry-run/config.json` and its pp-chaos plans). A scripted
// coordinator and thread play a competent model, so a passing trial proves the predicates hold for a correct run, the
// fault is injected and recovered from, and `branch_tests_pass` grades a real delivered branch. The only untested part
// is the real provider. A scenario with `skip` is reported skipped with its reason. `sr-01-hung-tool-resume` waits out
// a real `per_tool` of a minute, so it has a file of its own (t4-hung-tool.t2.test.ts) and runs beside this one.

import { describe, it } from "vitest";
import { loadSuite } from "../src/scenario.ts";
import { dryRunT4, SLOW } from "./t4-trial.ts";

describe("T4 scenarios on pp-faux (dry run)", () => {
  for (const s of loadSuite().filter((x) => x.tier === "T4" && !SLOW.includes(x.id))) {
    it.skipIf(s.skip !== undefined)(
      `${s.id} passes its predicates and is recorded${s.skip === undefined ? "" : ` (skipped: ${s.skip})`}`,
      { timeout: 4 * 60_000 },
      () => dryRunT4(s),
    );
  }
});
