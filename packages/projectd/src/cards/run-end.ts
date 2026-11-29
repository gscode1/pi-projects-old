// O3 (01 §1.4): a run that ends with `report(checkpoint)` or `report(waiting)` while the thread has an open blocking
// card stops the child and waits for the operator. Decision wins over ticket and timer (O5 precedence). The report
// outcomes are M4-4's policy; it asks this first for those two kinds.

import type { Db } from "../store/db.ts";
import type { RunEndDecision } from "../thread/run-end.ts";
import { hasOpenBlockingCard } from "./rows.ts";

/** The O3 decision when it applies (T9 at a normal run end, T14 for an aborted run's report), else null. */
export function decisionOutcome(
  db: Db,
  threadId: string,
  reportKind: string,
  row: "T9" | "T14" = "T9",
): RunEndDecision | null {
  if (reportKind !== "checkpoint" && reportKind !== "waiting") return null;
  if (!hasOpenBlockingCard(db, threadId)) return null;
  return { next: "stop", row, to: "waiting_operator", cause: "decision" };
}
