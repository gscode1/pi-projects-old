// The operator-socket dispatch table (04 §3). A method is a params schema, a gate and a handler; the server validates
// params (`E_SCHEMA`) and applies the gate (`E_ANCESTRY`) before the handler runs. Later milestones add their methods
// with `table.set(...)` (M3-11 `pp` commands, M4 threads and cards, ...): nothing else changes.

import type { OpGate, Payload } from "@pp/protocol";
import type { Static, TSchema } from "typebox";
import type { Clock } from "../clock/index.ts";
import type { IdGen } from "../ids.ts";
import type { Db } from "../store/db.ts";

/** What a handler may use. Handlers run on projectd's single thread; a transaction never awaits (02 §1.4). */
export interface MethodDeps {
  db: Db;
  clock: Clock;
  /** Message and event ids. Generated inside the write transaction, so id order is commit order (cursor pull, D26). */
  ids: IdGen;
  projectId: string;
  /** `safe` mode after a store write failure (02 §4): the flag may not have reached the store (D154). */
  safeActive?: () => boolean;
  /** `catch_up.silence` in ms (live config, 04 §6); unset: no catch-up summary (D214). */
  catchUpSilenceMs?: () => number;
  /** `models.default.coordinator`, shown by the `pp chat` footer (D272). */
  coordinatorModel?: () => string;
}

export interface MethodContext {
  deps: MethodDeps;
  /** Aborted when the connection closes or the server stops; long-poll handlers stop waiting on it. */
  signal: AbortSignal;
  /** Resolves on the next `notifyOutbound()` (a new `messages(dir='out')` row) or when `signal` aborts. */
  outbound(): Promise<void>;
  /** A streaming `evt` tagged with this request's id in `p.req` (04 §3), sent before the `res`. */
  emit(m: string, p: Payload): void;
}

export interface MethodDef {
  gate: OpGate;
  params: TSchema;
  handle(ctx: MethodContext, params: unknown): unknown;
}

export type MethodTable = Map<string, MethodDef>;

/** Types `handle`'s params from the schema; the server has checked them before the call. */
export function defineMethod<S extends TSchema>(def: {
  gate: OpGate;
  params: S;
  handle(ctx: MethodContext, params: Static<S>): unknown;
}): MethodDef {
  return { gate: def.gate, params: def.params, handle: (ctx, p) => def.handle(ctx, p as Static<S>) };
}
