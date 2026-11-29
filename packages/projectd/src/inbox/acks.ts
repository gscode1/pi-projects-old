// Acks (01 §4, 02 §1.1, D17, D61). Coordinator: a tool's `event_ids`, accepted only for ids delivered in the current
// dispatch (`E_NOT_DELIVERED`), and an `origin=operator` id only by `reply` or `decision_request` (`E_NEEDS_REPLY`,
// Fable FB1). A bad id rejects the whole call: it throws inside the tool's operation transaction, so nothing is
// acked and the tool has no effect. Thread: an accepted `report` acks every event delivered in its dispatch.

import { PpError } from "@pp/protocol";
import type { Db } from "../store/db.ts";
import type { InboxContext } from "./events.ts";
import { ACK_TOOLS, type AckTool, OPERATOR_ACK_TOOLS } from "./kinds.ts";

export interface AckRequest {
  dispatchId: string;
  tool: AckTool;
  eventIds: readonly string[];
  /** The visible action's operation: `events.ack_op_id`. */
  opId: string;
}

export interface AckResult {
  /** Ids this call acked, digest members of an acked digest included. */
  acked: string[];
  /** Ids delivered in this dispatch and still unacked: every ack-taking result carries it (04 §1.1). */
  unacked: string[];
}

interface Delivered {
  id: string;
  origin: string;
  kind: string;
  status: string;
}

/**
 * The checks of `ackEvents` without the writes: throws `E_NOT_DELIVERED` or `E_NEEDS_REPLY` (04 §1.1). A tool whose
 * handler is not built yet (M4) still runs it, so the ack rule holds for every ack-taking tool from M3 (FS-14).
 */
export function validateAcks(db: Db, req: Omit<AckRequest, "opId">): void {
  checkAcks(db, req);
}

function checkAcks(db: Db, req: Omit<AckRequest, "opId">): Delivered[] {
  if (!(ACK_TOOLS as readonly string[]).includes(req.tool)) throw new RangeError(`${req.tool} takes no acks`);
  const lookup = db.prepare(
    `SELECT e.id, e.origin, e.kind, e.status FROM deliveries d JOIN events e ON e.id = d.event_id
     WHERE d.event_id = ? AND d.dispatch_id = ?`,
  );
  const rows: Delivered[] = [];
  const notDelivered: string[] = [];
  for (const id of new Set(req.eventIds)) {
    const row = lookup.get(id, req.dispatchId) as Delivered | undefined;
    if (row === undefined) notDelivered.push(id);
    else rows.push(row);
  }
  if (notDelivered.length > 0) {
    throw new PpError("E_NOT_DELIVERED", `not delivered in this run: ${notDelivered.join(", ")}`, {
      event_ids: notDelivered,
    });
  }
  const operatorIds = rows.filter((r) => r.origin === "operator").map((r) => r.id);
  if (operatorIds.length > 0 && !(OPERATOR_ACK_TOOLS as readonly string[]).includes(req.tool)) {
    throw new PpError(
      "E_NEEDS_REPLY",
      `operator messages need reply or decision_request; ${req.tool} acks nothing: ${operatorIds.join(", ")}`,
      { event_ids: operatorIds },
    );
  }
  return rows;
}

/** Validates every id first, then acks; call inside the tool's operation transaction. */
export function ackEvents(ctx: InboxContext, req: AckRequest): AckResult {
  const { db } = ctx;
  const rows = checkAcks(db, req);
  const targets: string[] = [];
  const membersOf = db.prepare(
    `SELECT d.event_id AS id FROM deliveries d JOIN digest_members m ON m.event_id = d.event_id
     WHERE m.digest_id = ? AND d.dispatch_id = ? AND d.mode = 'member'`,
  );
  for (const r of rows) {
    // An ack of the digest id acks every member delivered in that dispatch (02 §1.2).
    if (r.kind === "digest")
      targets.push(...(membersOf.all(r.id, req.dispatchId) as { id: string }[]).map((m) => m.id));
    targets.push(r.id);
  }
  const acked: string[] = [];
  for (const id of new Set(targets)) {
    if (ackOne(ctx, id, req.dispatchId, req.opId)) acked.push(id);
  }
  closeAckedDigests(ctx, req.dispatchId, req.opId);
  return { acked, unacked: unackedIds(db, req.dispatchId) };
}

/** T-run-end for a thread dispatch with an accepted report (01 §1.4, D61): acks every event it delivered. */
export function ackAllDelivered(ctx: InboxContext, dispatchId: string, reportOpId: string): string[] {
  const acked = unackedIds(ctx.db, dispatchId).filter((id) => ackOne(ctx, id, dispatchId, reportOpId));
  closeAckedDigests(ctx, dispatchId, reportOpId);
  return acked;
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
