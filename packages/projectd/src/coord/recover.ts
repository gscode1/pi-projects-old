// Startup for the coordinator (02 §4 steps 4, 5 and 9, coordinator part): children are never re-adopted (D29), so a
// coordinator run the previous projectd left open is killed by identity and ended, its open dispatches are settled
// as `restart` (unacked events queued again, nothing counted, D61), and the coordinator starts `down`: the next
// deliverable event rotates it (K1). Thread runs are M5's (startup reconciliation).

import { writeAudit } from "../audit/audit.ts";
import type { Clock } from "../clock/index.ts";
import type { ChildHost, ChildIdentity, Containment } from "../host/types.ts";
import type { IdGen } from "../ids.ts";
import { settleDispatch } from "../inbox/settle.ts";
import type { Db } from "../store/db.ts";
import { openIndexDb } from "../store/db.ts";
import type { Txns } from "../store/txn.ts";
import { auditStateChange } from "../trace/schema.ts";

interface OpenRun {
  id: string;
  pid: number | null;
  pgid: number | null;
  pid_start: number | null;
  os_boot_id: string | null;
  containment: Containment | null;
}

export interface RecoverDeps {
  db: Db;
  txns: Txns;
  clock: Clock;
  ids: IdGen;
  host: ChildHost;
  deadAfterAttempts: number;
  graceMs: number;
  reapMs: number;
}

export async function recoverCoordinator(d: RecoverDeps): Promise<void> {
  const open = d.db
    .prepare(
      `SELECT id, pid, pgid, pid_start, os_boot_id, containment FROM thread_runs
       WHERE role = 'coordinator' AND run_state <> 'ended'`,
    )
    .all() as OpenRun[];
  for (const r of open) {
    let confirmed = true;
    if (r.pid !== null && r.pgid !== null && r.pid_start !== null && r.os_boot_id !== null) {
      // The identity check of 03 §4.1 runs inside the host: a reused pid or another boot is never signalled.
      const id: ChildIdentity = {
        pgid: r.pgid,
        leaderPid: r.pid,
        leaderStart: r.pid_start,
        osBootId: r.os_boot_id,
        containment: r.containment ?? "pgid_only",
      };
      await d.host.killTree(id, [], { graceMs: d.graceMs });
      confirmed = (await d.host.reap(id, [], { timeoutMs: d.reapMs })).confirmed;
    }
    d.txns.tx("reap", (db) => {
      db.prepare(
        `UPDATE thread_runs SET run_state = 'ended', pending_action = NULL, end_cause = 'projectd_restart', ended_at = ?,
           proc_status = CASE WHEN pid IS NULL THEN 'never_started' WHEN ? THEN 'reaped' ELSE 'stale' END
         WHERE id = ?`,
      ).run(d.clock.wallMs(), confirmed ? 1 : 0, r.id);
      auditStateChange(db, d.clock, {
        machine: "run",
        subject: r.id,
        from: "open",
        to: "ended",
        cause: "projectd_restart",
      });
    });
  }
  d.txns.tx("run_end", (db) => {
    const ctx = { db, clock: d.clock, ids: d.ids };
    const dispatches = db
      .prepare("SELECT id FROM dispatches WHERE owner = 'coordinator' AND settled_at IS NULL ORDER BY started_at, id")
      .all() as { id: string }[];
    for (const x of dispatches) {
      settleDispatch(ctx, { dispatchId: x.id, cause: "restart", deadAfterAttempts: d.deadAfterAttempts });
    }
    const st = db.prepare("SELECT coord_state FROM project WHERE id = 1").get() as { coord_state: string } | undefined;
    if (st !== undefined && st.coord_state !== "down") {
      db.prepare("UPDATE project SET coord_state = 'down', coord_miss_streak = 0 WHERE id = 1").run();
      auditStateChange(db, d.clock, {
        machine: "coordinator",
        subject: "coordinator",
        from: st.coord_state,
        to: "down",
        cause: "projectd_restart",
      });
    }
  });
}

/**
 * The `project` row (02 §7, exactly one) from the `index.db` registry that `pp init` writes (02 §6.1), on the first
 * start of a registered project. Returns false when the project is not registered: projectd then runs without a
 * coordinator (the operator socket still answers `status`).
 */
export function ensureProjectRow(db: Db, indexDb: string, projectId: string, clock: Clock): boolean {
  if (db.prepare("SELECT 1 FROM project WHERE id = 1").get() !== undefined) return true;
  let reg: { root: string; vcs: string } | undefined;
  try {
    const index = openIndexDb(indexDb, clock);
    try {
      reg = index.prepare("SELECT root, vcs FROM projects WHERE id = ?").get(projectId) as typeof reg;
    } finally {
      index.close();
    }
  } catch {
    return false;
  }
  if (reg === undefined) return false;
  const row = reg;
  db.transaction(() => {
    db.prepare("INSERT INTO project (id, root, vcs) VALUES (1, ?, ?)").run(row.root, row.vcs);
    writeAudit(db, clock, {
      actor: "projectd",
      action: "project_row",
      detail: { project_id: projectId, root: row.root },
    });
  }).immediate();
  return true;
}
