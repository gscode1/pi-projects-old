// run_gen fencing (01 §3.4, 02 §8 rule 7): every event and action write for a run is stamped with the run_gen of its
// dispatch, and a write whose run_gen is no longer the owner's current one is a fenced no-op that leaves an audit row.
// SQLite has one writer, so the check inside the writer's own transaction is the `WHERE run_gen = ?` of the rule.

import { PpError } from "@pp/protocol";
import { writeAudit } from "../audit/audit.ts";
import type { Clock } from "../clock/index.ts";
import type { Db } from "../store/db.ts";

/** `coordinator`, or a thread id. */
export type FenceOwner = string;

/** The run_gen of the owner's latest dispatch; undefined for an owner that has no run_gen (projectd, operator). */
export function currentRunGen(db: Db, owner: FenceOwner): number | undefined {
  if (owner === "coordinator") {
    return (db.prepare("SELECT coord_run_gen AS g FROM project WHERE id = 1").get() as { g: number } | undefined)?.g;
  }
  return (db.prepare("SELECT run_gen AS g FROM threads WHERE id = ?").get(owner) as { g: number } | undefined)?.g;
}

/** True when `runGen` is still the owner's current one. */
export function isCurrent(db: Db, owner: FenceOwner, runGen: number): boolean {
  return currentRunGen(db, owner) === runGen;
}

/** Event or action writes: false (and an audit row) when fenced; the caller skips its writes. */
export function fenced(db: Db, clock: Clock, owner: FenceOwner, runGen: number, at: string): boolean {
  if (isCurrent(db, owner, runGen)) return false;
  writeAudit(db, clock, {
    actor: "projectd",
    action: "fenced",
    subject: owner,
    runGen,
    detail: { at, current: currentRunGen(db, owner) ?? null },
  });
  return true;
}

/** Tool-call writes: the call has no effect (`E_STALE_RUN`); an owner without run_gens is never fenced. */
export function assertCurrent(db: Db, owner: FenceOwner, runGen: number): void {
  const cur = currentRunGen(db, owner);
  if (cur !== undefined && cur !== runGen) {
    throw new PpError("E_STALE_RUN", `${owner} is at run_gen ${cur}, not ${runGen}`);
  }
}
