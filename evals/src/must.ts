// The Must metrics a trial can check on its own store (06 §3.1, D175). "Must" gates block: one failed trial in the
// run is enough. M-G4a and M-G4c are the two that every scenario's store answers; M-AU needs a canary scenario (M7)
// and M-INV runs as the T2 after-each hook (D165), so neither is part of the smoke.

import type { Db } from "@pp/projectd";
import { testModule } from "./sentinel.ts";

testModule("__pp_test_sentinel__ evals/must");

export const MUST_METRICS = [
  {
    id: "M-G4a",
    what: "every operator message has a persisted visible response",
    // Acked by a reply or card, or answered by a projectd template (degraded, capped, dead: D61, D63).
    sql: `SELECT count(*) = 0 FROM events e WHERE e.origin = 'operator' AND e.status <> 'acked'
          AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.event_id = e.id AND m.dir = 'out')`,
  },
  {
    id: "M-G4c",
    what: "no duplicate card for the same thread and question",
    sql: `SELECT count(*) = 0 FROM (SELECT 1 FROM decisions GROUP BY coalesce(thread_id, ''), question HAVING count(*) > 1)`,
  },
] as const;

export type MustId = (typeof MUST_METRICS)[number]["id"];

/** Metric id → held, over a finished trial's store. */
export function checkMust(db: Db): Record<string, boolean> {
  return Object.fromEntries(MUST_METRICS.map((m) => [m.id, db.prepare(m.sql).pluck().get() === 1]));
}
