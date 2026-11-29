// Fault points (04 §8.2, D78, D140-D143): `PP_FAULT=<op>:<boundary>[@<n>][:<action>]` makes projectd fail at one
// crash-consistency boundary of 02 §7.1, so the recovery tests (FS-3/4/7/15/16, M5-5) can exercise the real code.
//
// Usage at a call site, one line, guarded so a release build keeps nothing of it (D53):
//   if (__PP_TEST__) fault.at("dispatch:after_effect");
// `at` returns when no rule matches. A matching rule acts: `kill` SIGKILLs projectd, `enospc` / `eio` throw that
// errno error from the call. `sqlite_full` arms the next store write instead: `Txns` calls `fault.beforeStoreWrite()`
// at the start of every transaction, which throws `SQLITE_FULL` once. Every `Txns.tx` / `external` boundary is wired
// already, so a new transaction needs no extra line; only an effect that runs outside `Txns` needs its own `at`.
//
// This file is the inert shell. The parser (`spec.ts`) and the driver (`driver.ts`) carry the test sentinel and are
// loaded by `main.ts` inside `if (__PP_TEST__)` only; a release build never has a driver to install.

import type { Boundary, TxnOp } from "../store/txn.ts";

export type FaultPoint = `${TxnOp}:${Boundary}`;

/** What the driver does when a rule fires (04 §8.2). */
export type FaultAction = "kill" | "sqlite_full" | "enospc" | "eio";

export interface FaultDriverLike {
  at(point: FaultPoint): void;
  beforeStoreWrite(): void;
}

let active: FaultDriverLike | undefined;

/** Test builds only: `main.ts` installs the driver; T1 tests install a driver with a fake `kill` and remove it after. */
export function installFaultDriver(driver: FaultDriverLike | undefined): void {
  active = driver;
}

export const fault = {
  /** A fault point. Call as `if (__PP_TEST__) fault.at(...)` so the release build drops the call. */
  at(point: FaultPoint): void {
    if (__PP_TEST__) active?.at(point);
  },
  /** Called by `Txns` at the start of each transaction body (the `sqlite_full` action). */
  beforeStoreWrite(): void {
    if (__PP_TEST__) active?.beforeStoreWrite();
  },
};
