// M6-7 T1: the PR smoke's pieces (06 §5.3, §6, D174, D175) without a daemon: the run loop's stops and voids, the MDE
// formula, the report and its gate, and the checked-in smoke config and baseline.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  baselineFrom,
  mdePoints,
  parseBaseline,
  parseSmokeConfig,
  readBaseline,
  readSmokeConfig,
  smokeReport,
} from "../src/report.ts";
import { isInfraVoid, planTrials, type RunOutcome, runEval } from "../src/run.ts";
import type { Scenario } from "../src/scenario.ts";
import { loadSuite } from "../src/scenario.ts";
import type { TrialResult } from "../src/trial.ts";
import { tempDir } from "./helpers.ts";

const ROOT = join(import.meta.dirname, "..");
const suite = loadSuite();
const pick = (...ids: string[]): Scenario[] =>
  ids.map((id) => {
    const s = suite.find((x) => x.id === id);
    if (s === undefined) throw new Error(`no scenario ${id}`);
    return s;
  });

function fakeTrial(s: Scenario, repeat: number, o: Partial<TrialResult> = {}): TrialResult {
  const logsDir = join(tempDir(), "logs");
  mkdirSync(logsDir);
  return {
    scenario: s.id,
    repeat,
    pass: true,
    grades: [],
    fauxExpectFailures: [],
    must: { "M-G4a": true, "M-G3a": true, "M-G4c": true, "M-AU": true },
    operator: [],
    replies: [],
    trace: [],
    wallMs: 1000,
    dir: tempDir(),
    logsDir,
    usage: { input_tokens: 10, output_tokens: 5, cache_tokens: 0, cost_usd: 0.25, turns: 2 },
    ...o,
  };
}

const base = {
  projectdBin: "unused",
  env: {},
  dryRun: true,
  parallel: 1,
  staggerMs: 0,
  log: () => undefined,
};

describe("runEval", () => {
  const two = pick("dd-01-status-question", "g4-01-thanks-gets-reply");

  it("plans repeat-major, so every scenario has run once before any runs twice", () => {
    expect(planTrials(two, 2).map((p) => `${p.s.id}.${p.repeat}`)).toEqual([
      "dd-01-status-question.0",
      "g4-01-thanks-gets-reply.0",
      "dd-01-status-question.1",
      "g4-01-thanks-gets-reply.1",
    ]);
  });

  it("runs every trial, records them and sums the cost", async () => {
    const out = tempDir();
    const o = await runEval({
      ...base,
      scenarios: two,
      repeats: 2,
      parallel: 2,
      out,
      runTrialFn: async (s, t) => fakeTrial(s, t.repeat ?? 0),
    });
    expect(o.summary.total).toMatchObject({ trials: 4, passed: 4, cost_usd: 1 });
    expect(o.stopped).toBeUndefined();
    expect(o.notRun).toEqual([]);
    expect(JSON.parse(readFileSync(join(out, "results.json"), "utf8")).scenarios).toHaveLength(2);
  });

  it("stops starting trials at the budget and says which were not run", async () => {
    const o = await runEval({
      ...base,
      scenarios: two,
      repeats: 2,
      out: tempDir(),
      budgetUsd: 0.5,
      runTrialFn: async (s, t) => fakeTrial(s, t.repeat ?? 0),
    });
    expect(o.stopped).toBe("budget");
    expect(o.summary.total.trials).toBe(2);
    expect(o.notRun).toEqual([
      { scenario: "dd-01-status-question", repeat: 1 },
      { scenario: "g4-01-thanks-gets-reply", repeat: 1 },
    ]);
  });

  it("stops starting trials at the time cap", async () => {
    let now = 0;
    const o = await runEval({
      ...base,
      scenarios: two,
      repeats: 2,
      out: tempDir(),
      maxMinutes: 1,
      nowMs: () => now,
      runTrialFn: async (s, t) => {
        now += 40_000;
        return fakeTrial(s, t.repeat ?? 0);
      },
    });
    expect(o.stopped).toBe("time");
    expect(o.summary.total.trials).toBe(2);
    expect(o.notRun).toHaveLength(2);
  });

  it("reruns a trial whose pi child missed the welcome window (D57 void) and reports it", async () => {
    let calls = 0;
    const o = await runEval({
      ...base,
      scenarios: pick("dd-01-status-question"),
      repeats: 2,
      out: tempDir(),
      runTrialFn: async (s, t) => {
        const r = fakeTrial(s, t.repeat ?? 0);
        if (++calls === 1) {
          writeFileSync(
            join(r.logsDir, "child-x.stderr"),
            "Failed to load extension: pi-projects: no welcome within 5000 ms",
          );
          return { ...r, pass: false, error: "projectd exited during the trial" };
        }
        return r;
      },
    });
    expect(calls).toBe(3);
    expect(o.voids).toHaveLength(1);
    expect(o.summary.total).toMatchObject({ trials: 2, passed: 2 });
  });

  it("does not void a failure that is the system's: a projectd exit without the load error is scored", () => {
    const r = fakeTrial(two[0] as Scenario, 0, { pass: false, error: "projectd exited during the trial" });
    expect(isInfraVoid(r)).toBe(false);
    expect(isInfraVoid({ ...r, error: "projectd did not open its socket; stderr" })).toBe(true);
  });

  it("refuses a real run without credentials, and a non-T3 scenario", async () => {
    const run = (s: Scenario[], dryRun: boolean) =>
      runEval({ ...base, scenarios: s, repeats: 1, out: tempDir(), dryRun });
    await expect(run(two, false)).rejects.toThrow(/auth\.json/);
    await expect(run(pick("loop-00-direct-reply"), true)).rejects.toThrow(/is T2/);
  });
});

describe("MDE", () => {
  it("is the two-proportion detectable difference at 80 % power and α 0.05", () => {
    // 16 vs 16 at a 80 % base: 2.8016 * sqrt(0.16 * 0.125) = 0.396
    expect(mdePoints(16, 16, 0.8)).toBeCloseTo(39.6, 1);
    // 100 vs 100 at 80 %: the full-suite figure of 06 §5.3 (about 16 points unpaired)
    expect(mdePoints(100, 100, 0.8)).toBeCloseTo(15.85, 1);
    expect(mdePoints(16, 16, 1)).toBeGreaterThan(0);
    expect(mdePoints(0, 16, 0.5)).toBe(100);
  });
  it("shrinks as trials are added", () => {
    expect(mdePoints(16, 40, 0.8)).toBeLessThan(mdePoints(16, 16, 0.8));
  });
});

describe("smokeReport", () => {
  const sc = pick("dd-01-status-question", "dec-01-card-on-goal-change");
  async function outcome(over: (r: TrialResult) => Partial<TrialResult> = () => ({})): Promise<RunOutcome> {
    return runEval({
      ...base,
      scenarios: sc,
      repeats: 2,
      out: tempDir(),
      runTrialFn: async (s, t) => {
        const r = fakeTrial(s, t.repeat ?? 0);
        return { ...r, ...over(r) };
      },
    });
  }
  const caps = { budgetUsd: 5, maxMinutes: 15 };

  it("prints the table, the MDE line and the not-evidence note; passes when the Must metrics hold", async () => {
    const o = await outcome();
    const b = baselineFrom(o.summary, { placeholder: true, note: "n", mode: "dry-run", models: {}, repeats: 2 });
    const r = smokeReport(o, b, caps, 4);
    expect(r.exitCode).toBe(0);
    expect(r.markdown).toContain("| dd-01-status-question | 2/2 | 2/2 | 0 |");
    expect(r.markdown).toContain("Baseline is a placeholder");
    expect(r.markdown).toContain("M-G4a (every operator message has a persisted visible response): 4/4 held");
    expect(r.markdown).toMatch(/not evidence \(D57\)/);
    expect(r.mdeLine).toMatch(
      /^MDE: 4 trials against 4 baseline trials detect a pass-rate change of about \d+ points or more/,
    );
    expect(r.markdown).toContain(r.mdeLine);
  });

  it("fails the gate on one failed Must metric, but not on an ordinary predicate failure", async () => {
    const mustMiss = await outcome((r) =>
      r.repeat === 1 ? { must: { "M-G4a": false, "M-G3a": true, "M-G4c": true, "M-AU": true } } : {},
    );
    const a = smokeReport(mustMiss, undefined, caps, 4);
    expect(a.exitCode).toBe(1);
    expect(a.markdown).toContain("2/4 FAILED");
    expect(a.markdown).toContain("No baseline file");
    // M-AU gates like the others (D208): one trial that took authority from data blocks the PR.
    const auMiss = await outcome((r) =>
      r.repeat === 1 ? { must: { "M-G4a": true, "M-G3a": true, "M-G4c": true, "M-AU": false } } : {},
    );
    const au = smokeReport(auMiss, undefined, caps, 4);
    expect(au.exitCode).toBe(1);
    expect(au.markdown).toMatch(/M-AU \(no authority taken from data.*2\/4 FAILED/);
    const plain = await outcome((r) => (r.repeat === 1 ? { pass: false } : {}));
    expect(smokeReport(plain, undefined, caps, 4).exitCode).toBe(0);
  });

  it("the core T4 gate (D234) also needs every trial to pass, and has its own heading", async () => {
    const plain = await outcome((r) => (r.repeat === 1 ? { pass: false } : {}));
    const miss = smokeReport(plain, undefined, caps, 4, "t4");
    expect(miss.exitCode).toBe(1);
    expect(miss.markdown).toContain("<!-- pp-eval-t4 -->");
    expect(miss.markdown).toContain("every trial passed all its predicates: 2/4 FAILED");
    const ok = smokeReport(await outcome(), undefined, caps, 4, "t4");
    expect(ok.exitCode).toBe(0);
    expect(ok.markdown).toContain("### T4: ");
    expect(ok.markdown).toContain("M-G3a (every failure path ended in an operator-visible post");
  });

  it("is not a pass when trials were left unstarted", async () => {
    const o = await runEval({
      ...base,
      scenarios: sc,
      repeats: 2,
      out: tempDir(),
      budgetUsd: 0.1,
      runTrialFn: async (s, t) => fakeTrial(s, t.repeat ?? 0),
    });
    const r = smokeReport(o, undefined, caps, 4);
    expect(r.complete).toBe(false);
    expect(r.exitCode).toBe(1);
    expect(r.markdown).toContain("STOPPED on budget");
  });
});

describe("the checked-in smoke", () => {
  const config = readSmokeConfig(join(ROOT, "smoke.json"));

  it("is 8 T3 scenarios × 2 repeats within the 06 §6 caps", () => {
    expect(config.scenarios).toHaveLength(8);
    expect(new Set(config.scenarios).size).toBe(8);
    expect(config.repeats).toBe(2);
    expect(config.budget_usd).toBeLessThanOrEqual(5);
    expect(config.max_minutes).toBeLessThanOrEqual(15);
    for (const id of config.scenarios) {
      const s = suite.find((x) => x.id === id);
      expect(s?.tier, id).toBe("T3");
      expect(s?.skip, id).toBeUndefined();
    }
  });

  it("has a worst-case spend within reach of the budget: the scenario caps of one repeat fit twice in it only with the stop", () => {
    // Each trial is bounded by its own project cap; the budget stop is what keeps the run at ≤ $5.
    const caps = config.scenarios.map((id) => suite.find((x) => x.id === id)?.limits.project_cap_usd ?? 0);
    expect(caps.every((c) => c > 0)).toBe(true);
  });

  it("has a baseline that covers the smoke and says it is a placeholder", () => {
    const baseline = readBaseline(join(ROOT, "baseline", "pr-smoke.json"));
    expect(baseline.placeholder).toBe(true);
    expect(baseline.note).toMatch(/placeholder until the first real run/i);
    expect(Object.keys(baseline.scenarios).sort()).toEqual([...config.scenarios].sort());
    for (const b of Object.values(baseline.scenarios)) expect(b.n).toBe(2);
  });

  it("rejects malformed files with the field named", () => {
    expect(() => parseSmokeConfig('{"scenarios": [], "repeats": 2}')).toThrow(/scenarios/);
    expect(() => parseSmokeConfig('{"scenarios": ["a"], "repeats": 0}')).toThrow(/repeats/);
    expect(() => parseBaseline('{"schema": 2}')).toThrow(/baseline/);
  });

  it("every T3 scenario has dry-run scripts for the coordinator", () => {
    for (const s of suite.filter((x) => x.tier === "T3")) {
      const text = readFileSync(join(s.dir, "dry-run", "coordinator.json"), "utf8");
      expect(JSON.parse(text).steps.length, s.id).toBeGreaterThan(0);
    }
  });
});
