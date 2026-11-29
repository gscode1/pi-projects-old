// Startup for the coordinator (02 §4 steps 4, 5 and 9, coordinator part): children are never re-adopted (D29), so a
// coordinator run the previous projectd left open is killed by identity and ended, its open dispatches are settled
// as `restart` (unacked events queued again, nothing counted, D61), and the coordinator starts `down`: the next
// deliverable event rotates it (K1). Thread runs are `recover/threads.ts`; both reap through `recover/reap.ts`.

import { writeAudit } from "../audit/audit.ts";
import type { Clock } from "../clock/index.ts";
import type { ChildHost, OrphanChild } from "../host/types.ts";
import type { IdGen } from "../ids.ts";
import { postOperator } from "../inbox/posts.ts";
import { settleDispatch } from "../inbox/settle.ts";
import { loadGroups, reapRun, type RunRecord } from "../recover/reap.ts";
import type { Db } from "../store/db.ts";
import { openIndexDb } from "../store/db.ts";
import type { Txns } from "../store/txn.ts";
import { auditStateChange } from "../trace/schema.ts";

export interface RecoverDeps {
  db: Db;
  txns: Txns;
  clock: Clock;
  ids: IdGen;
  host: ChildHost;
  deadAfterAttempts: number;
  graceMs: number;
  reapMs: number;
  /** `stop.unkillable_after`: threads wait this long for a confirmed reap before a run is `unkillable` (D40). */
  confirmMs?: number;
  /** `<state dir>/agents`, for the orphan scan of a `spawning` row (Linux). */
  agentsDir?: string;
  push?: () => boolean;
  onOutbound?: () => void;
}

export async function recoverCoordinator(d: RecoverDeps): Promise<void> {
  const open = d.db
    .prepare(
      `SELECT id, pid, pgid, pid_start, os_boot_id, containment FROM thread_runs
       WHERE role = 'coordinator' AND run_state <> 'ended'`,
    )
    .all() as RunRecord[];
  const orphans =
    d.agentsDir !== undefined && open.some((r) => r.pid === null)
      ? new Map((await d.host.scanOrphans(d.agentsDir)).map((o) => [o.runId, o]))
      : new Map<string, OrphanChild>();
  for (const r of open) {
    // The identity check of 03 §4.1 runs inside the host: a reused pid or another boot is never signalled.
    const { shells, scope } = loadGroups(d.db, r.id);
    const reap = await reapRun(d.host, r, shells, scope, {
      graceMs: d.graceMs,
      confirmMs: d.reapMs,
      orphan: orphans.get(r.id),
    });
    d.txns.tx("reap", (db) => {
      db.prepare(
        `UPDATE thread_runs SET run_state = 'ended', pending_action = NULL, action_since = NULL, end_cause = 'projectd_restart', ended_at = ?,
           proc_status = ? WHERE id = ?`,
      ).run(d.clock.wallMs(), reap.verdict, r.id);
      for (const [rowId, v] of reap.shells) {
        db.prepare("UPDATE child_pgids SET status = ?, ended_at = ? WHERE id = ? AND status = 'alive'").run(
          v,
          d.clock.wallMs(),
          rowId,
        );
      }
      auditStateChange(db, d.clock, {
        machine: "run",
        subject: r.id,
        from: "open",
        to: "ended",
        cause: "projectd_restart",
      });
      if (reap.verdict === "unkillable") {
        // The coordinator holds no slot and a new run needs this one ended (as in `CoordinatorActor`), but it is
        // still said once (D40).
        postOperator(
          {
            db,
            clock: d.clock,
            ids: d.ids,
            ...(d.push === undefined ? {} : { push: d.push() }),
            ...(d.onOutbound === undefined ? {} : { onOutbound: d.onOutbound }),
          },
          {
            kind: "notice",
            text: `The coordinator's process (pgid ${r.pgid ?? "?"}) survived SIGKILL after the restart. See \`pp doctor\`.`,
          },
        );
      }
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
