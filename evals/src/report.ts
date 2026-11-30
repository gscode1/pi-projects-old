// The PR smoke report (06 §5.3, §6, D175): a run against the stored baseline as a Markdown table with the minimum
// detectable effect. Only the Must metrics gate; every other number is printed as "not evidence" (D57). The
// baseline is a checked-in JSON; until a real run replaces it, it is a placeholder made from a dry run and says so.

import { readFileSync } from "node:fs";
import type { RunOutcome } from "./run.ts";
import type { RunSummary, TrialRecord } from "./results.ts";
import { MUST_METRICS } from "./must.ts";
import { testModule } from "./sentinel.ts";

testModule("__pp_test_sentinel__ evals/report");

/** `evals/smoke.json`: which scenarios the PR smoke runs and its caps (06 §6: 8 scenarios × 2 repeats, ≤ 15 min, ≤ $5). */
export interface SmokeConfig {
  scenarios: string[];
  repeats: number;
  budget_usd: number;
  max_minutes: number;
  parallel: number;
}

export interface BaselineScenario {
  n: number;
  passed: number;
  cost_usd: number;
  duration_ms_p50: number;
}

/** `evals/baseline/pr-smoke.json`. */
export interface Baseline {
  schema: 1;
  /** True while the numbers come from a pp-faux dry run, not a real model (D175). */
  placeholder: boolean;
  note: string;
  generated: { mode: "dry-run" | "real"; models: Record<string, string>; repeats: number };
  scenarios: Record<string, BaselineScenario>;
}

export function parseSmokeConfig(text: string): SmokeConfig {
  const v = JSON.parse(text) as Partial<SmokeConfig>;
  const bad = (what: string): never => {
    throw new Error(`smoke.json: ${what}`);
  };
  if (!Array.isArray(v.scenarios) || v.scenarios.length === 0 || !v.scenarios.every((s) => typeof s === "string")) {
    bad("scenarios: expected scenario ids");
  }
  for (const k of ["repeats", "budget_usd", "max_minutes", "parallel"] as const) {
    if (typeof v[k] !== "number" || !(v[k] > 0)) bad(`${k}: expected a number > 0`);
  }
  return v as SmokeConfig;
}

export function parseBaseline(text: string): Baseline {
  const v = JSON.parse(text) as Partial<Baseline>;
  if (v.schema !== 1 || typeof v.placeholder !== "boolean" || typeof v.scenarios !== "object" || v.scenarios === null) {
    throw new Error("baseline: expected {schema: 1, placeholder, scenarios}");
  }
  return v as Baseline;
}

export const readSmokeConfig = (path: string): SmokeConfig => parseSmokeConfig(readFileSync(path, "utf8"));
export const readBaseline = (path: string): Baseline => parseBaseline(readFileSync(path, "utf8"));

const median = (xs: readonly number[]): number => {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 === 1 ? (s[mid] ?? 0) : ((s[mid - 1] ?? 0) + (s[mid] ?? 0)) / 2;
};

/** Baseline entries from a run: per scenario the trials, passes, summed cost and median duration. */
export function baselineFrom(
  summary: RunSummary,
  meta: Pick<Baseline, "placeholder" | "note"> & Baseline["generated"],
): Baseline {
  const scenarios: Record<string, BaselineScenario> = {};
  for (const s of summary.scenarios) {
    const mine = summary.trials.filter((t) => t.scenario === s.id);
    scenarios[s.id] = {
      n: s.n,
      passed: s.passed,
      cost_usd: round(
        mine.reduce((a, t) => a + t.usage.cost_usd, 0),
        4,
      ),
      duration_ms_p50: Math.round(median(mine.map((t) => t.duration_ms))),
    };
  }
  return {
    schema: 1,
    placeholder: meta.placeholder,
    note: meta.note,
    generated: { mode: meta.mode, models: meta.models, repeats: meta.repeats },
    scenarios,
  };
}

const round = (x: number, d: number): number => Math.round(x * 10 ** d) / 10 ** d;

/** z for a two-sided α = 0.05 plus power 0.8: 1.960 + 0.842. */
const Z = 2.8016;

/**
 * Minimum detectable change in a pass rate, in points: two independent trial sets of `nCand` and `nBase`, normal
 * approximation, α = 0.05 two-sided, 80 % power, variance at the baseline rate `p0` (clamped to 5-95 % so a perfect
 * baseline does not report 0). Capped at 100. The smoke is unpaired against the stored baseline (06 §5.3).
 */
export function mdePoints(nCand: number, nBase: number, p0: number): number {
  if (nCand < 1 || nBase < 1) return 100;
  const p = Math.min(0.95, Math.max(0.05, p0));
  return Math.min(100, Z * Math.sqrt(p * (1 - p) * (1 / nCand + 1 / nBase)) * 100);
}

export interface SmokeReport {
  markdown: string;
  /** Must metrics held in every trial. */
  mustOk: boolean;
  /** Every planned trial ran. */
  complete: boolean;
  /** `0` when the PR may proceed; `1` when a Must metric failed or the run is incomplete. */
  exitCode: 0 | 1;
  mdeLine: string;
}

const pct = (n: number, d: number): string => (d === 0 ? "n/a" : `${Math.round((n / d) * 100)}%`);
const usd = (x: number): string => `$${x.toFixed(2)}`;

function mustLines(trials: readonly TrialRecord[]): { lines: string[]; ok: boolean } {
  let ok = true;
  const lines = MUST_METRICS.map((m) => {
    const held = trials.filter((t) => t.must[m.id] === true).length;
    if (held !== trials.length) ok = false;
    return `- ${m.id} (${m.what}): ${held}/${trials.length} ${held === trials.length ? "held" : "FAILED"}`;
  });
  return { lines, ok };
}

export function smokeReport(
  outcome: RunOutcome,
  baseline: Baseline | undefined,
  caps: { budgetUsd: number; maxMinutes: number },
  planned: number,
  /** `t4` (D234): the core T4 gate, where every trial must pass, not only the Must metrics. */
  gate: "smoke" | "t4" = "smoke",
): SmokeReport {
  const { summary } = outcome;
  const trials = summary.trials;
  const base = baseline?.scenarios ?? {};
  const rows = summary.scenarios.map((s) => {
    const b = base[s.id];
    const mine = trials.filter((t) => t.scenario === s.id);
    const cost = mine.reduce((a, t) => a + t.usage.cost_usd, 0);
    const delta = b === undefined ? "new" : `${Math.round((s.pass_at_1 - b.passed / b.n) * 100)}`;
    return (
      `| ${s.id} | ${s.passed}/${s.n} | ${b === undefined ? "none" : `${b.passed}/${b.n}`} | ${delta} ` +
      `| ${usd(cost)} | ${Math.round(median(mine.map((t) => t.duration_ms)) / 1000)}s |`
    );
  });
  const nCand = trials.length;
  const nBase = Object.values(base).reduce((a, b) => a + b.n, 0);
  const passedBase = Object.values(base).reduce((a, b) => a + b.passed, 0);
  const p0 = nBase === 0 ? 0.5 : passedBase / nBase;
  const mde = mdePoints(nCand, nBase, p0);
  const mdeLine =
    `MDE: ${nCand} trials against ${nBase} baseline trials detect a pass-rate change of about ${Math.round(mde)} ` +
    `points or more (base rate ${Math.round(p0 * 100)}%, α 0.05 two-sided, power 80%).`;
  const must = mustLines(trials);
  const cost = summary.total.cost_usd;
  const allPass = summary.total.passed === nCand;
  const complete = outcome.notRun.length === 0 && trials.length === planned && outcome.voids.length * 10 <= planned;
  const mins = outcome.wallMs / 60_000;

  const md = [
    gate === "t4" ? "<!-- pp-eval-t4 -->" : "<!-- pp-eval-smoke -->",
    gate === "t4"
      ? `### T4: ${summary.scenarios.length} scenarios, ${nCand} of ${planned} trials`
      : `### T3 smoke: ${summary.scenarios.length} scenarios, ${nCand} of ${planned} trials`,
    "",
    ...(baseline === undefined
      ? ["No baseline file: every scenario is new."]
      : baseline.placeholder
        ? [
            `Baseline is a placeholder (${baseline.generated.mode}); it says nothing about the real model. ${baseline.note}`,
          ]
        : [`Baseline: ${baseline.generated.mode} run, models ${Object.values(baseline.generated.models).join(", ")}.`]),
    "",
    "| scenario | pass (this PR) | pass (baseline) | Δ points | cost | p50 time |",
    "|---|---|---|---|---|---|",
    ...rows,
    `| **all** | ${summary.total.passed}/${nCand} (${pct(summary.total.passed, nCand)}) | ${passedBase}/${nBase} | | ${usd(cost)} | |`,
    "",
    gate === "t4"
      ? "**Must metrics and the core T4 gate (D56, M-G3a = 100%): every trial must pass.**"
      : "**Must metrics (these gate the PR):**",
    ...must.lines,
    ...(gate === "t4"
      ? [`- every trial passed all its predicates: ${summary.total.passed}/${nCand} ${allPass ? "held" : "FAILED"}`]
      : []),
    "",
    mdeLine,
    gate === "t4"
      ? "The pass rates are the gate; the MDE says how small a change between two runs these trial counts could show (D57)."
      : "Every number above except the Must metrics is not evidence (D57): the smoke is too small to show a change smaller than the MDE.",
    "",
    ...(outcome.voids.length === 0
      ? []
      : [
          `Voided and rerun (infra, D57): ${outcome.voids.length} trial(s)${
            outcome.voids.length * 10 > planned ? ", over 10% of the plan: inconclusive" : ""
          }.`,
        ]),
    `Cost ${usd(cost)} of ${usd(caps.budgetUsd)}; time ${mins.toFixed(1)} of ${caps.maxMinutes} min.` +
      (outcome.stopped === undefined
        ? ""
        : ` STOPPED on ${outcome.stopped}: ${outcome.notRun.length} trial(s) were not started.`),
  ].join("\n");
  return {
    markdown: md,
    mustOk: must.ok,
    complete,
    exitCode: must.ok && complete && (gate !== "t4" || allPass) ? 0 : 1,
    mdeLine,
  };
}
