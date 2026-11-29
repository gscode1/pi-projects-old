// The remaining startup steps of 02 §4 that touch no child: the outbox reconciler (step 6, last row), the sweeps of
// step 7 and the deferral of step 8. Each is a plain function over the store so a T1 test can drive it.

import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { writeAudit } from "../audit/audit.ts";
import type { Clock } from "../clock/index.ts";
import type { Db } from "../store/db.ts";
import type { Txns } from "../store/txn.ts";

const DAY_MS = 86_400_000;
/** 02 §4 step 8: a wait expiry or reminder that came due while projectd was down is not fired at once. */
export const DEFER_MS = 5 * 60_000;
/** 02 §4 step 7: the agent dir of a failed thread's run is kept for a post-mortem. */
export const FAILED_AGENT_KEEP_MS = 7 * DAY_MS;

/**
 * Step 6, "push (outbox `sending`)": a send in flight when projectd died either goes out again (an idempotent row:
 * back to `pending`) or is `uncertain` (the receiver may have it). There is no send loop before M9-1, so in M5 this
 * only holds the rule for the rows that loop will write.
 */
export function reconcileOutbox(txns: Txns, clock: Clock): { requeued: number; uncertain: number } {
  return txns.tx("push_send", (tx) => {
    const requeued = tx
      .prepare("UPDATE outbox SET status = 'pending', next_attempt_at = ? WHERE status = 'sending' AND idempotent = 1")
      .run(clock.wallMs()).changes;
    const uncertain = tx
      .prepare(
        `UPDATE outbox SET status = 'uncertain', last_error = 'interrupted by a projectd restart'
         WHERE status = 'sending' AND idempotent = 0`,
      )
      .run().changes;
    if (requeued + uncertain > 0) {
      writeAudit(tx, clock, { actor: "projectd", action: "outbox_reconciled", detail: { requeued, uncertain } });
    }
    return { requeued, uncertain };
  });
}

/**
 * Step 8: wait expiries (`threads.wait_expires_at`) and card reminders (`decisions.next_reminder_at`) already due
 * move to `now + 5 min`, so an operator who was away is not hit by a burst of expiries the moment projectd returns.
 * Due `wake_me` timers are not touched: the first tick fires each once, coalesced per owner (`fireDueTimers`).
 */
export function deferDueExpiries(txns: Txns, clock: Clock): { waits: number; reminders: number } {
  return txns.tx("satisfy", (tx) => {
    const now = clock.wallMs();
    const at = now + DEFER_MS;
    const waits = tx
      .prepare(
        "UPDATE threads SET wait_expires_at = ? WHERE state = 'waiting_coordinator' AND wait_expires_at IS NOT NULL AND wait_expires_at <= ?",
      )
      .run(at, now).changes;
    const reminders = tx
      .prepare(
        "UPDATE decisions SET next_reminder_at = ? WHERE status = 'open' AND next_reminder_at IS NOT NULL AND next_reminder_at <= ?",
      )
      .run(at, now).changes;
    if (waits + reminders > 0) {
      writeAudit(tx, clock, {
        actor: "projectd",
        action: "expiries_deferred",
        detail: { waits, reminders, until: at },
      });
    }
    return { waits, reminders };
  });
}

/**
 * Step 7, agent dirs: `agents/<run id>/` of a run that ended with its process gone is removed (it only holds the
 * per-child `auth.json` link, settings and pi's scratch; the session file lives in `sessions/`). A failed thread's
 * dirs stay 7 days. Runs that are not `ended`, or ended `stale` or `unkillable`, keep theirs.
 */
export function sweepAgentDirs(db: Db, clock: Clock, agentsDir: string): number {
  let names: string[];
  try {
    names = readdirSync(agentsDir);
  } catch {
    return 0;
  }
  const row = db.prepare(
    `SELECT r.run_state, r.proc_status, r.ended_at, t.state AS thread_state
     FROM thread_runs r LEFT JOIN threads t ON t.id = r.thread_id WHERE r.id = ?`,
  );
  const now = clock.wallMs();
  let removed = 0;
  for (const name of names) {
    const r = row.get(name) as
      { run_state: string; proc_status: string; ended_at: number | null; thread_state: string | null } | undefined;
    if (r === undefined || r.run_state !== "ended") continue;
    if (!["reaped", "never_started", "exited"].includes(r.proc_status)) continue;
    if (r.thread_state === "failed" && now - (r.ended_at ?? now) < FAILED_AGENT_KEEP_MS) continue;
    rmSync(join(agentsDir, name), { recursive: true, force: true });
    removed++;
  }
  return removed;
}

/**
 * Step 7, worktree dirs: a directory under `worktrees/<project>/` that no `workspaces` row names is audited
 * `worktree_orphaned` once and left in place (`pp doctor` lists it; projectd never deletes a work tree it did not
 * record, D68).
 */
export function auditOrphanWorktrees(db: Db, clock: Clock, worktreesDir: string): string[] {
  if (!existsSync(worktreesDir)) return [];
  const known = new Set(
    (
      db.prepare("SELECT path FROM workspaces WHERE kind = 'worktree' AND status <> 'removed'").all() as {
        path: string;
      }[]
    ).map((r) => r.path),
  );
  const seen = db.prepare("SELECT 1 FROM audit WHERE action = 'worktree_orphaned' AND subject = ?");
  const orphans: string[] = [];
  for (const name of readdirSync(worktreesDir)) {
    const path = join(worktreesDir, name);
    if (known.has(path)) continue;
    orphans.push(path);
    if (seen.get(path) === undefined) {
      writeAudit(db, clock, { actor: "projectd", action: "worktree_orphaned", subject: path });
    }
  }
  return orphans;
}
