// Reliability per scenario (06 §5.2): pass@1 = c/n and the unbiased pass^k estimator C(c,k)/C(n,k) from n ≥ k trials
// with c successes (τ-bench). The paired comparison and its bootstrap belong to `pp eval compare` (M9-6).

import { testModule } from "./sentinel.ts";

testModule("__pp_test_sentinel__ evals/stats");

/** C(n, k) as a float; exact for the trial counts used here (n ≤ a few hundred). */
function choose(n: number, k: number): number {
  if (k < 0 || k > n) return 0;
  let r = 1;
  for (let i = 1; i <= k; i++) r = (r * (n - k + i)) / i;
  return r;
}

function check(n: number, c: number): void {
  if (!Number.isSafeInteger(n) || !Number.isSafeInteger(c) || n < 1 || c < 0 || c > n) {
    throw new RangeError(`need integers 0 <= c <= n, n >= 1 (n=${n}, c=${c})`);
  }
}

/** pass@1: the share of trials that passed. */
export function passAt1(n: number, c: number): number {
  check(n, c);
  return c / n;
}

/** pass^k: the probability that k trials drawn without replacement from the n all passed. */
export function passHatK(n: number, c: number, k: number): number {
  check(n, c);
  if (!Number.isSafeInteger(k) || k < 1 || k > n) throw new RangeError(`need 1 <= k <= n (n=${n}, k=${k})`);
  return choose(c, k) / choose(n, k);
}
