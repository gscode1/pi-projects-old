// A thread's obligations (01 §0, §1.4-§1.5): its pending question (a ticket, `ask_coordinator`, D305), timers
// (`wake_me`) and blocking cards (`decisions` with its `thread_id`, D10). Status `open → satisfied → delivered`, or
// `expired`/`cancelled`. A ticket or timer is `delivered` once the run that received its answer event ended with an
// accepted report (the answer event is then acked, D61); until then a redelivery may still carry it.
// Transaction-body helpers.

import { cancelThreadCards } from "../../cards/cancel.ts";
import type { Db } from "../../store/db.ts";

export interface ObligationCounts {
  openTickets: number;
  satisfiedTickets: number;
  openTimers: number;
  satisfiedTimers: number;
  openCards: number;
}

export function obligationCounts(db: Db, threadId: string): ObligationCounts {
  const n = (sql: string) => (db.prepare(sql).get(threadId) as { n: number }).n;
  return {
    openTickets: n("SELECT count(*) AS n FROM tickets WHERE thread_id = ? AND status = 'open'"),
    satisfiedTickets: n("SELECT count(*) AS n FROM tickets WHERE thread_id = ? AND status = 'satisfied'"),
    openTimers: n("SELECT count(*) AS n FROM timers WHERE owner = ? AND status = 'open'"),
    satisfiedTimers: n("SELECT count(*) AS n FROM timers WHERE owner = ? AND status = 'satisfied'"),
    openCards: n("SELECT count(*) AS n FROM decisions WHERE thread_id = ? AND status = 'open'"),
  };
}

/**
 * `report(waiting)` is accepted only with a timer `open` or `satisfied`, or an open card (01 §1.4, `E_NO_OBLIGATION`).
 * Waiting for the coordinator is `ask_coordinator`, not a report (D305).
 */
export function hasLiveObligation(c: ObligationCounts): boolean {
  return c.openTimers + c.satisfiedTimers + c.openCards > 0;
}

/**
 * T-run-end of an accepted report: tickets and timers whose answer event this dispatch delivered (and the report
 * acked) are `delivered`.
 */
export function markDelivered(db: Db, threadId: string, dispatchId: string, now: number): void {
  const acked = `SELECT id FROM events WHERE delivered_dispatch_id = ? AND status = 'acked'`;
  db.prepare(
    `UPDATE tickets SET status = 'delivered', delivered_at = ?
     WHERE thread_id = ? AND status = 'satisfied' AND answer_event_id IN (${acked})`,
  ).run(now, threadId, dispatchId);
  db.prepare(
    `UPDATE timers SET status = 'delivered'
     WHERE owner = ? AND status = 'satisfied' AND fired_event_id IN (${acked})`,
  ).run(threadId, dispatchId);
}

export interface Cancelled {
  tickets: string[];
  timers: string[];
  cards: string[];
}

/** O1/O2: every obligation still `open` or `satisfied` is `cancelled` (its cards too, so a late answer is refused). */
export function cancelObligations(db: Db, threadId: string, now: number): Cancelled {
  const tickets = (
    db
      .prepare("SELECT id FROM tickets WHERE thread_id = ? AND status IN ('open', 'satisfied') ORDER BY created_at, id")
      .all(threadId) as { id: string }[]
  ).map((r) => r.id);
  const timers = (
    db
      .prepare("SELECT id FROM timers WHERE owner = ? AND status IN ('open', 'satisfied') ORDER BY fire_at, id")
      .all(threadId) as { id: string }[]
  ).map((r) => r.id);
  db.prepare("UPDATE tickets SET status = 'cancelled' WHERE thread_id = ? AND status IN ('open', 'satisfied')").run(
    threadId,
  );
  db.prepare("UPDATE timers SET status = 'cancelled' WHERE owner = ? AND status IN ('open', 'satisfied')").run(
    threadId,
  );
  return { tickets, timers, cards: cancelThreadCards(db, now, threadId) };
}
