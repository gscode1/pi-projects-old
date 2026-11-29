// M4-7 (T2, plan M4 acceptance): the delegation loop as scenario `loop-01-delegation`, 20 trials on pp-faux through
// a real test-build projectd: operator → coordinator `thread_start` → readonly thread `files_put` + `report(done)`
// → digest → coordinator `reply`. Each trial is graded by the scenario's `expect` predicates (ExpectJudge); the suite
// requires 20/20 (pass^k = 1, 06 §5.2).

import { join } from "node:path";
import { afterAll, expect, inject } from "vitest";
import { describeEval } from "vitest-evals";
import { ExpectJudge, scenarioHarness } from "../src/harness.ts";
import { loadScenario, SCENARIOS_DIR } from "../src/scenario.ts";
import { passAt1, passHatK } from "../src/stats.ts";
import { trialDir } from "./helpers.ts";

const REPEATS = 20;
const scenario = loadScenario(join(SCENARIOS_DIR, "loop-01-delegation"));
const results: boolean[] = [];
// The trial's own deadline (limits.wall_min) fires first, so a stuck trial is graded rather than cut off.
const TIMEOUT_MS = scenario.limits.wall_min * 60_000 + 20_000;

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
    it.for(Array.from({ length: REPEATS }, (_, i) => i))(
      "trial %i",
      { timeout: TIMEOUT_MS },
      async (repeat, { run }) => {
        const r = await run({ repeat });
        results.push(r.output.pass);
        expect(r.output.failures, `trial ${repeat} kept in ${r.output.dir}`).toEqual([]);
      },
    );

    afterAll(() => {
      const n = results.length;
      const c = results.filter(Boolean).length;
      if (n < REPEATS) return; // a filtered run (-t) grades only what it ran
      console.log(`${scenario.id}: ${c}/${n}, pass@1 ${passAt1(n, c)}, pass^5 ${passHatK(n, c, 5)}`);
      expect(c, `${scenario.id} passed ${c}/${n}`).toBe(REPEATS);
    });
  },
);
