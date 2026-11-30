// `pnpm test:t2`, the T2 runner: vitest T2 (real pi 1.7.0 children over pp-faux, no model calls, 06 §2) with the
// tier's time budget (< 10 min) enforced, so a slow suite fails the check. `--repeat <n>` reruns the whole suite n
// times (the nightly flake run, plan §6 K8); extra arguments go to vitest.
import { spawnSync } from "node:child_process";

const BUDGET_MS = 600_000;
const args = process.argv.slice(2);
let repeat = 1;
const at = args.indexOf("--repeat");
if (at >= 0) {
  repeat = Number.parseInt(args[at + 1] ?? "", 10);
  args.splice(at, 2);
  if (!Number.isSafeInteger(repeat) || repeat < 1) {
    console.error("usage: run-t2.mjs [--repeat <n>] [vitest args]");
    process.exit(2);
  }
}
// On a PR, CI sets PP_TEST_CHANGED to the base sha and PP_T2_FULL=true when code that runs inside the pi children
// changed (they load the test bundle, which no test file's module graph shows): otherwise only affected T2 tests run (D285).
const changed =
  process.env.PP_TEST_CHANGED && process.env.PP_T2_FULL !== "true"
    ? ["--changed", process.env.PP_TEST_CHANGED, "--passWithNoTests"]
    : [];
for (let i = 1; i <= repeat; i++) {
  const started = performance.now();
  const res = spawnSync("pnpm", ["exec", "vitest", "run", "--project", "t2", ...changed, ...args], {
    stdio: "inherit",
  });
  const elapsed = Math.round(performance.now() - started);
  if (res.status !== 0) {
    if (repeat > 1) console.error(`T2 failed on run ${i} of ${repeat}`);
    process.exit(res.status ?? 1);
  }
  if (elapsed > BUDGET_MS) {
    console.error(`T2 took ${elapsed} ms, over the ${BUDGET_MS} ms budget (06 §2)`);
    process.exit(1);
  }
  console.log(`T2 run ${i}/${repeat} finished in ${elapsed} ms (budget ${BUDGET_MS} ms)`);
}
