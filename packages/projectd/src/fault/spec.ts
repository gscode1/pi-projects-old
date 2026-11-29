// __pp_test_sentinel__ fault/spec. Test builds only: the `PP_FAULT` parser (04 §8.2).

import { BOUNDARIES, type Boundary, TXN_OPS, type TxnOp } from "../store/txn.ts";
import type { FaultAction } from "./index.ts";

export const FAULT_ACTIONS = ["kill", "sqlite_full", "enospc", "eio"] as const satisfies readonly FaultAction[];

export interface FaultRule {
  op: TxnOp;
  boundary: Boundary;
  /** The n-th occurrence of the point fires; earlier and later ones pass. Default 1. */
  n: number;
  action: FaultAction;
}

export class FaultSpecError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FaultSpecError";
  }
}

const ENTRY = /^([a-z_]+):([a-z0-9_]+)(?:@([^:]*))?(?::([a-z_]+))?$/;

/** Parses `PP_FAULT`; throws `FaultSpecError` naming the bad entry. An empty string is no rules. */
export function parseFaultSpec(spec: string): FaultRule[] {
  const rules: FaultRule[] = [];
  if (spec.trim() === "") return rules;
  for (const raw of spec.split(",")) {
    const entry = raw.trim();
    const m = ENTRY.exec(entry);
    if (m === null)
      throw new FaultSpecError(`PP_FAULT entry ${JSON.stringify(entry)}: want <op>:<boundary>[@<n>][:<action>]`);
    const [, op, boundary, nText, action = "kill"] = m;
    if (!(TXN_OPS as readonly string[]).includes(op ?? "")) {
      throw new FaultSpecError(`PP_FAULT entry ${JSON.stringify(entry)}: unknown op ${JSON.stringify(op)}`);
    }
    if (!(BOUNDARIES as readonly string[]).includes(boundary ?? "")) {
      throw new FaultSpecError(`PP_FAULT entry ${JSON.stringify(entry)}: unknown boundary ${JSON.stringify(boundary)}`);
    }
    if (!(FAULT_ACTIONS as readonly string[]).includes(action)) {
      throw new FaultSpecError(`PP_FAULT entry ${JSON.stringify(entry)}: unknown action ${JSON.stringify(action)}`);
    }
    let n = 1;
    if (nText !== undefined) {
      if (!/^[1-9][0-9]{0,8}$/.test(nText)) {
        throw new FaultSpecError(`PP_FAULT entry ${JSON.stringify(entry)}: @n must be a positive integer`);
      }
      n = Number(nText);
    }
    const rule: FaultRule = { op: op as TxnOp, boundary: boundary as Boundary, n, action: action as FaultAction };
    if (rules.some((r) => r.op === rule.op && r.boundary === rule.boundary && r.n === rule.n)) {
      throw new FaultSpecError(`PP_FAULT entry ${JSON.stringify(entry)}: the same point and @n twice`);
    }
    rules.push(rule);
  }
  return rules;
}

/**
 * Where each 02 §7.1 row's boundaries are wired. `txns` = every `Txns.tx` / `external` / `txn2` call of that op fires
 * its boundaries itself. `todo` = no code site yet; the named M5/M9 row adds it and the table entry changes with it.
 */
export const FAULT_SITES: Readonly<Record<TxnOp, { wired: "txns" | "txns+effect" | "todo"; note: string }>> = {
  dispatch: {
    wired: "txns+effect",
    note: "after_effect fires after the stdin write in the thread and coordinator actors",
  },
  reply: { wired: "txns", note: "one DB-only transaction (before_txn1, after_txn1)" },
  thread_start: { wired: "txns", note: "one DB-only transaction" },
  worktree_create: { wired: "txns", note: "WorkspaceService.execute: all four boundaries" },
  admit: { wired: "txns", note: "DB-only; the spawn effect has no bracket yet" },
  shell_start: { wired: "txns", note: "one DB-only transaction" },
  report: { wired: "txns", note: "one DB-only transaction" },
  run_end: { wired: "txns", note: "one DB-only transaction" },
  reap: {
    wired: "todo",
    note: "TODO(M5-3): Txn 1 (op `reap` pending) and after_effect around killTree + reap land with stop_run; today only the closing transaction fires before_txn1 / after_txn1",
  },
  files_put: { wired: "txns", note: "Operations.runExternal: all four boundaries (Txn 2 via Txns.txn2)" },
  push_send: { wired: "todo", note: "TODO(M9-1): the outbox send loop (`sending` / `sent`) does not exist yet" },
  snapshot: { wired: "txns", note: "WorkspaceService.execute: all four boundaries" },
  branch_push: { wired: "txns", note: "Operations.runExternal / WorkspaceService.execute: all four boundaries" },
  decision: { wired: "txns", note: "one DB-only transaction" },
  turn_end: { wired: "txns", note: "one DB-only transaction" },
  tool_call: { wired: "txns", note: "one DB-only transaction" },
  satisfy: { wired: "txns", note: "one DB-only transaction (a due wake_me timer)" },
};
