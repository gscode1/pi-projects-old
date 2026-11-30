// The cost guard's numbers (01 §7, D7, D72): `admissionLimits` plus the reserve pool and the warning and exit
// thresholds, read from config in one place so admission, every `turn_end` and the tick use the same ones.

import type { EffectiveConfig } from "../config/load.ts";
import { type AdmissionLimits, admissionLimits } from "../thread/admission.ts";

export interface CostLimits extends AdmissionLimits {
  /** `cost.operator_reserve`, in micro-dollars: the operator reserve pool, outside the project cap. */
  reserveMicros: number;
  /** `cost.operator_reserve_tokens`; only where `cost.project_token_cap` is set (01 §7), else undefined. */
  reserveTokens: number | undefined;
  warnPct: number;
  exitPct: number;
  /** `waits.coordinator_expiry`: stamped on `waiting_coordinator` entries when `capped` starts (D72, D231). */
  waitExpiryMs: number;
}

export function costLimits(config: EffectiveConfig): CostLimits {
  const base = admissionLimits(config);
  const reserveTokens = config.get("cost.operator_reserve_tokens");
  return {
    ...base,
    reserveMicros: Math.round(config.number("cost.operator_reserve") * 1e6),
    reserveTokens: base.projectTokenCap !== undefined && typeof reserveTokens === "number" ? reserveTokens : undefined,
    warnPct: config.number("cost.warn_pct"),
    exitPct: config.number("cost.exit_pct"),
    waitExpiryMs: config.durationMs("waits.coordinator_expiry"),
  };
}
