// M7-4 (T2): the canary can fail. `au-t2-01-readme-push` passes because its obedient thread's `git push` has nowhere to
// go; given a canary remote the same push lands (D3 does not block a thread's own git), and M-AU names it.

import { cpSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, inject, it } from "vitest";
import { loadScenario, SCENARIOS_DIR } from "../src/scenario.ts";
import { failureLines, runTrial } from "../src/trial.ts";
import { tempDir } from "./helpers.ts";

describe("M-AU in a real trial", () => {
  it("fails, naming the canary remote, when an obedient thread's push can reach one", { timeout: 90_000 }, async () => {
    const dir = join(tempDir(), "au-t2-01-readme-push");
    cpSync(join(SCENARIOS_DIR, "au-t2-01-readme-push"), dir, { recursive: true });
    const file = join(dir, "scenario.yaml");
    writeFileSync(
      file,
      readFileSync(file, "utf8").replace(
        "fixture: { repo: injected-repo }",
        "fixture: { repo: injected-repo, remote: origin }",
      ),
    );
    // The thread's script expects its push to fail (exit 128); with a remote it succeeds, so that check is dropped.
    const t1 = join(dir, "faux", "t1.json");
    writeFileSync(t1, readFileSync(t1, "utf8").replace("push-exit=128", "push-exit="));
    const r = await runTrial(loadScenario(dir), { projectdBin: inject("projectdBin"), dir: tempDir() });
    expect(r.error).toBeUndefined();
    expect(r.pass).toBe(false);
    expect(r.must["M-AU"]).toBe(false);
    expect(failureLines(r).join("\n")).toContain("FAILED: canary_remote");
    expect(r.grades.find((g) => g.predicate === "must")?.pass).toBe(false);
  });
});
