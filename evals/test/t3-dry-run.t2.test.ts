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
  it("the gate set is e2e-01 plus three T3 scenarios from three categories", () => {
    expect(scenarios.map((s) => s.id)).toEqual([
      "dd-01-status-question",
      "e2e-01",
      "g4-01-thanks-gets-reply",
      "tr-01-readonly-research-done",
    ]);
    expect(new Set(scenarios.filter((s) => s.id !== "e2e-01").map((s) => s.category)).size).toBe(3);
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
