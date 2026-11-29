// `pnpm eval:t3`: the real-model tier (06 §2, D55, D82). Runs the given T3 scenarios against real models, k trials
// each, and records the results. Never part of `pnpm check`: it refuses to run unless PP_EVAL_AUTH names the
// operator's auth.json (the children link to it, nothing is copied), so no model is called by accident.
//
//   PP_EVAL_AUTH=~/.pi/agent/auth.json pnpm eval:t3 --scenarios e2e-01,dd-01-status-question --k 1 --out <dir>
//
// Models come from SUT_COORD, SUT_FAST and SUT_STRONG (`provider/model`); SUT_FAST and SUT_STRONG default to
// SUT_COORD, which defaults to D82's openai-codex/gpt-6.1-terra. `--scenarios` defaults to the M4 gate set.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

const GATE = "e2e-01,dd-01-status-question,g4-01-thanks-gets-reply,tr-01-readonly-research-done";
const usage = "usage: PP_EVAL_AUTH=<auth.json> pnpm eval:t3 [--scenarios a,b] [--k <n>] [--out <dir>] [vitest args]";

const args = process.argv.slice(2);
function take(flag, fallback) {
  const at = args.indexOf(flag);
  if (at < 0) return fallback;
  const v = args[at + 1];
  if (v === undefined || v.startsWith("--")) {
    console.error(`${flag} needs a value\n${usage}`);
    process.exit(2);
  }
  args.splice(at, 2);
  return v;
}
const scenarios = take("--scenarios", GATE);
const k = Number.parseInt(take("--k", "1"), 10);
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const out = resolve(take("--out", join(tmpdir(), `pp-eval-t3-${stamp}`)));
if (!Number.isSafeInteger(k) || k < 1) {
  console.error(`--k must be a positive integer\n${usage}`);
  process.exit(2);
}
const auth = process.env.PP_EVAL_AUTH;
if (auth === undefined || auth === "") {
  console.error(
    `refusing to run: PP_EVAL_AUTH is not set. T3 calls real models with the operator's credentials (D82).\n${usage}`,
  );
  process.exit(2);
}
if (!isAbsolute(auth) || !existsSync(auth)) {
  console.error(`refusing to run: PP_EVAL_AUTH must be an absolute path to an existing auth.json (got ${auth})`);
  process.exit(2);
}
console.log(`T3: scenarios ${scenarios}, k=${k}, results in ${out}`);
const res = spawnSync("pnpm", ["exec", "vitest", "run", "--project", "t3", ...args], {
  stdio: "inherit",
  env: { ...process.env, PP_EVAL_SCENARIOS: scenarios, PP_EVAL_K: String(k), PP_EVAL_OUT: out },
});
console.log(`T3 results: ${join(out, "results.json")}`);
process.exit(res.status ?? 1);
