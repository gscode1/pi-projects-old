// M4-7 (T2): every T2 scenario in evals/scenarios, one trial each, graded by its `expect` predicates (ExpectJudge).
// A scenario with `skip` is reported as skipped with its reason. Repeated runs of one scenario (pass^k) live in their
// own files, such as delegation-loop.t2.test.ts.

import { expect, inject } from "vitest";
import { describeEval } from "vitest-evals";
import { ExpectJudge, scenarioHarness } from "../src/harness.ts";
import { loadSuite } from "../src/scenario.ts";
import { trialDir } from "./helpers.ts";

for (const scenario of loadSuite().filter((s) => s.tier === "T2")) {
  describeEval(
    scenario.skip === undefined ? scenario.id : `${scenario.id} (skipped: ${scenario.skip})`,
    {
      harness: scenarioHarness(scenario, {
        projectdBin: () => inject("projectdBin"),
        trialDir: (repeat) => trialDir(`pp-${scenario.id}-${repeat}-`),
      }),
      judges: [ExpectJudge],
      judgeThreshold: 1,
      skipIf: () => scenario.skip !== undefined,
    },
    (it) => {
      it("one trial", { timeout: scenario.limits.wall_min * 60_000 + 20_000 }, async ({ run }) => {
        const r = await run({ repeat: 0 });
        expect(r.output.failures, `kept in ${r.output.dir}`).toEqual([]);
      });
    },
  );
}
