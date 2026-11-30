// Acks (01 §4, 02 §1.1; D17, D61, D303). A dispatch's events are acked together, never one by one: by the
// coordinator's accepted terminal tool (`reply`, `no_reply_needed`) inside its operation transaction, and by a
// thread's accepted `report` at T-run-end. The one rule on top: an operator message delivered to the coordinator is
// answered only by `reply` (`E_NEEDS_REPLY` for `no_reply_needed`, checked with `operatorUnacked`).

import type { Db } from "../store/db.ts";
import type { InboxContext } from "./events.ts";

/**
 * Acks every event the dispatch delivered and still holds, digest members included: a thread's accepted report at
 * T-run-end (D61) and a coordinator terminal tool (D303). `opId` is the visible action (`events.ack_op_id`).
 */
export function ackAllDelivered(ctx: InboxContext, dispatchId: string, opId: string): string[] {
  const acked = unackedIds(ctx.db, dispatchId).filter((id) => ackOne(ctx, id, dispatchId, opId));
  closeAckedDigests(ctx, dispatchId, opId);
  return acked;
}

/** Operator messages the dispatch delivered that no `reply` acked yet (D17, D303). */
export function operatorUnacked(db: Db, dispatchId: string): string[] {
  const rows = db
    .prepare(
      `SELECT d.event_id AS id FROM deliveries d JOIN events e ON e.id = d.event_id
       WHERE d.dispatch_id = ? AND e.origin = 'operator' AND e.status = 'delivered'
         AND e.delivered_dispatch_id = d.dispatch_id
       ORDER BY d.rowid`,
    )
    .all(dispatchId) as { id: string }[];
  return rows.map((r) => r.id);
}

/** Ids delivered in the dispatch and still unacked, in delivery order. */
export function unackedIds(db: Db, dispatchId: string): string[] {
  const rows = db
    .prepare(
      `SELECT d.event_id AS id FROM deliveries d JOIN events e ON e.id = d.event_id
       WHERE d.dispatch_id = ? AND e.status = 'delivered' AND e.delivered_dispatch_id = d.dispatch_id
       ORDER BY d.rowid`,
    )
    .all(dispatchId) as { id: string }[];
  return rows.map((r) => r.id);
}

function ackOne(ctx: InboxContext, eventId: string, dispatchId: string, opId: string): boolean {
  const changed = ctx.db
    .prepare(
      `UPDATE events SET status = 'acked', acked_at = ?, ack_op_id = ?
       WHERE id = ? AND delivered_dispatch_id = ? AND status = 'delivered'`,
    )
    .run(ctx.clock.wallMs(), opId, eventId, dispatchId).changes;
  if (changed === 1) {
    ctx.db
      .prepare(`UPDATE deliveries SET outcome = 'acked' WHERE event_id = ? AND dispatch_id = ? AND outcome IS NULL`)
      .run(eventId, dispatchId);
  }
  return changed === 1;
}

/** A digest whose members delivered in this dispatch are all acked is acked too (02 §1.2). */
function closeAckedDigests(ctx: InboxContext, dispatchId: string, opId: string): void {
  const digests = ctx.db
    .prepare(
      `SELECT e.id FROM deliveries d JOIN events e ON e.id = d.event_id
       WHERE d.dispatch_id = ? AND e.kind = 'digest' AND e.status = 'delivered'
         AND NOT EXISTS (SELECT 1 FROM deliveries dm JOIN events em ON em.id = dm.event_id
                         JOIN digest_members m ON m.event_id = dm.event_id AND m.digest_id = e.id
                         WHERE dm.dispatch_id = d.dispatch_id AND dm.mode = 'member' AND em.status <> 'acked')`,
    )
    .all(dispatchId) as { id: string }[];
  for (const d of digests) ackOne(ctx, d.id, dispatchId, opId);
}
