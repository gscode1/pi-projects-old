// How a run's shell rows (`child_pgids`, kind `shell`) end after `killTree` + `reap` (D70, 03 §4.1, 02 §3): a group the
// kill signalled is `reaped` (or `unkillable` when it survived SIGKILL); a leaderless group that failed the proofs was
// never signalled and its row ends `exited` with audit `pgid_reused` (not `unkillable`, no slot held); one whose members
// could not be enumerated is `stale` and the operator is told that projectd cannot prove it.

import { writeAudit } from "../audit/audit.ts";
import type { Clock } from "../clock/index.ts";
import { signalled } from "../host/outcomes.ts";
import type { ReapResult, SignalOutcome } from "../host/types.ts";
import type { Db } from "../store/db.ts";

interface Row {
  id: number;
  pgid: number;
  last_seen_at: number | null;
}

/** The `alive` shell groups the reap may wait for: the ones `killTree` signalled (or found gone). */
export function reapable<T extends { pgid: number }>(
  shells: readonly T[],
  outcomes: ReadonlyMap<number, SignalOutcome>,
): T[] {
  return shells.filter((g) => signalled(outcomes.get(g.pgid)));
}

/** Ends every `alive` shell row of the run; returns the operator notices (a `stale` group, an `unkillable` one). */
export function settleShellRows(
  db: Db,
  clock: Clock,
  runId: string,
  outcomes: ReadonlyMap<number, SignalOutcome>,
  reap: ReapResult,
): string[] {
  const now = clock.wallMs();
  const notices: string[] = [];
  const rows = db
    .prepare(
      "SELECT id, pgid, last_seen_at FROM child_pgids WHERE thread_run_id = ? AND kind = 'shell' AND status = 'alive'",
    )
    .all(runId) as Row[];
  const end = db.prepare("UPDATE child_pgids SET status = ?, ended_at = ? WHERE id = ?");
  for (const r of rows) {
    const o = outcomes.get(r.pgid);
    if (o === "identity_mismatch") {
      end.run("exited", now, r.id);
      writeAudit(db, clock, {
        actor: "projectd",
        action: "pgid_reused",
        subject: runId,
        detail: { pgid: r.pgid, kind: "shell", last_seen_at: r.last_seen_at },
      });
    } else if (o === "unverifiable") {
      end.run("stale", now, r.id);
      writeAudit(db, clock, {
        actor: "projectd",
        action: "stale_pgid",
        subject: runId,
        detail: { pgid: r.pgid, kind: "shell" },
      });
      notices.push(`shell group ${r.pgid} was not signalled: projectd cannot prove it is still its own.`);
    } else if (reap.survivors.includes(r.pgid)) {
      end.run("unkillable", now, r.id);
    } else {
      end.run("reaped", now, r.id);
    }
  }
  return notices;
}
