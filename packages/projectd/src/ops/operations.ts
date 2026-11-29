// Operation identity and idempotency (02 §2, D28) and the operation row of every effect (02 §1.4). Key:
// `UNIQUE(scope, tool, identity_digest)`. On a call: no row → insert and execute; `done` + same args → the stored
// result, `replayed: true`; `done` + other args → `E_CONFLICT`, no effect; `pending` → wait for the in-flight effect
// in this process; `failed` → execute again (`attempt + 1`); `uncertain` → `E_UNCERTAIN`. So an identical call in the
// same scope never runs twice, however often a crash makes the model repeat it.

import { PpError } from "@pp/protocol";
import { writeAudit } from "../audit/audit.ts";
import type { Clock } from "../clock/index.ts";
import type { IdGen } from "../ids.ts";
import { postOperator } from "../inbox/posts.ts";
import type { Db } from "../store/db.ts";
import type { TxnOp, Txns } from "../store/txn.ts";
import { digestOf, normalizedJson, summarize } from "./canonical.ts";
import { assertCurrent } from "../actor/fence.ts";
import { identityOf, isOpTool } from "./identity.ts";

export type OpStatus = "pending" | "done" | "failed" | "uncertain";
export type OpClass = "db" | "external";

export interface OpCall {
  /** The dispatch's `scope_event_id`, or `sys:<kind>:<subject>` for projectd's own operations (02 §2). */
  scope: string;
  tool: string;
  args: Readonly<Record<string, unknown>>;
  /** `coordinator` | thread id | `projectd` | `operator`. */
  actor: string;
  dispatchId?: string;
  runGen?: number;
  /** Required for tools outside the role-tool table (projectd operations); role tools derive it (02 §2). */
  identity?: unknown;
}

export interface OpOutcome<R> {
  opId: string;
  result: R;
  replayed: boolean;
}

interface OpRow {
  id: string;
  status: OpStatus;
  args_digest: string;
  args: string;
  result: string | null;
  intent: string | null;
  attempt: number;
}

/** `sys:<kind>:<subject>`: the scope of an operation projectd starts itself (02 §2). */
export function sysScope(kind: string, subject: string): string {
  return `sys:${kind}:${subject}`;
}

function identityDigest(call: OpCall): string {
  if (call.identity !== undefined) return digestOf(call.identity);
  if (isOpTool(call.tool)) return digestOf(identityOf(call.tool, call.args));
  throw new TypeError(`operation ${call.tool} needs an explicit identity`);
}

type Begin =
  | { kind: "execute"; opId: string; attempt: number }
  | { kind: "replay"; opId: string; result: unknown }
  | { kind: "pending"; opId: string; intent: unknown };

function parse(text: string | null): unknown {
  return text === null ? null : (JSON.parse(text) as unknown);
}

export class Operations {
  private readonly txns: Txns;
  private readonly clock: Clock;
  private readonly ids: IdGen;
  private readonly push: () => boolean;
  /** External effects running in this process, by op id: a concurrent identical call waits on it (02 §2 `pending`). */
  private readonly inflight = new Map<string, Promise<unknown>>();

  constructor(opts: { txns: Txns; clock: Clock; ids: IdGen; push?: () => boolean }) {
    this.txns = opts.txns;
    this.clock = opts.clock;
    this.ids = opts.ids;
    this.push = opts.push ?? (() => false);
  }

  /**
   * A DB-class operation (02 §1.4): lookup or insert, `exec`, `done` with the result, all inside the caller's
   * transaction (`txns.tx(op, (db) => ops.runDb(db, …))`), so a throw from `exec` rolls the row back with every
   * other write and the call can be made again.
   */
  runDb<R>(db: Db, call: OpCall, exec: (opId: string) => R): OpOutcome<R> {
    const begin = this.begin(db, call, "db");
    if (begin.kind === "replay") return { opId: begin.opId, result: begin.result as R, replayed: true };
    if (begin.kind === "pending") {
      // A DB operation commits `done` in the transaction that inserted it; a `pending` one is a bug.
      throw new PpError("E_INTERNAL", `operation ${begin.opId} is pending inside a DB-only call`);
    }
    const result = exec(begin.opId);
    this.finish(db, begin.opId, "done", { result });
    return { opId: begin.opId, result, replayed: false };
  }

  /**
   * An external operation (02 §1.4, §7.1): Txn 1 writes the row `pending` with an `intent` that names every artefact
   * deterministically; the effect runs outside any transaction; Txn 2 writes `done` and the rows that depend on it,
   * or `failed` (and rethrows) if the effect threw. The reconciler (02 §4 step 6) settles a row a crash left pending.
   */
  async runExternal<I, E, R>(
    op: TxnOp,
    call: OpCall,
    steps: {
      intent: (opId: string) => I;
      effect: (intent: I, opId: string) => Promise<E>;
      complete: (db: Db, effect: E, intent: I, opId: string) => R;
    },
  ): Promise<OpOutcome<R>> {
    const begin = this.txns.tx(op, (db) => {
      const b = this.begin(db, call, "external");
      if (b.kind !== "execute") return b;
      const intent = steps.intent(b.opId);
      db.prepare(`UPDATE operations SET intent = ? WHERE id = ?`).run(normalizedJson(intent), b.opId);
      return { ...b, intent };
    });
    if (begin.kind === "replay") return { opId: begin.opId, result: begin.result as R, replayed: true };
    if (begin.kind === "pending") {
      const running = this.inflight.get(begin.opId);
      if (running === undefined) {
        throw new PpError("E_INTERNAL", `operation ${begin.opId} is pending with no effect in flight`);
      }
      return { opId: begin.opId, result: (await running) as R, replayed: true };
    }
    const intent = begin.intent;
    const run = (async () => {
      let effect: E;
      try {
        effect = await steps.effect(intent, begin.opId);
      } catch (err) {
        this.txns.txn2(op, (db) => this.finish(db, begin.opId, "failed", { error: errorText(err) }));
        throw err;
      }
      this.txns.afterEffect(op);
      return this.txns.txn2(op, (db) => {
        const result = steps.complete(db, effect, intent, begin.opId);
        this.finish(db, begin.opId, "done", { result });
        return result;
      });
    })();
    this.inflight.set(begin.opId, run);
    try {
      return { opId: begin.opId, result: await run, replayed: false };
    } finally {
      this.inflight.delete(begin.opId);
    }
  }

  /**
   * Txn 1 of an external operation whose effect runs later, outside this transaction (D67 snapshot after reap, D68
   * worktree creation, T27 removal): inside the caller's transaction, insert the row `pending` with its intent. A row
   * that exists already is returned as it is (`done`, or `pending` from an earlier call); a `failed` one is armed again
   * with the new intent (`attempt + 1`).
   */
  beginPending(db: Db, call: OpCall, intent: unknown): { opId: string; status: "pending" | "done" } {
    const b = this.begin(db, call, "external");
    if (b.kind === "replay") return { opId: b.opId, status: "done" };
    if (b.kind === "execute") {
      db.prepare(`UPDATE operations SET intent = ? WHERE id = ?`).run(normalizedJson(intent), b.opId);
    }
    return { opId: b.opId, status: "pending" };
  }

  /** Txn 2 of an operation started with `beginPending`; `resolvedBy: "reconciler"` when startup settled it (02 §4). */
  settle(
    db: Db,
    opId: string,
    out: { status: "done"; result: unknown } | { status: "failed"; error: string },
    resolvedBy?: "reconciler",
  ): void {
    this.finish(db, opId, out.status, out.status === "done" ? { result: out.result } : { error: out.error });
    if (resolvedBy !== undefined) {
      db.prepare(`UPDATE operations SET resolved_by = ? WHERE id = ?`).run(resolvedBy, opId);
    }
  }

  /**
   * `uncertain` (02 §1.5): the effect may or may not have happened and the reconciler cannot tell. Never retried
   * automatically; one audit row and one operator notice in the same transaction.
   */
  markUncertain(db: Db, opId: string, reason: string): boolean {
    const row = db.prepare(`SELECT tool, actor FROM operations WHERE id = ? AND status = 'pending'`).get(opId) as
      { tool: string; actor: string } | undefined;
    if (row === undefined) return false;
    db.prepare(`UPDATE operations SET status = 'uncertain', error = ? WHERE id = ?`).run(reason, opId);
    writeAudit(db, this.clock, { actor: "projectd", action: "op_uncertain", opId, detail: { reason } });
    postOperator(
      { db, clock: this.clock, ids: this.ids, push: this.push() },
      {
        kind: "notice",
        opId,
        text: `Operation ${opId} (${row.tool}) by ${row.actor} may have run; check and resolve with \`pp op resolve ${opId} --done|--not-done\`.`,
      },
    );
    return true;
  }

  /** `pp op resolve` (02 §1.5): `--done` → `done` with `operator_confirmed`; `--not-done` → `failed` (may run again). */
  resolveUncertain(db: Db, opId: string, outcome: "done" | "not_done", operatorMessageId: string): void {
    const resolvedBy = `operator:${operatorMessageId}`;
    const now = this.clock.wallMs();
    const changed =
      outcome === "done"
        ? db
            .prepare(
              `UPDATE operations SET status = 'done', result = ?, completed_at = ?, resolved_by = ?
               WHERE id = ? AND status = 'uncertain'`,
            )
            .run(normalizedJson({ operator_confirmed: true }), now, resolvedBy, opId).changes
        : db
            .prepare(
              `UPDATE operations SET status = 'failed', completed_at = ?, resolved_by = ?
               WHERE id = ? AND status = 'uncertain'`,
            )
            .run(now, resolvedBy, opId).changes;
    if (changed === 0) throw new PpError("E_STATE", `operation ${opId} is not uncertain`);
    writeAudit(db, this.clock, { actor: "operator", action: "op_resolved", opId, detail: { outcome } });
  }

  private begin(db: Db, call: OpCall, cls: OpClass): Begin {
    // 01 §3.4: a call from a run that is no longer the owner's current dispatch has no effect.
    if (call.runGen !== undefined) assertCurrent(db, call.actor, call.runGen);
    const identity = identityDigest(call);
    const argsDigest = digestOf(call.args);
    const row = db
      .prepare(
        `SELECT id, status, args_digest, args, result, intent, attempt FROM operations
         WHERE scope = ? AND tool = ? AND identity_digest = ?`,
      )
      .get(call.scope, call.tool, identity) as OpRow | undefined;
    const now = this.clock.wallMs();
    if (row === undefined) {
      const opId = this.ids();
      db.prepare(
        `INSERT INTO operations (id, scope, dispatch_id, run_gen, actor, tool, class, identity_digest, args_digest, args,
           status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
      ).run(
        opId,
        call.scope,
        call.dispatchId ?? null,
        call.runGen ?? null,
        call.actor,
        call.tool,
        cls,
        identity,
        argsDigest,
        normalizedJson(call.args),
        now,
      );
      return { kind: "execute", opId, attempt: 1 };
    }
    switch (row.status) {
      case "done":
        if (row.args_digest === argsDigest) {
          // `op_replay` is the trace lane's audit name for an identical repeat (D84).
          writeAudit(db, this.clock, {
            actor: call.actor,
            action: "op_replay",
            opId: row.id,
            ...(call.runGen === undefined ? {} : { runGen: call.runGen }),
            detail: { scope: call.scope, tool: call.tool },
          });
          return { kind: "replay", opId: row.id, result: parse(row.result) };
        }
        throw new PpError("E_CONFLICT", `${call.tool} with this identity already ran with other arguments`, {
          op_id: row.id,
          previous_args_summary: summarize(parse(row.args)),
          previous_result: parse(row.result),
        });
      case "uncertain":
        throw new PpError("E_UNCERTAIN", `operation ${row.id} may have run; the operator must resolve it`, {
          op_id: row.id,
        });
      case "pending":
        return { kind: "pending", opId: row.id, intent: parse(row.intent) };
      case "failed": {
        const attempt = row.attempt + 1;
        db.prepare(
          `UPDATE operations SET status = 'pending', attempt = ?, args = ?, args_digest = ?, dispatch_id = ?,
             run_gen = ?, actor = ?, error = NULL, result = NULL, intent = NULL, completed_at = NULL,
             resolved_by = NULL
           WHERE id = ? AND status = 'failed'`,
        ).run(
          attempt,
          normalizedJson(call.args),
          argsDigest,
          call.dispatchId ?? null,
          call.runGen ?? null,
          call.actor,
          row.id,
        );
        return { kind: "execute", opId: row.id, attempt };
      }
    }
  }

  /** Settles a `pending` row; also the startup reconcilers' way to record what the artefacts proved (02 §4 step 6). */
  finish(db: Db, opId: string, status: "done" | "failed", out: { result?: unknown; error?: string }): void {
    db.prepare(
      `UPDATE operations SET status = ?, result = ?, error = ?, completed_at = ? WHERE id = ? AND status = 'pending'`,
    ).run(
      status,
      out.result === undefined ? null : normalizedJson(out.result),
      out.error ?? null,
      this.clock.wallMs(),
      opId,
    );
  }
}

/** What a resume or redelivery prompt lists as "already done; do not repeat" or "uncertain, do not retry" (02 §2). */
export interface ScopeOperation {
  op_id: string;
  tool: string;
  status: "done" | "uncertain";
  args_summary: string;
  result: unknown;
}

export function scopeOperations(db: Db, scope: string): ScopeOperation[] {
  const rows = db
    .prepare(
      `SELECT id, tool, status, args, result FROM operations
       WHERE scope = ? AND status IN ('done', 'uncertain') ORDER BY created_at, id`,
    )
    .all(scope) as { id: string; tool: string; status: "done" | "uncertain"; args: string; result: string | null }[];
  return rows.map((r) => ({
    op_id: r.id,
    tool: r.tool,
    status: r.status,
    args_summary: summarize(parse(r.args)),
    result: parse(r.result),
  }));
}

function errorText(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${err.message}` : String(err);
}
