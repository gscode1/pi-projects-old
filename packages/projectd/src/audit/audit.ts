// Audit writer (04 §7.2): decisions, state changes, memory writes and ladder steps are append-only `audit` rows
// (02 §7; UPDATE and DELETE are rejected by trigger). Call it inside the transaction that makes the change.

import type { Clock } from "../clock/index.ts";
import type { Db } from "../store/db.ts";

export interface AuditEntry {
  actor: string;
  action: string;
  origin?: string;
  subject?: string;
  runGen?: number;
  eventId?: string;
  opId?: string;
  detail?: Record<string, unknown>;
}

export function writeAudit(db: Db, clock: Clock, e: AuditEntry): number {
  const info = db
    .prepare(
      `INSERT INTO audit (at, actor, origin, action, subject, run_gen, event_id, op_id, detail)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      clock.wallMs(),
      e.actor,
      e.origin ?? null,
      e.action,
      e.subject ?? null,
      e.runGen ?? null,
      e.eventId ?? null,
      e.opId ?? null,
      e.detail === undefined ? null : JSON.stringify(e.detail),
    );
  return Number(info.lastInsertRowid);
}
