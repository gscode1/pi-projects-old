// The one writer of `threads.state` and of a thread's `thread_runs.run_state` (01 §1.1-§1.3, 02 §7): each write is
// checked against the transition table, compares-and-sets on the state it read, and leaves its `state.thread` /
// `state.run` audit row in the caller's transaction. Other lanes (thread tools, outcomes, cards, workspaces) change a
// thread's state only through `transitionThread`.

import { CONFIG_KEYS, parseDuration, PpError } from "@pp/protocol";
import type { Clock } from "../clock/index.ts";
import type { Db } from "../store/db.ts";
import { markAdmissible } from "../store/txn.ts";
import { auditStateChange } from "../trace/schema.ts";
import {
  isThreadState,
  type RunState,
  TERMINAL_STATES,
  type ThreadState,
  type TransitionId,
  transitionError,
} from "./machine.ts";

export interface ThreadRow {
  id: string;
  seq: number;
  type: "readonly" | "code";
  model: string | null;
  state: ThreadState;
  state_cause: string | null;
  run_gen: number;
  restarts_used: number;
  cap_raises: number;
  current_run_id: string | null;
  ready_at: number | null;
  created_at: number;
}

export function getThread(db: Db, threadId: string): ThreadRow | undefined {
  return db
    .prepare(
      `SELECT id, seq, type, model, state, state_cause, run_gen, restarts_used, cap_raises, current_run_id, ready_at,
         created_at FROM threads WHERE id = ?`,
    )
    .get(threadId) as ThreadRow | undefined;
}

export interface Transition {
  threadId: string;
  row: TransitionId;
  to: ThreadState;
  /** `threads.state_cause`, shown as `state(cause)`; null clears it. */
  cause?: string | null;
  /** `ready_at` for a `ready` entry (FIFO order, a future value is a wait, D64); defaults to now. */
  readyAt?: number;
  /** `waits.coordinator_expiry` (live); the protocol default when omitted. Used by a `waiting_coordinator` entry. */
  coordinatorExpiryMs?: number;
}

const DEFAULT_COORDINATOR_EXPIRY_MS = parseDuration(String(CONFIG_KEYS["waits.coordinator_expiry"]?.default));

/**
 * `threads.wait_expires_at` for a `waiting_coordinator` entry: cleared, so the K3 dispatch that delivers the entry's
 * hint starts the 30 min (D108); under a project fault no digest is delivered, so it starts at entry instead (D72).
 * In `degraded` mode it is due at once (D22, D229). While `capped` nothing is dispatched and the wait has no expiry:
 * the operator was told and raises the cap (D294).
 */
function entryWaitExpiry(db: Db, now: number, t: Transition): number | null {
  const p = db.prepare("SELECT fault_class, coord_mode FROM project WHERE id = 1").get() as
    { fault_class: string | null; coord_mode: string } | undefined;
  // `degraded` (D22): no coordinator can take the wait, so T18 makes the card on the next tick.
  if (p?.coord_mode === "degraded") return now;
  if (p === undefined || p.fault_class === null) return null;
  return now + (t.coordinatorExpiryMs ?? DEFAULT_COORDINATOR_EXPIRY_MS);
}

/**
 * Applies one transition row inside the caller's transaction; throws `E_STATE` when the row does not apply to the
 * thread's current state or cannot lead to `to`, and `E_NOT_FOUND` for an unknown thread. Returns the state it left.
 * A row that keeps the state (T3, T7, T31, …) writes only a changed cause and no audit row.
 */
export function transitionThread(db: Db, clock: Clock, t: Transition): ThreadState {
  const cur = db.prepare("SELECT state, state_cause, run_gen FROM threads WHERE id = ?").get(t.threadId) as
    { state: string; state_cause: string | null; run_gen: number } | undefined;
  if (cur === undefined) throw new PpError("E_NOT_FOUND", `no thread ${t.threadId}`);
  if (!isThreadState(cur.state)) throw new RangeError(`thread ${t.threadId} has an unknown state ${cur.state}`);
  const from = cur.state;
  const err = transitionError(t.row, from, t.to);
  if (err !== null) throw new PpError("E_STATE", `thread ${t.threadId}: ${err}`, { state: from, row: t.row });
  const cause = t.cause === undefined ? null : t.cause;
  const now = clock.wallMs();
  if (from === t.to) {
    if (cause !== cur.state_cause) {
      db.prepare("UPDATE threads SET state_cause = ?, cause_first_at = coalesce(?, cause_first_at) WHERE id = ?").run(
        cause,
        cause === null ? null : now,
        t.threadId,
      );
    }
    return from;
  }
  const changed = db
    .prepare(
      `UPDATE threads SET state = ?, state_cause = ?, state_since = ?,
         cause_first_at = CASE WHEN ? IS NULL OR state_cause IS ? THEN cause_first_at ELSE ? END,
         ready_at = CASE WHEN ? = 'ready' THEN ? ELSE ready_at END,
         terminal_at = CASE WHEN ? THEN ? ELSE terminal_at END,
         closed_at = CASE WHEN ? = 'closed' THEN ? ELSE closed_at END,
         wait_expires_at = CASE WHEN ? = 'waiting_coordinator' THEN ? ELSE wait_expires_at END,
         revision = revision + 1
       WHERE id = ? AND state = ?`,
    )
    .run(
      t.to,
      cause,
      now,
      cause,
      cause,
      now,
      t.to,
      t.readyAt ?? now,
      TERMINAL_STATES.includes(t.to) && t.to !== "closed" ? 1 : 0,
      now,
      t.to,
      now,
      t.to,
      t.to === "waiting_coordinator" ? entryWaitExpiry(db, now, t) : null,
      t.threadId,
      from,
    ).changes;
  // The read and the write share the transaction, so only a caller outside one can lose this race.
  if (changed !== 1) throw new PpError("E_STATE", `thread ${t.threadId} left ${from} concurrently`);
  if (t.to === "ready" || t.to === "queued") markAdmissible(db);
  auditStateChange(db, clock, {
    machine: "thread",
    subject: t.threadId,
    from,
    to: t.to,
    cause: cause === null ? t.row : `${t.row}:${cause}`,
    runGen: cur.run_gen,
  });
  return from;
}

/**
 * Names why a `queued`/`ready` thread is still waiting (`queued(workspace_busy)`, 01 T2): a cause annotation on the
 * same state, not a transition, so it writes no audit row. A thread in any other state is left alone.
 */
export function setWaitCause(db: Db, clock: Clock, threadId: string, cause: string | null): void {
  db.prepare(
    `UPDATE threads SET state_cause = ?, cause_first_at = coalesce(?, cause_first_at)
     WHERE id = ? AND state IN ('queued', 'ready') AND state_cause IS NOT ?`,
  ).run(cause, cause === null ? null : clock.wallMs(), threadId, cause);
}

/** `thread_runs.run_state` with its `state.run` audit; `from` names the state it must be in (null: any). */
export function setRunState(
  db: Db,
  clock: Clock,
  runId: string,
  from: RunState | readonly RunState[] | null,
  to: RunState,
  cause: string,
): boolean {
  const cur = db.prepare("SELECT run_state FROM thread_runs WHERE id = ?").get(runId) as
    { run_state: RunState } | undefined;
  if (cur === undefined || cur.run_state === to) return false;
  const allowed = from === null ? null : typeof from === "string" ? [from] : from;
  if (allowed !== null && !allowed.includes(cur.run_state)) return false;
  db.prepare("UPDATE thread_runs SET run_state = ? WHERE id = ?").run(to, runId);
  auditStateChange(db, clock, { machine: "run", subject: runId, from: cur.run_state, to, cause });
  return true;
}
