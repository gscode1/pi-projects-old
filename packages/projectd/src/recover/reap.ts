// Startup reap of one child run (02 §3 "Reap rule", §4 step 4; 03 §4.1; D40, D70). The previous projectd's agent
// streams died with it, so children are never re-adopted: each recorded group is signalled only when its identity
// still holds (same boot, leader alive at the recorded start), and a group projectd cannot prove is its own is left
// alone and recorded `stale`, never `unkillable`. Only a group that survived our own SIGKILL is `unkillable`.

import type { ChildHost, ChildIdentity, Containment, OrphanChild, ShellGroup, SignalOutcome } from "../host/types.ts";
import type { Db } from "../store/db.ts";

/** The recorded identity of a run (`thread_runs` + its `child_pgids` rows). */
export interface RunRecord {
  id: string;
  pid: number | null;
  pgid: number | null;
  pid_start: number | null;
  os_boot_id: string | null;
  containment: Containment | null;
}

export interface ShellRecord {
  rowId: number;
  group: ShellGroup;
}

/** What the reap decided for one `alive` shell row. */
export type ShellVerdict = "reaped" | "exited" | "stale" | "unkillable";

export type ReapVerdict =
  /** Every recorded group is empty and the leader is gone (confirmed reap, 02 §3). */
  | "reaped"
  /** The identity could not be proven (another boot, a reused pid, a leaderless group): nothing was signalled. */
  | "stale"
  /** A group survived SIGKILL for the whole confirm window: the run keeps its slot (D40). */
  | "unkillable"
  /** The run never got an identity and no orphan matched (02 §3 "Crash between 2 and 3"). */
  | "never_started";

export interface RunReap {
  verdict: ReapVerdict;
  shells: Map<number, ShellVerdict>;
  /** Groups still non-empty after SIGKILL (for the operator notice). */
  survivors: number[];
}

export interface ReapOptions {
  graceMs: number;
  /** How long a group may stay non-empty after SIGKILL before the run is `unkillable` (`stop.unkillable_after`). */
  confirmMs: number;
  /** A `pi` process of this run found by the Linux orphan scan (03 §1.1), for a row that never recorded an identity. */
  orphan?: OrphanChild | undefined;
  /**
   * The run was already `unkillable` at an earlier start: its leaderless group is ours by record, so while it is
   * non-empty the run stays `unkillable` (D40) instead of becoming `stale`; only `pp run forget` releases it.
   */
  wasUnkillable?: boolean;
}

export function identityOf(r: RunRecord, scope: string | undefined): ChildIdentity | undefined {
  if (r.pid === null || r.pgid === null || r.pid_start === null || r.os_boot_id === null) return undefined;
  const id: ChildIdentity = {
    pgid: r.pgid,
    leaderPid: r.pid,
    leaderStart: r.pid_start,
    osBootId: r.os_boot_id,
    containment: r.containment ?? "pgid_only",
  };
  if (scope !== undefined) id.scope = scope;
  return id;
}

/** The run's `alive` shell rows and its cgroup scope name, as `ChildHost` takes them. */
export function loadGroups(db: Db, runId: string): { shells: ShellRecord[]; scope: string | undefined } {
  const rows = db
    .prepare(
      `SELECT id, kind, pgid, leader_pid, leader_start, cgroup_path, os_boot_id FROM child_pgids
       WHERE thread_run_id = ? AND status = 'alive' ORDER BY id`,
    )
    .all(runId) as {
    id: number;
    kind: "shell" | "cgroup";
    pgid: number | null;
    leader_pid: number | null;
    leader_start: number | null;
    cgroup_path: string | null;
    os_boot_id: string;
  }[];
  const shells: ShellRecord[] = [];
  let scope: string | undefined;
  for (const r of rows) {
    if (r.kind === "cgroup") scope = r.cgroup_path ?? undefined;
    else if (r.pgid !== null && r.leader_pid !== null && r.leader_start !== null) {
      // No `lastSeenAt`: a leaderless group of an earlier daemon boot is historical and is never signalled (D70).
      shells.push({
        rowId: r.id,
        group: { pgid: r.pgid, leaderPid: r.leader_pid, leaderStart: r.leader_start, osBootId: r.os_boot_id },
      });
    }
  }
  return { shells, scope };
}

const PROVEN: readonly SignalOutcome[] = ["sent", "gone"];

/**
 * TERM → grace → KILL → confirm (D38), restricted to what the identity checks prove. The first TERM doubles as the
 * identity probe: `ChildHost.signal` answers `identity_mismatch` or `unverifiable` without signalling anything.
 */
export async function reapRun(
  host: ChildHost,
  r: RunRecord,
  shells: readonly ShellRecord[],
  scope: string | undefined,
  o: ReapOptions,
): Promise<RunReap> {
  const id = identityOf(r, scope) ?? o.orphan?.identity;
  const out: RunReap = { verdict: "never_started", shells: new Map(), survivors: [] };
  if (id === undefined) {
    for (const s of shells) out.shells.set(s.rowId, "stale");
    return out;
  }
  const leader = await host.signal(id, "SIGTERM", { kind: "leader" });
  const ours: ShellRecord[] = [];
  for (const s of shells) {
    const res = await host.signal(id, "SIGTERM", { kind: "shell", group: s.group });
    if (res === "sent") ours.push(s);
    else out.shells.set(s.rowId, res === "gone" ? "exited" : "stale");
  }
  if (!PROVEN.includes(leader)) {
    // The pid or the boot is not ours: the pi group is not touched. Shell groups that proved themselves were TERMed
    // above and are KILLed here; the pi group is never part of this reap.
    for (const s of ours) out.shells.set(s.rowId, "stale");
    out.verdict = "stale";
    return out;
  }
  const groups = ours.map((s) => s.group);
  if (leader === "gone" && groups.length === 0) {
    // Nothing of ours to wait for: an empty pi group is a confirmed reap, a non-empty one is leaderless (historical).
    const now = await host.reap(id, groups, { timeoutMs: 0 });
    out.verdict = now.confirmed ? "reaped" : o.wasUnkillable === true ? "unkillable" : "stale";
    out.survivors = now.survivors;
    return out;
  }
  await host.killTree(id, groups, { graceMs: o.graceMs });
  const reap = await host.reap(id, groups, { timeoutMs: o.confirmMs });
  if (!reap.confirmed) {
    out.survivors = reap.survivors;
    for (const s of ours) out.shells.set(s.rowId, reap.survivors.includes(s.group.pgid) ? "unkillable" : "reaped");
    // A pi group that is non-empty with its leader gone is a leaderless group: historical, left alone (03 §4.1).
    const leaderless = leader === "gone" && o.wasUnkillable !== true && reap.survivors.every((g) => g === id.pgid);
    out.verdict = leaderless ? "stale" : "unkillable";
    return out;
  }
  for (const s of ours) out.shells.set(s.rowId, "reaped");
  out.verdict = "reaped";
  return out;
}
