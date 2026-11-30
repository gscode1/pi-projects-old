// `pp eval run` (R-E9, D174): runs a set of T3 scenarios × repeats and records them, one trial after another or a few
// side by side (every trial has its own project id, state dir and operator socket). One code path serves the real
// provider and the dry run on pp-faux, so the dry run proves everything except the provider. Stops starting trials
// when the budget or the wall-clock cap is reached (06 §5.5) and says so, so a capped run never passes as a full one.

import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FauxOwner } from "@pp/faux/placement";
import { parseScript, type Script } from "@pp/faux/script";
import { type RunSummary, saveSummary, saveTrial, summarize, type TrialRecord } from "./results.ts";
import type { Scenario } from "./scenario.ts";
import { testModule } from "./sentinel.ts";
import { runTrial, type TrialOptions, type TrialResult } from "./trial.ts";

testModule("__pp_test_sentinel__ evals/run");

/** The model every role is bound to in a dry run. */
export const FAUX_MODEL = "pp-faux/faux-1";

/** A scenario's pp-faux stand-ins for the dry run: `<scenario>/dry-run/<owner>.json`. */
export function dryRunScripts(s: Scenario): Partial<Record<FauxOwner, Script>> {
  const dir = join(s.dir, "dry-run");
  if (!existsSync(dir)) throw new Error(`${s.id}: no dry-run/ scripts for the dry run`);
  return Object.fromEntries(
    readdirSync(dir)
      // `config.json` is the dry run's config overlay (`dryRunConfig`), not an owner's script.
      .filter((f) => f.endsWith(".json") && f !== "config.json")
      .map((f) => [f.replace(/\.json$/, ""), parseScript(readFileSync(join(dir, f), "utf8"))]),
  );
}

/**
 * A dry run's config over the scenario's: `<scenario>/dry-run/config.json`. A real T4 scenario's limits are minutes (a
 * tool that hangs for `per_tool`, a deadline), so the dry run shortens them; the shape of the run stays the same.
 */
export function dryRunConfig(s: Scenario): Record<string, unknown> | undefined {
  const file = join(s.dir, "dry-run", "config.json");
  if (!existsSync(file)) return undefined;
  const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    throw new Error(`${s.id}: dry-run/config.json is not a mapping`);
  return raw as Record<string, unknown>;
}

/**
 * D57's infra void rule, classified from the trial's own logs and never by a judge: a trial that ended on a harness
 * error before any model could act (projectd never opened its socket, or a pi child gave up waiting for the welcome
 * because the machine was loaded) says nothing about the system under test. It is rerun, not scored.
 */
export function isInfraVoid(r: TrialResult): boolean {
  if (r.error === undefined) return false;
  if (r.error.startsWith("projectd did not open its socket")) return true;
  if (!existsSync(r.logsDir)) return false;
  return readdirSync(r.logsDir)
    .filter((f) => f.startsWith("child-") && f.endsWith(".stderr"))
    .some((f) => readFileSync(join(r.logsDir, f), "utf8").includes("no welcome within"));
}

export interface RunOptions {
  scenarios: readonly Scenario[];
  repeats: number;
  /** Trials in flight at once. */
  parallel: number;
  projectdBin: string;
  /** Real run: the operator's `auth.json` and the environment `$SUT_*` read. Dry run: both ignored. */
  authFile?: string;
  env: Readonly<Record<string, string | undefined>>;
  dryRun: boolean;
  /** Results land here (`<scenario>.<repeat>/…`, `results.json`). */
  out: string;
  /** No new trial starts once the summed cost reaches it. */
  budgetUsd?: number;
  /** No new trial starts after this many minutes. */
  maxMinutes?: number;
  /** Milliseconds between the first trials of the workers: pi children starting together can miss the welcome window. */
  staggerMs?: number;
  /** Test seams: the trial runner and the clock. */
  runTrialFn?: (s: Scenario, o: TrialOptions) => Promise<TrialResult>;
  nowMs?: () => number;
  log?: (line: string) => void;
}

export interface RunOutcome {
  summary: RunSummary;
  /** Why trials were left unstarted, when some were. */
  stopped?: "budget" | "time";
  notRun: { scenario: string; repeat: number }[];
  /** Trials voided and rerun (D57); more than 10 % of the plan makes the run inconclusive. */
  voids: { scenario: string; repeat: number; error: string }[];
  wallMs: number;
}

/** The queue is repeat-major, so a stop leaves every scenario with the same number of trials (±1). */
export function planTrials(scenarios: readonly Scenario[], repeats: number): { s: Scenario; repeat: number }[] {
  const plan: { s: Scenario; repeat: number }[] = [];
  for (let repeat = 0; repeat < repeats; repeat++) for (const s of scenarios) plan.push({ s, repeat });
  return plan;
}

export async function runEval(o: RunOptions): Promise<RunOutcome> {
  if (!Number.isSafeInteger(o.repeats) || o.repeats < 1) throw new Error("repeats must be a positive integer");
  if (!Number.isSafeInteger(o.parallel) || o.parallel < 1) throw new Error("parallel must be a positive integer");
  for (const s of o.scenarios) {
    // T3 and T4 share one path (D234): T4 differs in its wall-clock limits, chaos plans and core-set gating, not in how a trial runs.
    if (s.tier === "T2") throw new Error(`${s.id} is T2: it runs in \`pnpm test:t2\`, not on models`);
    if (s.skip !== undefined) throw new Error(`${s.id} is skipped: ${s.skip}`);
  }
  if (!o.dryRun && (o.authFile === undefined || o.authFile === "")) {
    throw new Error("a real run needs the operator's auth.json (PP_EVAL_AUTH, D82)");
  }
  const now = o.nowMs ?? Date.now;
  const log = o.log ?? ((l: string) => console.log(l));
  const run = o.runTrialFn ?? runTrial;
  const env = o.dryRun ? { SUT_COORD: FAUX_MODEL, SUT_FAST: FAUX_MODEL, SUT_STRONG: FAUX_MODEL } : o.env;
  const startedAt = new Date(now());
  const queue = planTrials(o.scenarios, o.repeats);
  const records: TrialRecord[] = [];
  const notRun: RunOutcome["notRun"] = [];
  const voids: RunOutcome["voids"] = [];
  const planned = queue.length;
  let cost = 0;
  let stopped: RunOutcome["stopped"];

  const worker = async (index: number): Promise<void> => {
    await new Promise<void>((r) => setTimeout(r, index * (o.staggerMs ?? 1500)));
    for (;;) {
      const next = queue.shift();
      if (next === undefined) return;
      if (stopped === undefined && o.budgetUsd !== undefined && cost >= o.budgetUsd) stopped = "budget";
      if (stopped === undefined && o.maxMinutes !== undefined && now() - startedAt.getTime() >= o.maxMinutes * 60_000) {
        stopped = "time";
      }
      if (stopped !== undefined) {
        notRun.push({ scenario: next.s.id, repeat: next.repeat });
        continue;
      }
      const real: NonNullable<TrialOptions["real"]> = { env };
      if (o.dryRun) {
        real.fauxScripts = dryRunScripts(next.s);
        const overlay = dryRunConfig(next.s);
        if (overlay !== undefined) real.configOverlay = overlay;
      } else if (o.authFile !== undefined) real.authFile = o.authFile;
      let r = await run(next.s, {
        projectdBin: o.projectdBin,
        dir: mkdtempSync(join(tmpdir(), "pp3-")),
        repeat: next.repeat,
        real,
      });
      // Voids are capped at 10 % of the plan; past the cap the failure is scored, and the report says so.
      while (isInfraVoid(r) && voids.length < Math.max(1, Math.floor(planned / 10))) {
        voids.push({ scenario: next.s.id, repeat: next.repeat, error: (r.error ?? "").slice(0, 200) });
        log(`${next.s.id}.${next.repeat}: VOID (infra), rerun`);
        r = await run(next.s, {
          projectdBin: o.projectdBin,
          dir: mkdtempSync(join(tmpdir(), "pp3-")),
          repeat: next.repeat,
          real,
        });
      }
      const rec = saveTrial(o.out, r);
      records.push(rec);
      cost += r.usage.cost_usd;
      log(
        `${next.s.id}.${next.repeat}: ${r.pass ? "PASS" : "FAIL"} ${Math.round(r.wallMs / 1000)}s ` +
          `$${r.usage.cost_usd.toFixed(4)} (run total $${cost.toFixed(4)})`,
      );
    }
  };
  await Promise.all(Array.from({ length: Math.min(o.parallel, queue.length) }, (_, i) => worker(i)));

  records.sort((a, b) => a.scenario.localeCompare(b.scenario) || a.repeat - b.repeat);
  const summary = summarize(records, o.scenarios, startedAt, [1, 2, 3, 5]);
  saveSummary(o.out, summary);
  const outcome: RunOutcome = { summary, notRun, voids, wallMs: now() - startedAt.getTime() };
  if (stopped !== undefined) outcome.stopped = stopped;
  return outcome;
}
