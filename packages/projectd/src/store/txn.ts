// Transaction helpers mirroring 02 §7.1. A DB-only change is one transaction; an external effect is bracketed:
// Txn 1 (intent) → effect outside any transaction → Txn 2 (outcome). The four boundaries are the fault points of
// 04 §8.2 (`PP_FAULT=<op>:<boundary>`), so every bracket names its 02 §7.1 row kind.

import { fault } from "../fault/index.ts";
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

/** Observes every boundary (T1 tests); the `PP_FAULT` driver is `fault.at`, wired in `boundary()` below. */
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

/**
 * `safe` mode's seat in the write path (02 §4 "Store failure", D154). While `blocked()` holds every transaction fails
 * with a `StoreWriteError` before it touches the store, so no delivery, rung or external effect can start; a write
 * that fails for a store reason is reported through `failed` (idempotent: the first call enters `safe` mode).
 */
export interface StoreGuard {
  blocked(): boolean;
  failed(err: StoreWriteError): void;
}

/** Databases whose open transaction made a thread admissible; `Txns.run` drains it after the commit (#127). */
const admissible = new WeakSet<Db>();

/**
 * Call inside a transaction that makes a thread admissible (a new `queued` thread, any move to `ready`/`queued`). The
 * `Txns` admission listener runs once, after that transaction commits, so admission does not wait for the next tick.
 * A rolled-back transaction drops the hint.
 */
export function markAdmissible(db: Db): void {
  admissible.add(db);
}

export class Txns {
  private readonly db: Db;
  private admissionListener: (() => void) | undefined;
  private readonly hook: BoundaryHook | undefined;
  private guard: StoreGuard | undefined;

  constructor(db: Db, hook?: BoundaryHook) {
    this.db = db;
    this.hook = hook;
  }

  /** Wired once at startup, after the store opened (`recover/safe.ts`). */
  setGuard(guard: StoreGuard | undefined): void {
    this.guard = guard;
  }

  /** Wired once at startup to the thread scheduler's `kick` (D210); it must only enqueue, never run inline. */
  onAdmissible(listener: (() => void) | undefined): void {
    this.admissionListener = listener;
  }

  /** One `BEGIN IMMEDIATE` transaction for a DB-only row of 02 §7.1 (fault points before_txn1 / after_txn1). */
  tx<T>(op: TxnOp, fn: (db: Db) => T): T {
    this.boundary(op, "before_txn1");
    const out = this.run(fn);
    this.boundary(op, "after_txn1");
    return out;
  }

  /** The effect finished; fires `after_effect` for an external effect that runs outside `external` (04 §8.2). */
  afterEffect(op: TxnOp): void {
    this.boundary(op, "after_effect");
  }

  /** Txn 2 of an operation whose Txn 1 was a separate `tx` call: fires only `after_txn2`. */
  txn2<T>(op: TxnOp, fn: (db: Db) => T): T {
    const out = this.run(fn);
    this.boundary(op, "after_txn2");
    return out;
  }

  /** Txn 1 → effect → Txn 2 for an external operation of 02 §1.4 / §7.1. */
  async external<I, E, R>(
    op: TxnOp,
    steps: { txn1: (db: Db) => I; effect: (intent: I) => Promise<E>; txn2: (db: Db, effect: E, intent: I) => R },
  ): Promise<R> {
    const intent = this.tx(op, steps.txn1);
    const effect = await steps.effect(intent);
    this.boundary(op, "after_effect");
    return this.txn2(op, (db) => steps.txn2(db, effect, intent));
  }

  private boundary(op: TxnOp, b: Boundary): void {
    this.hook?.(op, b);
    if (__PP_TEST__) fault.at(`${op}:${b}`);
  }

  private run<T>(fn: (db: Db) => T): T {
    if (this.guard?.blocked() === true) {
      throw new StoreWriteError("SAFE_MODE", new Error("projectd is in safe mode: store writes are paused"));
    }
    admissible.delete(this.db);
    try {
      const out = this.db
        .transaction(() => {
          if (__PP_TEST__) fault.beforeStoreWrite();
          return fn(this.db);
        })
        .immediate();
      if (admissible.delete(this.db)) this.admissionListener?.();
      return out;
    } catch (err) {
      admissible.delete(this.db);
      if (classifyStoreError(err) === "write_failed") {
        const failure = new StoreWriteError(String((err as { code: unknown }).code), err);
        this.guard?.failed(failure);
        throw failure;
      }
      throw err;
    }
  }
}
