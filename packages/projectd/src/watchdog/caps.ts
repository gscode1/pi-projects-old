// R7's guard (01 §7): after every `usage` insert the actor re-reads the admission guards; a failing one fires the rung.
// `thread` is the thread's lifetime cap (× (1 + `cap_raises`), D66), `project` the rolling-window cap.

import type { Clock } from "../clock/index.ts";
import type { EffectiveConfig } from "../config/load.ts";
import type { Db } from "../store/db.ts";
import { admissionLimits, projectGuard, threadGuard } from "../thread/admission.ts";
import type { CapFailure } from "./rungs.ts";

export function capFailure(db: Db, clock: Clock, config: EffectiveConfig, threadId: string): CapFailure | null {
  const limits = admissionLimits(config);
  const raises = (db.prepare("SELECT cap_raises FROM threads WHERE id = ?").get(threadId) as { cap_raises: number })
    .cap_raises;
  if (!threadGuard(db, { id: threadId, cap_raises: raises }, limits)) return "thread";
  if (!projectGuard(db, clock.wallMs(), limits)) return "project";
  return null;
}
