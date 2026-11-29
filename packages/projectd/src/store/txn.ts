// Transaction helpers mirroring 02 §7.1. A DB-only change is one transaction; an external effect is bracketed:
// Txn 1 (intent) → effect outside any transaction → Txn 2 (outcome). The four boundaries are the fault points of
// 04 §8.2 (`PP_FAULT=<op>:<boundary>`), so every bracket names its 02 §7.1 row kind.

import type { Db } from "./db.ts";

/** The 02 §7.1 row kinds usable in `PP_FAULT` (04 §8.2). */
export const TXN_OPS = [
  "dispatch",
  "reply",
  "thread_start",
  "worktree_create",
  "admit",
  "shell_start",
  "report",
  "run_end",
  "reap",
  "files_put",
  "push_send",
  "snapshot",
  "branch_push",
  "decision",
  "turn_end",
  /** The 02 §7.1 "DB tool call" row (D105): a role tool whose whole effect is one transaction. */
  "tool_call",
  /** The 02 §7.1 T-satisfy row: an obligation `open → satisfied` with its inbox event (a due `wake_me` timer). */
  "satisfy",
] as const;
export type TxnOp = (typeof TXN_OPS)[number];

export const BOUNDARIES = ["before_txn1", "after_txn1", "after_effect", "after_txn2"] as const;
export type Boundary = (typeof BOUNDARIES)[number];

/** Called at every boundary; the test build's fault driver (M5) acts on it, the release build passes none. */
export type BoundaryHook = (op: TxnOp, boundary: Boundary) => void;

/**
 * A failed write that puts projectd in `safe` mode (02 §4 "Store failure"): `SQLITE_FULL`, `IOERR`, `BUSY` after the
 * busy timeout. A constraint violation is not one: it is a bug, `E_INTERNAL` (02 §1.4).
 */
export class StoreWriteError extends Error {
  readonly sqliteCode: string;
  constructor(sqliteCode: string, cause: unknown) {
    super(`store write failed: ${sqliteCode}`, { cause });
    this.name = "StoreWriteError";
    this.sqliteCode = sqliteCode;
  }
}

export type StoreErrorClass = "write_failed" | "constraint" | "other";

export function classifyStoreError(err: unknown): StoreErrorClass {
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code !== "string") return "other";
  if (code.startsWith("SQLITE_CONSTRAINT")) return "constraint";
  if (code.startsWith("SQLITE_FULL") || code.startsWith("SQLITE_IOERR") || code.startsWith("SQLITE_BUSY")) {
    return "write_failed";
  }
  return "other";
}

export class Txns {
  private readonly db: Db;
  private readonly hook: BoundaryHook | undefined;

  constructor(db: Db, hook?: BoundaryHook) {
    this.db = db;
    this.hook = hook;
  }

  /** One `BEGIN IMMEDIATE` transaction for a DB-only row of 02 §7.1 (fault points before_txn1 / after_txn1). */
  tx<T>(op: TxnOp, fn: (db: Db) => T): T {
    this.hook?.(op, "before_txn1");
    const out = this.run(fn);
    this.hook?.(op, "after_txn1");
    return out;
  }

  /** Txn 1 → effect → Txn 2 for an external operation of 02 §1.4 / §7.1. */
  async external<I, E, R>(
    op: TxnOp,
    steps: { txn1: (db: Db) => I; effect: (intent: I) => Promise<E>; txn2: (db: Db, effect: E, intent: I) => R },
  ): Promise<R> {
    const intent = this.tx(op, steps.txn1);
    const effect = await steps.effect(intent);
    this.hook?.(op, "after_effect");
    const out = this.run((db) => steps.txn2(db, effect, intent));
    this.hook?.(op, "after_txn2");
    return out;
  }

  private run<T>(fn: (db: Db) => T): T {
    try {
      return this.db.transaction(() => fn(this.db)).immediate();
    } catch (err) {
      if (classifyStoreError(err) === "write_failed") {
        throw new StoreWriteError(String((err as { code: unknown }).code), err);
      }
      throw err;
    }
  }
}
