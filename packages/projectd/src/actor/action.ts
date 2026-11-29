// The persisted action slot of a child (01 §3.4, 02 §8 rule 6): `thread_runs.pending_action` holds at most one action,
// claimed by compare-and-set from NULL. The tick enqueues a rung only if the claim succeeds, so a second tick on the
// same condition is a no-op (FS-2). The value is `<kind>` or `<kind>:<detail>`; for `stop_run` the detail is the
// successor, recorded at issue time (ABORT-OWNER, 01 §3.5), so a restarted projectd knows what the stop was for.

import { PpError } from "@pp/protocol";
import type { Clock } from "../clock/index.ts";
import type { Db } from "../store/db.ts";

export const ACTION_KINDS = ["admit", "spawn", "dispatch", "stop_run", "kill", "reap", "checkpoint_steer"] as const;
export type ActionKind = (typeof ACTION_KINDS)[number];

/**
 * What a `stop_run` ends in (01 §3.5). `finalize` and `recover` arrive with M5-3, which also gives `wait` its effect:
 * M5-2's rungs R7 and R8 only request it.
 */
export type StopSuccessor =
  | { kind: "resume"; rung: string; counted: boolean }
  | { kind: "cancel" }
  | { kind: "wait"; state: "ready" | "waiting_operator"; cause: string };

export interface PendingAction {
  kind: ActionKind;
  /** Text after the first colon, or null. */
  detail: string | null;
}

export function encodeAction(kind: ActionKind, detail?: string): string {
  return detail === undefined ? kind : `${kind}:${detail}`;
}

export function encodeSuccessor(s: StopSuccessor): string {
  if (s.kind === "cancel") return "cancel";
  if (s.kind === "wait") return `wait:${s.state}:${s.cause}`;
  return `resume:${s.rung}:${s.counted ? "counted" : "free"}`;
}

export function parseSuccessor(detail: string): StopSuccessor {
  if (detail === "cancel") return { kind: "cancel" };
  const w = /^wait:(ready|waiting_operator):([^:]+)$/.exec(detail);
  if (w !== null) return { kind: "wait", state: w[1] as "ready" | "waiting_operator", cause: w[2] as string };
  const m = /^resume:([^:]+):(counted|free)$/.exec(detail);
  if (m === null) throw new RangeError(`unknown stop_run successor ${detail}`);
  return { kind: "resume", rung: m[1] as string, counted: m[2] === "counted" };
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
