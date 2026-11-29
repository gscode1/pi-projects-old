// The operator-socket ancestry check (03 §3.3, P33) [best effort, honest clients only]: `pp` sends its own pid in
// `hello`; a pid that descends from a live child, or sits in one of a child's shell groups, may not use the gated
// methods (04 §3 "Gate"). A hostile process can lie about its pid; a confused agent running `pp` from bash cannot.

import type { Db } from "../store/db.ts";
import type { ProcessTable } from "../os/proc.ts";

export interface LiveChildren {
  /** Leader pids of child runs that are not `ended` (coordinator and threads). */
  pids: ReadonlySet<number>;
  /** Process groups of those children and of their registered live shells (`child_pgids`, kind `shell`). */
  pgids: ReadonlySet<number>;
  /** Shell pgids alone: shells are session leaders, so their pgid is also the sid of everything inside. */
  shellPgids: ReadonlySet<number>;
}

export type AncestryResult =
  | { ok: true }
  | { ok: false; reason: "no_such_pid" | "child_descendant" | "child_group" | "shell_session"; pid: number };

/** A walk deeper than this is a loop in a broken table, never a real tree. */
const MAX_DEPTH = 512;

/**
 * Walks `ppid` up from `pid` to pid 1 (or the first pid that is gone). Fails when the start pid does not exist on
 * this host (D41 deferred), when its sid is a registered shell pgid, or when the walk meets a live child's pid or a
 * process in a child's or shell's group. The group test also covers macOS, where `ps` reports no sid (ADR 0001 S17).
 */
export function checkAncestry(pid: number, procs: ProcessTable, live: LiveChildren): AncestryResult {
  const start = procs.get(pid);
  if (start === undefined) return { ok: false, reason: "no_such_pid", pid };
  if (start.sid !== undefined && live.shellPgids.has(start.sid)) return { ok: false, reason: "shell_session", pid };
  let cur = start;
  for (let depth = 0; depth < MAX_DEPTH; depth++) {
    if (live.pids.has(cur.pid)) return { ok: false, reason: "child_descendant", pid };
    if (live.pgids.has(cur.pgid)) return { ok: false, reason: "child_group", pid };
    if (cur.ppid <= 1 || cur.ppid === cur.pid) return { ok: true };
    const next = procs.get(cur.ppid);
    if (next === undefined) return { ok: true };
    cur = next;
  }
  return { ok: true };
}

/** The live children of 02 `thread_runs` / `child_pgids`, read on each `hello`. */
export function liveChildren(db: Db): LiveChildren {
  const runs = db
    .prepare(
      `SELECT pid, pgid FROM thread_runs
       WHERE run_state <> 'ended' AND proc_status IN ('spawning','alive') AND pid IS NOT NULL`,
    )
    .all() as { pid: number; pgid: number | null }[];
  const shells = db
    .prepare(
      `SELECT pgid FROM child_pgids
       WHERE kind = 'shell' AND status IN ('alive','unkillable') AND pgid IS NOT NULL`,
    )
    .all() as { pgid: number }[];
  const pids = new Set(runs.map((r) => r.pid));
  const shellPgids = new Set(shells.map((s) => s.pgid));
  const pgids = new Set<number>(shellPgids);
  for (const r of runs) if (r.pgid !== null) pgids.add(r.pgid);
  return { pids, pgids, shellPgids };
}
