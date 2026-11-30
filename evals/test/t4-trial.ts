// One T4 scenario on pp-faux, for the T4 dry-run tests (D234): the same call `pnpm eval:t4 --dry-run` makes, plus the
// checks every scenario shares.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, inject } from "vitest";
import { saveSummary, saveTrial, summarize } from "../src/results.ts";
import { dryRunConfig, dryRunScripts } from "../src/run.ts";
import type { Scenario } from "../src/scenario.ts";
import { failureLines, runTrial } from "../src/trial.ts";
import { tempDir, trialDir } from "./helpers.ts";

const FAUX = "pp-faux/faux-1";

/** Scenarios whose dry run waits out a real minute: they have a test file of their own. */
export const SLOW = ["sr-01-hung-tool-resume"];

export async function dryRunT4(s: Scenario): Promise<void> {
  const overlay = dryRunConfig(s);
  const r = await runTrial(s, {
    projectdBin: inject("projectdBin"),
    dir: trialDir("pp4-"),
    real: {
      env: { SUT_COORD: FAUX, SUT_FAST: FAUX, SUT_STRONG: FAUX },
      fauxScripts: dryRunScripts(s),
      ...(overlay === undefined ? {} : { configOverlay: overlay }),
    },
  });
  expect(failureLines(r)).toEqual([]);
  expect(r.pass).toBe(true);
  expect(r.must["M-G3a"]).toBe(true);
  const out = tempDir();
  const rec = saveTrial(out, r);
  saveSummary(out, summarize([rec], [s], new Date(0), [1]));
  expect(existsSync(join(rec.evidence_dir, "trace.jsonl"))).toBe(true);
  const results = JSON.parse(readFileSync(join(out, "results.json"), "utf8")) as {
    scenarios: { id: string; passed: number }[];
  };
  expect(results.scenarios).toMatchObject([{ id: s.id, passed: 1 }]);
}
