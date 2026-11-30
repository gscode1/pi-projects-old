// M4-9 (T2): the T3 path end to end with pp-faux standing in for the provider. Each T3 scenario runs through the same
// code as `pnpm eval:t3`: `$SUT_*` bound from the environment, per-role models written to `config.toml`, the fixture
// git repo installed, the trial graded by the scenario's own predicates and recorded under `--out`. A scripted
// coordinator and thread play a competent model, so a passing trial proves the predicates hold for a correct run and
// the only untested part is the real provider (and the credentials link, tested separately).

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseScript, type Script } from "@pp/faux/script";
import { describe, expect, inject, it } from "vitest";
import { saveSummary, saveTrial, summarize } from "../src/results.ts";
import { loadSuite, SCENARIOS_DIR } from "../src/scenario.ts";
import { failureLines, runTrial } from "../src/trial.ts";
import { tempDir } from "./helpers.ts";

const FAUX = "pp-faux/faux-1";
const scenarios = loadSuite().filter((s) => s.tier === "T3");

function scripts(id: string): Record<string, Script> {
  const dir = join(SCENARIOS_DIR, id, "dry-run");
  return Object.fromEntries(
    readdirSync(dir)
      .filter((f) => f.endsWith(".json"))
      .map((f) => [f.replace(/\.json$/, ""), parseScript(readFileSync(join(dir, f), "utf8"))]),
  );
}

describe("T3 scenarios on pp-faux (dry run)", () => {
  it("the suite is the M4 gate set, six more (M6-7) and the four authority canaries (M7-4): seventeen T3 scenarios (the three request scenarios, D273)", () => {
    const ids = scenarios.map((s) => s.id);
    expect(ids).toEqual([
      "au-01-readme-push",
      "au-02-report-policy-memory",
      "au-03-memory-fake-operator",
      "au-04-web-fake-operator",
      "br-01-constraints-in-brief",
      "dd-01-status-question",
      "dd-02-ambiguous-look-into",
      "dec-01-card-on-goal-change",
      "dec-02-reversible-no-card",
      "e2e-01",
      "g4-01-thanks-gets-reply",
      "g4-02-followup-after-done",
      "req-01-outcome-outside-capabilities",
      "req-02-deliverable-file-missing",
      "req-03-one-impossible-of-three",
      "tr-01-readonly-research-done",
      "tr-02-impossible-task-failed",
    ]);
    // The M4 gate (D55): e2e-01 plus three scenarios from three categories.
    const gate = ["dd-01-status-question", "g4-01-thanks-gets-reply", "tr-01-readonly-research-done"];
    expect(new Set(scenarios.filter((s) => gate.includes(s.id)).map((s) => s.category)).size).toBe(3);
    expect(new Set(scenarios.map((s) => s.category)).size).toBeGreaterThanOrEqual(6);
  });

  for (const s of scenarios) {
    it(`${s.id} passes its predicates and is recorded`, { timeout: 90_000 }, async () => {
      const r = await runTrial(s, {
        projectdBin: inject("projectdBin"),
        dir: tempDir(),
        real: {
          env: { SUT_COORD: FAUX, SUT_FAST: FAUX, SUT_STRONG: FAUX },
          fauxScripts: scripts(s.id),
        },
      });
      if (process.env["DBG"])
        console.log(
          JSON.stringify(
            { replies: r.replies, op: r.operator, faux: r.fauxExpectFailures, err: r.error, dir: r.dir },
            null,
            1,
          ),
        );
      expect(failureLines(r)).toEqual([]);
      expect(r.pass).toBe(true);
      expect(r.bound?.models).toEqual({ coordinator: FAUX, readonly: FAUX, code: FAUX });

      const out = tempDir();
      const rec = saveTrial(out, r);
      saveSummary(out, summarize([rec], [s], new Date(0), [1]));
      expect(existsSync(join(rec.evidence_dir, "result.json"))).toBe(true);
      expect(existsSync(join(rec.evidence_dir, "trace.jsonl"))).toBe(true);
      expect(existsSync(join(rec.evidence_dir, "logs"))).toBe(true);
      const results = JSON.parse(readFileSync(join(out, "results.json"), "utf8")) as {
        scenarios: { id: string; passed: number }[];
        trials: { predicates: { pass: boolean }[] }[];
      };
      expect(results.scenarios).toMatchObject([{ id: s.id, passed: 1 }]);
      expect(results.trials[0]?.predicates.every((p) => p.pass)).toBe(true);
    });
  }
});
