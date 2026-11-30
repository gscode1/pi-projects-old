// Usage sums and the reserve guard (01 §7, D72). The project guard itself is `projectGuard` (thread/admission.ts, the
// same one admission reads); here are the numbers around it: how full the cap is, when it empties enough to leave
// `capped`, and the operator reserve guard.

import type { Db } from "../store/db.ts";
import type { CostLimits } from "./limits.ts";

export interface WindowUse {
  micros: number;
  tokens: number;
}

/** Rolling-window spend of the `normal` pool; the reserve pool is outside the cap (01 §7). */
export function projectUse(db: Db, now: number, l: CostLimits): WindowUse {
  return db
    .prepare(
      `SELECT coalesce(sum(cost_micros), 0) AS micros, coalesce(sum(input_tokens + output_tokens), 0) AS tokens
       FROM usage WHERE at > ? AND pool = 'normal'`,
    )
    .get(now - l.windowMs) as WindowUse;
}

/** How full the project cap is, 0..: the larger of the dollar and the token fraction, each only where set (D275). */
export function fullness(u: WindowUse, l: CostLimits): number {
  const dollars =
    l.projectCapMicros === undefined
      ? 0
      : l.projectCapMicros > 0
        ? u.micros / l.projectCapMicros
        : Number.POSITIVE_INFINITY;
  const tokens = l.projectTokenCap === undefined ? 0 : u.tokens / l.projectTokenCap;
  return Math.max(dollars, tokens);
}

/**
 * D72 reserve guard: `reserve_used_24h < cost.operator_reserve` and, where `cost.project_token_cap` is set,
 * `reserve_tokens_24h < cost.operator_reserve_tokens`, both over `usage WHERE pool='operator_reserve'` in the window.
 */
export function reserveGuard(db: Db, now: number, l: CostLimits): boolean {
  const u = db
    .prepare(
      `SELECT coalesce(sum(cost_micros), 0) AS micros, coalesce(sum(input_tokens + output_tokens), 0) AS tokens
       FROM usage WHERE at > ? AND pool = 'operator_reserve'`,
    )
    .get(now - l.windowMs) as WindowUse;
  return u.micros < l.reserveMicros && (l.reserveTokens === undefined || u.tokens < l.reserveTokens);
}

/**
 * The earliest time the rolling window holds less than `exit_pct` of the cap, assuming no further spend: the "capped
 * until T" of the operator's post. null when the cap is not exceeded now.
 */
export function cappedUntil(db: Db, now: number, l: CostLimits): number | null {
  const rows = db
    .prepare(
      `SELECT at, cost_micros, input_tokens + output_tokens AS tokens FROM usage
       WHERE at > ? AND pool = 'normal' ORDER BY at, id`,
    )
    .all(now - l.windowMs) as { at: number; cost_micros: number; tokens: number }[];
  const use = projectUse(db, now, l);
  const exit = l.exitPct / 100;
  for (const r of rows) {
    if (fullness(use, l) < exit) break;
    use.micros -= r.cost_micros;
    use.tokens -= r.tokens;
    if (fullness(use, l) < exit) return r.at + l.windowMs;
  }
  return null;
}
