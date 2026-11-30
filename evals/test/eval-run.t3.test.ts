// The runner behind `pp eval run` and `pnpm eval:run` (scripts/run-eval.mjs, D174): one test that runs the planned
// trials through `runEval`, writes `report.md` beside `results.json` and fails when a Must metric failed or the run
// stopped early. The wrapper passes the plan as JSON in PP_EVAL_RUN; without it nothing runs, so no model is called
// by accident. The dry run (`--dry-run`) needs no credentials: pp-faux plays every role.

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, inject, it } from "vitest";
import { baselineFrom, readBaseline, smokeReport } from "../src/report.ts";
import { runEval } from "../src/run.ts";
import { loadSuite } from "../src/scenario.ts";

interface Plan {
  scenarios: string[];
  repeats: number;
  parallel: number;
  budgetUsd: number;
  maxMinutes: number;
  out: string;
  dryRun: boolean;
  /** `t4`: the core T4 gate (D234). */
  gate?: "smoke" | "t4";
  baseline?: string;
  writeBaseline?: string;
}

const raw = process.env["PP_EVAL_RUN"];

describe.runIf(raw !== undefined && raw !== "")("pp eval run", () => {
  const plan = JSON.parse(raw ?? "{}") as Plan;
  // A trial may take its scenario's wall_min; the cap stops new trials, so allow one full trial on top of it.
  it("runs the plan and reports", { timeout: (plan.maxMinutes + 20) * 60_000 }, async () => {
    const suite = loadSuite();
    const named = plan.scenarios.map((id) => {
      const s = suite.find((x) => x.id === id);
      if (s === undefined) throw new Error(`unknown scenario ${id}`);
      return s;
    });
    // `--t4 --all` names every T4 scenario; one that is known not to pass yet says why and is left out, loudly. A scenario
    // the caller named itself with `--scenarios` is run or refused as it is.
    const scenarios = plan.gate === "t4" ? named.filter((s) => s.skip === undefined) : named;
    for (const s of named) if (!scenarios.includes(s)) console.log(`skipped ${s.id}: ${s.skip ?? ""}`);
    const authFile = plan.dryRun ? undefined : process.env["PP_EVAL_AUTH"];
    const outcome = await runEval({
      scenarios,
      repeats: plan.repeats,
      parallel: plan.parallel,
      projectdBin: inject("projectdBin"),
      ...(authFile === undefined ? {} : { authFile }),
      env: process.env,
      dryRun: plan.dryRun,
      out: plan.out,
      budgetUsd: plan.budgetUsd,
      maxMinutes: plan.maxMinutes,
    });
    const baseline = plan.baseline === undefined ? undefined : readBaseline(plan.baseline);
    const report = smokeReport(
      outcome,
      baseline,
      { budgetUsd: plan.budgetUsd, maxMinutes: plan.maxMinutes },
      scenarios.length * plan.repeats,
      plan.gate ?? "smoke",
    );
    writeFileSync(join(plan.out, "report.md"), `${report.markdown}\n`);
    if (plan.writeBaseline !== undefined) {
      const fresh = baselineFrom(outcome.summary, {
        placeholder: plan.dryRun,
        note: plan.dryRun ? "Placeholder until the first real run: made from a pp-faux dry run (D175)." : "",
        mode: plan.dryRun ? "dry-run" : "real",
        models: outcome.summary.trials[0]?.models ?? {},
        repeats: plan.repeats,
      });
      mkdirSync(dirname(plan.writeBaseline), { recursive: true });
      writeFileSync(plan.writeBaseline, `${JSON.stringify(fresh, null, 2)}\n`);
    }
    console.log(`\n${report.markdown}\n`);
    expect(report.exitCode, report.mdeLine).toBe(0);
  });
});
