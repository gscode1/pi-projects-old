// The trace record (04 §8.3, R-E3) and the audit conventions the export maps to named records. The per-name
// attribute contract is 02's event-schema appendix (R-E4); a breaking change to it bumps `TRACE_SCHEMA_VERSION`.

import { writeAudit } from "../audit/audit.ts";
import type { Clock } from "../clock/index.ts";
import type { Db } from "../store/db.ts";

export const TRACE_SCHEMA_VERSION = 1;

export type AttributeValue = string | number | boolean | null | AttributeValue[] | { [k: string]: AttributeValue };

/** One JSON line of `pp trace export`. Optional ids are omitted, never `null`. */
export interface TraceRecord {
  schema_version: typeof TRACE_SCHEMA_VERSION;
  /** Position in this export, from 0; ties on `time_unix_nano` are broken by it. */
  seq: number;
  /** Wall time in ns since the epoch as a decimal string: OTLP/JSON encodes 64-bit integers as strings. */
  time_unix_nano: string;
  name: string;
  project_id: string;
  thread_id?: string;
  run_id?: string;
  run_gen?: number;
  dispatch_id?: string;
  event_id?: string;
  op_id?: string;
  attributes: { [k: string]: AttributeValue };
}

export type StateMachine = "thread" | "run" | "coordinator";

/**
 * Audit action prefixes that the export names directly instead of `audit.<action>`: `state.<machine>` and
 * `wd.<rung>`. Writers use the helpers below, so the spelling lives in one place.
 */
export const STATE_PREFIX = "state.";
export const RUNG_PREFIX = "wd.";
/** An identical repeat served from the stored result (02 §2); exported as `op.<tool>` with `replayed: true`. */
export const OP_REPLAY = "op_replay";

/**
 * A state transition (01 §1.3, §1.2, §2.1). `subject`: the thread id, the run id, or `coordinator`. Call it inside
 * the transaction that changes the state.
 */
export function auditStateChange(
  db: Db,
  clock: Clock,
  t: { machine: StateMachine; subject: string; from: string; to: string; cause: string | null; runGen?: number },
): number {
  return writeAudit(db, clock, {
    actor: "projectd",
    action: `${STATE_PREFIX}${t.machine}`,
    subject: t.subject,
    ...(t.runGen === undefined ? {} : { runGen: t.runGen }),
    detail: { from: t.from, to: t.to, cause: t.cause },
  });
}

/** A watchdog rung that fired (01 §3.3); `successor` is the action it chose. */
export function auditRung(
  db: Db,
  clock: Clock,
  r: { rung: string; subject: string; runGen: number; successor: string; detail?: Record<string, unknown> },
): number {
  return writeAudit(db, clock, {
    actor: "projectd",
    action: `${RUNG_PREFIX}${r.rung}`,
    subject: r.subject,
    runGen: r.runGen,
    detail: { ...r.detail, successor: r.successor },
  });
}

/** An identical repeat of `opId` answered from its stored result (02 §2); no new operation row is written. */
export function auditOpReplay(db: Db, clock: Clock, r: { opId: string; actor: string; runGen?: number }): number {
  return writeAudit(db, clock, {
    actor: r.actor,
    action: OP_REPLAY,
    subject: r.opId,
    opId: r.opId,
    ...(r.runGen === undefined ? {} : { runGen: r.runGen }),
  });
}
