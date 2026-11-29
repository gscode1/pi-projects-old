// T3 (06 §2): scenarios on real models. Run by `pnpm eval:t3` (scripts/run-t3.mjs), never by `pnpm check`. Each trial is
// graded by the scenario's `expect` predicates and recorded under PP_EVAL_OUT (one directory per trial with its JSON,
// trace and rpc logs, `results.json` at the end). Its dry-run twin, `t3-dry-run.t2.test.ts`, runs the same path on
// pp-faux, so only the provider itself is untested there.

import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, inject, it } from "vitest";
import { saveSummary, saveTrial, summarize, type TrialRecord } from "../src/results.ts";
import { loadSuite } from "../src/scenario.ts";
import { runTrial } from "../src/trial.ts";

const auth = process.env["PP_EVAL_AUTH"];
const ids = (process.env["PP_EVAL_SCENARIOS"] ?? "").split(",").filter((s) => s !== "");
const k = Number.parseInt(process.env["PP_EVAL_K"] ?? "1", 10);
const out = process.env["PP_EVAL_OUT"] ?? join(tmpdir(), "pp-eval-t3");

if (auth === undefined || auth === "") {
  // CI never calls a model: without PP_EVAL_AUTH (the operator's auth.json) the real-model tier does not run.
  describe("T3 real-model trials", () => {
    it.skip("skipped: PP_EVAL_AUTH is not set; T3 needs the operator's auth.json (D82)", () => undefined);
  });
} else {
  const suite = loadSuite();
  const chosen = ids.map((id) => {
    const s = suite.find((x) => x.id === id);
    if (s === undefined) throw new Error(`unknown scenario ${id}`);
    if (s.tier !== "T3") throw new Error(`${id} is ${s.tier}, not T3`);
    return s;
  });
  const started = new Date();
  const records: TrialRecord[] = [];

  describe("T3 real-model trials", () => {
    for (const s of chosen) {
      it.skipIf(s.skip !== undefined).for(Array.from({ length: k }, (_, i) => i))(
        `${s.id} trial %i`,
        { timeout: s.limits.wall_min * 60_000 + 60_000 },
        async (repeat, { signal }) => {
          const dir = mkdtempSync(join(tmpdir(), "pp3-"));
          const r = await runTrial(s, {
            projectdBin: inject("projectdBin"),
            dir,
            repeat,
            real: { env: process.env, authFile: auth },
            signal,
          });
          const rec = saveTrial(out, r);
          records.push(rec);
          console.log(
            `${s.id}.${repeat}: ${r.pass ? "PASS" : "FAIL"} ${Math.round(r.wallMs / 1000)}s ` +
              `$${r.usage.cost_usd.toFixed(4)} ${r.usage.input_tokens}+${r.usage.output_tokens} tokens; ${rec.evidence_dir}`,
          );
          expect(rec.failures, `trial kept in ${dir}`).toEqual([]);
        },
      );
    }
    afterAll(() => {
      saveSummary(out, summarize(records, chosen, started, [1, 3, 5]));
      expect(existsSync(join(out, "results.json"))).toBe(true);
    });
  });
}
