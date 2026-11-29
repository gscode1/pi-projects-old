// `checklist_set` (04 §1.2-§1.3, 02 §7.1 "DB tool call", D105): replaces the caller's whole checklist in one
// transaction. The owner is the store's `checklists.owner`: `project` for the coordinator, the thread id for a thread.
// Identity is all args, so a repeat in the same scope replays and different items are a new revision.

import { PpError, type ToolArgs } from "@pp/protocol";
import { writeAudit } from "../audit/audit.ts";
import type { Clock } from "../clock/index.ts";
import type { OpCall, Operations } from "../ops/operations.ts";
import type { Db } from "../store/db.ts";
import type { Txns } from "../store/txn.ts";

/** 04 §1.3: at most 30 items. The schema says so too; the handler is the code check (`E_CAP`). */
export const CHECKLIST_MAX_ITEMS = 30;

export interface ChecklistDeps {
  txns: Txns;
  clock: Clock;
  ops: Operations;
}

export interface ChecklistRun {
  scope: string;
  dispatchId: string;
  runGen: number;
}

export function checklistSet(
  d: ChecklistDeps,
  /** `project` (coordinator) or a thread id. */
  owner: string,
  args: ToolArgs<"checklist_set">,
  run: ChecklistRun,
): { revision: number; replayed: boolean } {
  if (args.items.length > CHECKLIST_MAX_ITEMS) {
    throw new PpError("E_CAP", `a checklist has at most ${CHECKLIST_MAX_ITEMS} items`);
  }
  const call: OpCall = {
    scope: run.scope,
    tool: "checklist_set",
    args,
    actor: owner === "project" ? "coordinator" : owner,
    dispatchId: run.dispatchId,
    runGen: run.runGen,
  };
  return d.txns.tx("tool_call", (db) => {
    const out = d.ops.runDb(db, call, (opId) => {
      const now = d.clock.wallMs();
      const items = JSON.stringify(args.items.map((i) => ({ text: i.text, done: i.done })));
      const row = db
        .prepare(
          `INSERT INTO checklists (owner, items, revision, updated_at) VALUES (?, ?, 1, ?)
           ON CONFLICT (owner) DO UPDATE SET items = excluded.items, revision = revision + 1,
             updated_at = excluded.updated_at
           RETURNING revision`,
        )
        .get(owner, items, now) as { revision: number };
      writeAudit(db, d.clock, {
        actor: call.actor,
        action: "checklist_set",
        subject: owner,
        opId,
        runGen: run.runGen,
        detail: { revision: row.revision, items: args.items.length, done: args.items.filter((i) => i.done).length },
      });
      return { revision: row.revision };
    });
    return { ...out.result, replayed: out.replayed };
  });
}

/** The current checklist of `owner`, or undefined (for views and tests). */
export function readChecklist(
  db: Db,
  owner: string,
): { items: { text: string; done: boolean }[]; revision: number; updated_at: number } | undefined {
  const row = db.prepare(`SELECT items, revision, updated_at FROM checklists WHERE owner = ?`).get(owner) as
    { items: string; revision: number; updated_at: number } | undefined;
  if (row === undefined) return undefined;
  return {
    items: JSON.parse(row.items) as { text: string; done: boolean }[],
    revision: row.revision,
    updated_at: row.updated_at,
  };
}
