// The tick's half of the cost guard (01 §7): the rolling window empties and the operator may raise the cap, so
// `capped` ends and the warning re-arms without any `turn_end`. A read first, so an idle tick opens no write transaction.

import type { Clock } from "../clock/index.ts";
import type { EffectiveConfig } from "../config/load.ts";
import type { IdGen } from "../ids.ts";
import type { Db } from "../store/db.ts";
import type { Txns } from "../store/txn.ts";
import { costLimits } from "./limits.ts";
import { costModeWouldChange, evaluateCostMode } from "./mode.ts";

export interface CostTickEnv {
  db: Db;
  txns: Txns;
  clock: Clock;
  ids: IdGen;
  config: EffectiveConfig;
  onOutbound: () => void;
}

export function costTick(env: CostTickEnv): void {
  const l = costLimits(env.config);
  if (!costModeWouldChange(env.db, env.clock.wallMs(), l)) return;
  const push = env.config.boolean("channels.ntfy.enabled");
  env.txns.tx("turn_end", (db) =>
    evaluateCostMode({ db, clock: env.clock, ids: env.ids, push, onOutbound: env.onOutbound }, l),
  );
}
