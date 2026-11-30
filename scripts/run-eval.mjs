// `pnpm eval:run`, the command behind `pp eval run` (R-E9, D174): T3 scenarios × repeats on real models (or, with
// `--dry-run`, on pp-faux), recorded under `--out`, with a report next to the results. `--smoke` runs the PR smoke
// (evals/smoke.json: 8 scenarios × 2 repeats, ≤ $5, ≤ 15 min) against the stored baseline and prints the MDE line.
// A real run refuses to start unless PP_EVAL_AUTH names the operator's auth.json (D82); nothing is copied.
//
// `--t4` is `pnpm eval:t4` (D234): the core T4 set of 06 §4.2 (D56: add a function, follow-up after done, hung tool,
// `kill -9`, thread cost cap; `--all` adds the provider outage and the deadline scenarios) at 3 repeats, with the fault
// injection of pp-chaos (D232). Its gate is stricter than the smoke's: every trial must pass (M-G3a = 100 %).
//
//   PP_EVAL_AUTH=$HOME/.pi/agent/auth.json pnpm eval:t4 --out <dir>        # the real-model run, about 1-2 h
//   pnpm eval:t4 --dry-run                                                  # the same path on pp-faux, no credentials
//
//   PP_EVAL_AUTH=$HOME/.pi/agent/auth.json pnpm eval:run --smoke --out <dir>
//   pnpm eval:run --smoke --dry-run --write-baseline evals/baseline/pr-smoke.json    # no credentials, no model
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SMOKE = join(ROOT, "evals/smoke.json");
const T4 = join(ROOT, "evals/t4.json");
const BASELINE = join(ROOT, "evals/baseline/pr-smoke.json");
const usage = `usage: pnpm eval:run [--smoke | --t4 [--all] | --scenarios a,b] [--repeats <n>] [--parallel <n>] [--budget-usd <x>]
                    [--max-minutes <n>] [--out <dir>] [--dry-run] [--baseline <file> | --no-baseline]
                    [--write-baseline <file>] [vitest args]
  A real run needs PP_EVAL_AUTH=<absolute path of auth.json>; models come from SUT_COORD, SUT_FAST, SUT_STRONG.`;

const args = process.argv.slice(2);
const fail = (msg) => {
  console.error(`${msg}\n${usage}`);
  process.exit(2);
};
const flag = (name) => {
  const at = args.indexOf(name);
  if (at < 0) return false;
  args.splice(at, 1);
  return true;
};
const take = (name) => {
  const at = args.indexOf(name);
  if (at < 0) return undefined;
  const v = args[at + 1];
  if (v === undefined || v.startsWith("--")) fail(`${name} needs a value`);
  args.splice(at, 2);
  return v;
};
const num = (name, v, fallback) => {
  if (v === undefined) return fallback;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) fail(`${name} must be a number > 0`);
  return n;
};

const smoke = flag("--smoke");
const t4 = flag("--t4");
const all = flag("--all");
const dryRun = flag("--dry-run");
const noBaseline = flag("--no-baseline");
if (smoke && t4) fail("--smoke and --t4 are different runs");
if (all && !t4) fail("--all goes with --t4");
const cfg = smoke ? JSON.parse(readFileSync(SMOKE, "utf8")) : t4 ? JSON.parse(readFileSync(T4, "utf8")) : {};
const named = t4 ? (all ? cfg.all : cfg.core) : cfg.scenarios;
const scenarios = (take("--scenarios") ?? (named ?? []).join(",")).split(",").filter((s) => s !== "");
if (scenarios.length === 0) fail("name the scenarios: --smoke, --t4 or --scenarios a,b");
const repeats = num("--repeats", take("--repeats") ?? take("--k"), cfg.repeats ?? 1);
const parallel = num("--parallel", take("--parallel"), cfg.parallel ?? 1);
const budgetUsd = num("--budget-usd", take("--budget-usd"), cfg.budget_usd ?? 5);
const maxMinutes = num("--max-minutes", take("--max-minutes"), cfg.max_minutes ?? 15);
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const out = resolve(take("--out") ?? join(tmpdir(), `pp-eval-${stamp}`));
const baselineArg = take("--baseline");
const baseline = noBaseline ? undefined : resolve(baselineArg ?? BASELINE);
const writeBaseline = take("--write-baseline");
if (!Number.isInteger(repeats) || !Number.isInteger(parallel)) fail("--repeats and --parallel must be integers");
if (baselineArg !== undefined && !existsSync(baseline)) fail(`no baseline file ${baseline}`);
// Only the smoke compares against the stored baseline by default; an ad hoc run reports without one.
// The T4 gate has no baseline: it is pass or fail (D234).
const useBaseline = !t4 && baseline !== undefined && existsSync(baseline) && (smoke || baselineArg !== undefined);

const auth = process.env.PP_EVAL_AUTH;
if (!dryRun) {
  if (auth === undefined || auth === "") {
    console.error(
      `refusing to run: PP_EVAL_AUTH is not set. A real run calls models with the operator's credentials (D82).\n${usage}`,
    );
    process.exit(2);
  }
  if (!isAbsolute(auth) || !existsSync(auth)) {
    console.error(`refusing to run: PP_EVAL_AUTH must be an absolute path to an existing auth.json (got ${auth})`);
    process.exit(2);
  }
}

const plan = {
  scenarios,
  repeats,
  parallel,
  budgetUsd,
  maxMinutes,
  out,
  dryRun,
  gate: t4 ? "t4" : "smoke",
  ...(useBaseline ? { baseline } : {}),
  ...(writeBaseline === undefined ? {} : { writeBaseline: resolve(writeBaseline) }),
};
console.log(
  `eval run: ${scenarios.length} scenarios x ${repeats} repeats${dryRun ? " (dry run on pp-faux)" : ""}, ` +
    `budget $${budgetUsd}, cap ${maxMinutes} min, ${parallel} at a time; results in ${out}`,
);
// A dry run never sees the credentials, even when the caller has them set.
const env = Object.fromEntries(
  Object.entries({ ...process.env, PP_EVAL_RUN: JSON.stringify(plan) }).filter(
    ([k]) => !(dryRun && k === "PP_EVAL_AUTH"),
  ),
);
const res = spawnSync("pnpm", ["exec", "vitest", "run", "--project", "t3", "evals/test/eval-run.t3.test.ts", ...args], {
  stdio: "inherit",
  cwd: ROOT,
  env,
});
const report = join(out, "report.md");
if (existsSync(report)) {
  const mde = readFileSync(report, "utf8")
    .split("\n")
    .find((l) => l.startsWith("MDE:"));
  if (mde !== undefined) console.log(mde);
  console.log(`report: ${report}`);
}
process.exit(res.status ?? 1);
