// M4-7 (T2): the trial runner fails loudly. A pp-faux `expect(...)` step that does not hold, and a predicate that does
// not hold, each fail the trial and name themselves; the trial's store and trace are still graded.

import { cpSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, inject, it } from "vitest";
import { loadScenario, SCENARIOS_DIR } from "../src/scenario.ts";
import { failureLines, runTrial } from "../src/trial.ts";
import { tempDir } from "./helpers.ts";

describe("runTrial", () => {
  it("reports a failed pp-faux expect step and failed predicates", { timeout: 60_000 }, async () => {
    const dir = join(tempDir(), "loop-00-direct-reply");
    cpSync(join(SCENARIOS_DIR, "loop-00-direct-reply"), dir, { recursive: true });
    const script = join(dir, "faux", "coordinator.json");
    writeFileSync(script, readFileSync(script, "utf8").replace("what is in the README?", "a prompt never sent"));
    const s = loadScenario(dir);
    const r = await runTrial(s, { projectdBin: inject("projectdBin"), dir: tempDir() });
    expect(r.pass).toBe(false);
    expect(r.error).toBeUndefined();
    expect(r.fauxExpectFailures).toHaveLength(1);
    expect(r.fauxExpectFailures[0]).toContain('step 0: prompt_contains "a prompt never sent"');
    // The coordinator's run ended on the expect error, so nothing replied and the operator message was not acked.
    expect(r.replies).toEqual([]);
    const failed = r.grades.filter((g) => !g.pass).map((g) => g.predicate);
    expect(failed).toEqual(["reply_contains_any", "sql", "sql"]);
    expect(failureLines(r)[0]).toMatch(/^pp-faux expect: /);
    expect(r.trace.length).toBeGreaterThan(0);
    expect(r.trace.every((t) => t.schema_version === 1)).toBe(true);
  });
});
