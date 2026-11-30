// The record of a T3/T4 run (06 §5): one JSON file per trial and a `results.json` with the per-scenario reliability,
// written under `--out`, so a run can be pasted into the milestone issue. Predicates, spend and duration are enough
// to compare runs; the trace and rpc logs of each trial are kept beside it for the incident reading.

import { cpSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Scenario } from "./scenario.ts";
import { testModule } from "./sentinel.ts";
import { passAt1, passHatK } from "./stats.ts";
import { failureLines, type TrialResult } from "./trial.ts";

testModule("__pp_test_sentinel__ evals/results");

export interface TrialRecord {
  scenario: string;
  repeat: number;
  pass: boolean;
  /** Pass or fail per predicate, with what was found. */
  predicates: { predicate: string; pass: boolean; detail: string }[];
  failures: string[];
  models: Record<string, string>;
  thinking: Record<string, string>;
  usage: TrialResult["usage"];
  must: Record<string, boolean>;
  operator: string[];
  duration_ms: number;
  replies: string[];
  trace_records: number;
  /** The kept trial dir (temp), and the evidence copied under `--out`. */
  trial_dir: string;
  evidence_dir: string;
  error?: string;
}

export interface RunSummary {
  started_at: string;
  scenarios: { id: string; n: number; passed: number; pass_at_1: number; pass_hat_k: Record<string, number> }[];
  total: { trials: number; passed: number; cost_usd: number; input_tokens: number; output_tokens: number };
  trials: TrialRecord[];
}

const trialName = (scenario: string, repeat: number) => `${scenario}.${repeat}`;

export function trialRecord(r: TrialResult, evidenceDir: string): TrialRecord {
  const rec: TrialRecord = {
    scenario: r.scenario,
    repeat: r.repeat,
    pass: r.pass,
    predicates: r.grades.map((g) => ({ predicate: g.predicate, pass: g.pass, detail: g.detail })),
    failures: failureLines(r),
    models: { ...r.bound?.models },
    thinking: { ...r.bound?.thinking },
    usage: r.usage,
    must: r.must,
    operator: r.operator,
    duration_ms: r.wallMs,
    replies: r.replies,
    trace_records: r.trace.length,
    trial_dir: r.dir,
    evidence_dir: evidenceDir,
  };
  if (r.error !== undefined) rec.error = r.error;
  return rec;
}

/** Writes `<out>/<scenario>.<repeat>/{result.json,trace.jsonl,logs/}` and returns the record. Called as each trial ends. */
export function saveTrial(out: string, r: TrialResult): TrialRecord {
  const dir = join(out, trialName(r.scenario, r.repeat));
  mkdirSync(dir, { recursive: true });
  const rec = trialRecord(r, dir);
  writeFileSync(join(dir, "result.json"), `${JSON.stringify(rec, null, 2)}\n`);
  writeFileSync(join(dir, "trace.jsonl"), r.trace.map((t) => JSON.stringify(t)).join("\n") + "\n");
  if (existsSync(r.logsDir)) cpSync(r.logsDir, join(dir, "logs"), { recursive: true });
  return rec;
}

export function summarize(
  records: readonly TrialRecord[],
  scenarios: readonly Scenario[],
  startedAt: Date,
  ks: readonly number[],
): RunSummary {
  const per = scenarios.flatMap((s) => {
    const mine = records.filter((r) => r.scenario === s.id);
    if (mine.length === 0) return [];
    const n = mine.length;
    const c = mine.filter((r) => r.pass).length;
    const hat: Record<string, number> = {};
    for (const k of ks) if (k <= n) hat[`pass^${k}`] = passHatK(n, c, k);
    return [{ id: s.id, n, passed: c, pass_at_1: passAt1(n, c), pass_hat_k: hat }];
  });
  const sum = (f: (r: TrialRecord) => number) => records.reduce((a, r) => a + f(r), 0);
  return {
    started_at: startedAt.toISOString(),
    scenarios: per,
    total: {
      trials: records.length,
      passed: records.filter((r) => r.pass).length,
      cost_usd: sum((r) => r.usage.cost_usd),
      input_tokens: sum((r) => r.usage.input_tokens),
      output_tokens: sum((r) => r.usage.output_tokens),
    },
    trials: [...records],
  };
}

export function saveSummary(out: string, summary: RunSummary): void {
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "results.json"), `${JSON.stringify(summary, null, 2)}\n`);
}
