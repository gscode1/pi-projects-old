// The persisted action slot of a child (01 §3.4, 02 §8 rule 6): `thread_runs.pending_action` holds at most one action,
// claimed by compare-and-set from NULL. The tick enqueues a rung only if the claim succeeds, so a second tick on the
// same condition is a no-op (FS-2). The value is `<kind>` or `<kind>:<detail>`; for `stop_run` the detail is the
// successor, recorded at issue time (ABORT-OWNER, 01 §3.5), so a restarted projectd knows what the stop was for.

import { PpError } from "@pp/protocol";
import type { Clock } from "../clock/index.ts";
import type { Db } from "../store/db.ts";

export const ACTION_KINDS = ["admit", "spawn", "dispatch", "stop_run", "kill", "reap", "checkpoint_steer"] as const;
export type ActionKind = (typeof ACTION_KINDS)[number];

/** The states a `wait:<state,cause>` successor commits (T13). */
export const WAIT_STATES = ["ready", "waiting_timer", "waiting_coordinator", "waiting_operator"] as const;
export type WaitState = (typeof WAIT_STATES)[number];

/**
 * What a `stop_run` ends in (01 §3.5, D148). Encoded in `pending_action` as `resume:<rung>:counted|free`, `finalize`,
 * `wait:<state>:<cause>`, `cancel`, `recover`; the rungs of M5-2 request them by these names.
 * - `resume`: the same session continues (in place, or a respawn with `--session`).
 * - `finalize`: the aborted run had an accepted report; its outcome applies (T14).
 * - `wait`: the child ends cleanly and the thread goes to `state` (T13), with a card for `waiting_operator`.
 * - `recover`: the coordinator's (K6); a thread actor refuses it.
 */
export type StopSuccessor =
  | { kind: "resume"; rung: string; counted: boolean }
  | { kind: "finalize" }
  | { kind: "wait"; state: WaitState; cause: string }
  | { kind: "cancel" }
  | { kind: "recover" };

export interface PendingAction {
  kind: ActionKind;
  /** Text after the first colon, or null. */
  detail: string | null;
}

export function encodeAction(kind: ActionKind, detail?: string): string {
  return detail === undefined ? kind : `${kind}:${detail}`;
}

export function encodeSuccessor(s: StopSuccessor): string {
  switch (s.kind) {
    case "resume":
      return `resume:${s.rung}:${s.counted ? "counted" : "free"}`;
    case "wait":
      return `wait:${s.state}:${s.cause}`;
    default:
      return s.kind;
  }
}

export function parseSuccessor(detail: string): StopSuccessor {
  if (detail === "cancel" || detail === "finalize" || detail === "recover") return { kind: detail };
  const r = /^resume:([^:]+):(counted|free)$/.exec(detail);
  if (r !== null) return { kind: "resume", rung: r[1] as string, counted: r[2] === "counted" };
  const w = /^wait:([a-z_]+):([a-z_0-9]+)$/.exec(detail);
  if (w !== null && (WAIT_STATES as readonly string[]).includes(w[1] as string)) {
    return { kind: "wait", state: w[1] as WaitState, cause: w[2] as string };
  }
  throw new RangeError(`unknown stop_run successor ${detail}`);
}

export function parseAction(value: string): PendingAction {
  const i = value.indexOf(":");
  const kind = i < 0 ? value : value.slice(0, i);
  if (!(ACTION_KINDS as readonly string[]).includes(kind)) throw new RangeError(`unknown pending_action ${value}`);
  return { kind: kind as ActionKind, detail: i < 0 ? null : value.slice(i + 1) };
}

export function readAction(db: Db, runId: string): PendingAction | null {
  const r = db.prepare("SELECT pending_action FROM thread_runs WHERE id = ?").get(runId) as
    { pending_action: string | null } | undefined;
  return r?.pending_action == null ? null : parseAction(r.pending_action);
}

/** CAS NULL → action on an open run. False when another action holds the child (or the run ended): a no-op. */
export function tryClaimAction(db: Db, clock: Clock, runId: string, kind: ActionKind, detail?: string): boolean {
  return (
    db
      .prepare(
        `UPDATE thread_runs SET pending_action = ?, action_since = ?
         WHERE id = ? AND pending_action IS NULL AND run_state <> 'ended'`,
      )
      .run(encodeAction(kind, detail), clock.wallMs(), runId).changes === 1
  );
}

/** Like `tryClaimAction`, for a caller whose decision cannot stand without the claim: the transaction rolls back. */
export function claimAction(db: Db, clock: Clock, runId: string, kind: ActionKind, detail?: string): void {
  if (!tryClaimAction(db, clock, runId, kind, detail)) {
    const held = readAction(db, runId);
    throw new PpError(
      "E_STATE",
      `child run ${runId} cannot take ${kind}: ${held === null ? "ended" : `${held.kind} pending`}`,
    );
  }
}

/** ABORT-OWNER (D71): a cancel replaces the successor of a pending `stop_run` and keeps the child. */
export function swapToCancel(db: Db, runId: string): boolean {
  return (
    db
      .prepare(
        `UPDATE thread_runs SET pending_action = 'stop_run:cancel'
         WHERE id = ? AND pending_action LIKE 'stop_run:%' AND pending_action <> 'stop_run:cancel'`,
      )
      .run(runId).changes === 1
  );
}

export function clearAction(db: Db, runId: string): void {
  db.prepare("UPDATE thread_runs SET pending_action = NULL, action_since = NULL WHERE id = ?").run(runId);
}
