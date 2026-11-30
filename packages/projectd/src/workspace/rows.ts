// `workspaces` rows (02 §5, §7; D76) and the `shared` lease. Transaction-body functions: call them inside the
// transaction that makes the change (thread_start, admission, the terminal transition, close).

import { sysScope } from "../ops/operations.ts";
import type { Db } from "../store/db.ts";
import type { WorkspaceKind } from "./types.ts";

export type WorkspaceStatus = "creating" | "active" | "kept" | "superseded" | "removed" | "orphaned";

export interface WorkspaceRow {
  thread_id: string;
  kind: WorkspaceKind;
  path: string;
  branch: string | null;
  base_ref: string | null;
  base_sha: string | null;
  base_dirty: number;
  status: WorkspaceStatus;
  head_sha: string | null;
  snapshot_sha: string | null;
  push_remote: string | null;
  pushed_sha: string | null;
  op_id: string | null;
  removed_at: number | null;
}

export function workspaceRow(db: Db, threadId: string): WorkspaceRow | undefined {
  return db.prepare(`SELECT * FROM workspaces WHERE thread_id = ?`).get(threadId) as WorkspaceRow | undefined;
}

/**
 * The `shared` lease (02 §5, 01 T2): at most one `code` thread of a non-git project holds the project root, from its
 * first admission until its terminal state (waiting states included). The partial unique index
 * `workspace_shared_lease` is the backstop; the lookup here turns a holder into `busy` instead of a constraint error.
 */
export function leaseShared(db: Db, threadId: string, root: string): "granted" | "busy" {
  const holder = db
    .prepare(`SELECT thread_id FROM workspaces WHERE kind = 'shared' AND status IN ('creating', 'active')`)
    .get() as { thread_id: string } | undefined;
  if (holder !== undefined) return holder.thread_id === threadId ? "granted" : "busy";
  // A restarted thread (T26) takes its `kept` row back.
  db.prepare(
    `INSERT INTO workspaces (thread_id, kind, path, status) VALUES (?, 'shared', ?, 'active')
     ON CONFLICT (thread_id) DO UPDATE SET status = 'active' WHERE kind = 'shared'`,
  ).run(threadId, root);
  return "granted";
}

/** The `shared` lease ends with the thread's terminal state: the row becomes `kept` (D76). */
export function releaseShared(db: Db, threadId: string): boolean {
  return (
    db
      .prepare(`UPDATE workspaces SET status = 'kept' WHERE thread_id = ? AND kind = 'shared' AND status = 'active'`)
      .run(threadId).changes === 1
  );
}

/** Terminal threads whose `workspace.retention_days` ran out and whose child is reaped (01 T27, `tm.retention`). */
export function retentionDue(db: Db, nowMs: number, retentionDays: number): string[] {
  const cutoff = nowMs - retentionDays * 86_400_000;
  const rows = db
    .prepare(
      `SELECT t.id FROM threads t
       WHERE t.state IN ('done', 'failed', 'cancelled') AND t.terminal_at IS NOT NULL AND t.terminal_at <= ?
         AND NOT EXISTS (SELECT 1 FROM thread_runs r WHERE r.thread_id = t.id AND r.run_state <> 'ended')
       ORDER BY t.terminal_at, t.seq`,
    )
    .all(cutoff) as { id: string }[];
  return rows.map((r) => r.id);
}

/** D67: the snapshot runs only after `int.reaped`, so nothing writes the tree while it is committed. */
export function hasOpenRun(db: Db, threadId: string): boolean {
  return (
    db.prepare(`SELECT 1 FROM thread_runs WHERE thread_id = ? AND run_state <> 'ended' LIMIT 1`).get(threadId) !==
    undefined
  );
}

/** The newest `worktree_snapshot` result's skipped counts: the cap left uncommitted files out of the deliverable. */
export function snapshotSkipped(db: Db, threadId: string): { files: number; bytes: number } | undefined {
  const snap = db
    .prepare(
      `SELECT result FROM operations WHERE scope = ? AND tool = 'worktree_snapshot' AND status = 'done'
       ORDER BY completed_at DESC, id DESC LIMIT 1`,
    )
    .get(sysScope("worktree_snapshot", threadId)) as { result: string | null } | undefined;
  if (snap?.result == null) return undefined;
  return (JSON.parse(snap.result) as { skipped?: { files: number; bytes: number } }).skipped;
}
