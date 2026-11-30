// `pnpm test:t1`: vitest T1 with the tier's time budget (< 2 min, 06 §2) enforced, so a slow suite fails the check.
import { spawnSync } from "node:child_process";

const BUDGET_MS = 120_000;
const started = performance.now();
// On a PR, CI sets PP_TEST_CHANGED to the base sha: only tests whose module graph reaches a changed file run (D285).
const changed = process.env.PP_TEST_CHANGED ? ["--changed", process.env.PP_TEST_CHANGED, "--passWithNoTests"] : [];
const res = spawnSync("pnpm", ["exec", "vitest", "run", "--project", "t1", ...changed, ...process.argv.slice(2)], {
  stdio: "inherit",
});
const elapsed = Math.round(performance.now() - started);
if (res.status !== 0) process.exit(res.status ?? 1);
if (elapsed > BUDGET_MS) {
  console.error(`T1 took ${elapsed} ms, over the ${BUDGET_MS} ms budget (06 §2)`);
  process.exit(1);
}
console.log(`T1 finished in ${elapsed} ms (budget ${BUDGET_MS} ms)`);
