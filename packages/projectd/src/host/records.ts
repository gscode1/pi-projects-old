// 02 §3 launch handshake, Txn 2: the spawned child's identity and containment. Run it in the same event-loop turn as
// `ChildHost.spawn()` resolves, so a projectd crash cannot leave a live child behind a `spawning` row for long.

import type { Clock } from "../clock/index.ts";
import type { Db } from "../store/db.ts";
import type { ChildIdentity } from "./types.ts";

/**
 * Records `pid`, `pgid`, `pid_start`, `os_boot_id`, `containment` and `proc_status='alive'` on the `spawning` run row,
 * plus the scope as a `child_pgids(kind='cgroup')` row (03 §4.3). Returns false when the row is not `spawning`.
 */
export function recordSpawned(db: Db, clock: Clock, runId: string, id: ChildIdentity): boolean {
  return db
    .transaction((): boolean => {
      const changed = db
        .prepare(
          `UPDATE thread_runs SET pid = ?, pgid = ?, pid_start = ?, os_boot_id = ?, containment = ?,
             proc_status = 'alive'
           WHERE id = ? AND proc_status = 'spawning'`,
        )
        .run(id.leaderPid, id.pgid, id.leaderStart, id.osBootId, id.containment, runId).changes;
      if (changed === 0) return false;
      if (id.containment === "scope" && id.scope !== undefined) {
        db.prepare(
          `INSERT INTO child_pgids (thread_run_id, kind, cgroup_path, os_boot_id, status, registered_at)
           VALUES (?, 'cgroup', ?, ?, 'alive', ?)`,
        ).run(runId, id.scope, id.osBootId, clock.wallMs());
      }
      return true;
    })
    .immediate();
}
