// `thread_restart` (01 T17, T25), `thread_cancel` (T24) and `thread_close` (T27, D47): each is one "DB tool call"
// transaction (02 §7.1) with its operation row and acks; what must wait for the commit (a child's end, the snapshot
// after its reap, D67; the worktree removal) runs afterwards.

import { PpError, type ToolArgs } from "@pp/protocol";
import { writeAudit } from "../../audit/audit.ts";
import { TERMINAL_STATES } from "../../thread/machine.ts";
import { getThread, type ThreadRow, transitionThread } from "../../thread/state.ts";
import { hasOpenRun, workspaceRow } from "../../workspace/rows.ts";
import type { Db } from "../../store/db.ts";
import type { ToolRun } from "../tools.ts";
import { ack, ackAgain, background, checkAcks, inboxCtx, opCall, type ThreadToolsEnv } from "./env.ts";

function threadOf(db: Db, threadId: string): ThreadRow {
  const t = getThread(db, threadId);
  if (t === undefined) throw new PpError("E_NOT_FOUND", `no thread ${threadId}`);
  return t;
}

/**
 * `waiting_coordinator` → `ready` (T17): the next admission resumes the thread from its checkpoint. `failed` → a
 * projectd card asks the operator (T25); only the answer restarts it (T26, operator-only).
 */
export function threadRestartHandler(env: ThreadToolsEnv) {
  return (raw: Readonly<Record<string, unknown>>, run: ToolRun): unknown => {
    const args = raw as ToolArgs<"thread_restart">;
    const out = env.txns.tx("tool_call", (db) => {
      const ctx = inboxCtx(env, db);
      const r = env.ops.runDb(db, opCall("thread_restart", raw, run), (opId) => {
        checkAcks(db, run, "thread_restart", args.event_ids);
        const t = threadOf(db, args.thread_id);
        let decisionId: string | undefined;
        if (t.state === "waiting_coordinator") {
          transitionThread(db, env.clock, { threadId: t.id, row: "T17", to: "ready", cause: "restart" });
        } else if (t.state === "failed") {
          if (env.restartCard === undefined) {
            throw new PpError(
              "E_UNAVAILABLE",
              "restarting a failed thread needs an operator card; cards are not in this build yet",
            );
          }
          decisionId = env.restartCard(db, {
            threadId: t.id,
            seq: t.seq,
            cause: t.state_cause,
            reason: args.reason,
            opId,
          });
          transitionThread(db, env.clock, { threadId: t.id, row: "T25", to: "failed", cause: t.state_cause });
        } else {
          throw new PpError(
            "E_STATE",
            `t${t.seq} is ${t.state}; thread_restart applies to a waiting_coordinator or failed thread`,
            { state: t.state },
          );
        }
        writeAudit(db, env.clock, {
          actor: "coordinator",
          action: "thread_restart",
          runGen: run.runGen,
          subject: t.id,
          opId,
          detail: {
            reason: args.reason,
            from: t.state,
            ...(decisionId === undefined ? {} : { decision_id: decisionId }),
          },
        });
        const unacked = ack(ctx, run, "thread_restart", args.event_ids, opId);
        const state = decisionId === undefined ? ("ready" as const) : ("failed" as const);
        return { thread_id: t.id, state, ...(decisionId === undefined ? {} : { decision_id: decisionId }), unacked };
      });
      if (!r.replayed) return { ...r.result, replayed: false };
      return { ...r.result, unacked: ackAgain(ctx, run, "thread_restart", args.event_ids, r.opId), replayed: true };
    });
    if (!out.replayed && out.state === "ready") env.threads()?.kick();
    return out;
  };
}

/** What the T24 and T27 bodies need; the coordinator tools and `pp thread` (D195) share them. */
export type LifecycleDeps = Pick<ThreadToolsEnv, "clock" | "workspace" | "threads">;

/**
 * T24 body, inside the caller's transaction: `cancelled` from any non-terminal state. Open obligations and cards end
 * `cancelled`, the inbox events not yet delivered are `superseded` (D71), a `worktree` gets its `worktree_snapshot` op
 * `pending` (D67) and a `shared` lease is released. A child is taken by projectd in the same transaction (its
 * dispatch settles as a stop, not counted); the returned function ends it after the commit. `audit` runs once the
 * workspace step is done and before the actor settles the run.
 */
export function cancelThreadTx(
  deps: LifecycleDeps,
  db: Db,
  t: ThreadRow,
  cause: "coordinator" | "operator",
  audit: () => void,
): (() => Promise<void>) | undefined {
  if (TERMINAL_STATES.includes(t.state)) {
    throw new PpError("E_STATE", `t${t.seq} is already ${t.state}`, { state: t.state });
  }
  transitionThread(db, deps.clock, { threadId: t.id, row: "T24", to: "cancelled", cause });
  db.prepare(`UPDATE tickets SET status = 'cancelled' WHERE thread_id = ? AND status IN ('open', 'satisfied')`).run(
    t.id,
  );
  db.prepare(`UPDATE timers SET status = 'cancelled' WHERE owner = ? AND status IN ('open', 'satisfied')`).run(t.id);
  db.prepare(
    `UPDATE decisions SET status = 'cancelled', resolved_at = ?, revision = revision + 1
     WHERE thread_id = ? AND status = 'open'`,
  ).run(deps.clock.wallMs(), t.id);
  deps.workspace.terminal(db, t.id);
  audit();
  // Last: the actor settles the run's dispatch (its events back to `queued`), so they are superseded below.
  const endChild = deps.threads()?.actor(t.id)?.cancel(db);
  db.prepare(
    `UPDATE events SET status = 'superseded' WHERE target = ? AND status IN ('queued', 'in_digest', 'delivered')`,
  ).run(`t${t.seq}`);
  return endChild;
}

/** After T24's commit (D117): end the child, then run the snapshot that its reap releases. */
export async function finishCancel(
  deps: Pick<LifecycleDeps, "workspace">,
  threadId: string,
  endChild: (() => Promise<void>) | undefined,
): Promise<void> {
  if (endChild !== undefined) await endChild();
  await deps.workspace.snapshot(threadId);
}

export function threadCancelHandler(env: ThreadToolsEnv) {
  return (raw: Readonly<Record<string, unknown>>, run: ToolRun): unknown => {
    const args = raw as ToolArgs<"thread_cancel">;
    let endChild: (() => Promise<void>) | undefined;
    const out = env.txns.tx("tool_call", (db) => {
      const ctx = inboxCtx(env, db);
      const r = env.ops.runDb(db, opCall("thread_cancel", raw, run), (opId) => {
        checkAcks(db, run, "thread_cancel", args.event_ids);
        const t = threadOf(db, args.thread_id);
        let unacked: string[] = [];
        endChild = cancelThreadTx(env, db, t, "coordinator", () => {
          writeAudit(db, env.clock, {
            actor: "coordinator",
            action: "thread_cancel",
            runGen: run.runGen,
            subject: t.id,
            opId,
            detail: { reason: args.reason, from: t.state },
          });
          unacked = ack(ctx, run, "thread_cancel", args.event_ids, opId);
        });
        return { thread_id: t.id, state: "cancelled" as const, unacked };
      });
      if (!r.replayed) return { ...r.result, replayed: false };
      return { ...r.result, unacked: ackAgain(ctx, run, "thread_cancel", args.event_ids, r.opId), replayed: true };
    });
    if (!out.replayed) {
      const tid = out.thread_id;
      const end = endChild;
      background(env, `cancel:${tid}`, () => finishCancel(env, tid, end));
    }
    return out;
  };
}

/**
 * T27 body (D47), inside the caller's transaction: `closed` from `done`/`failed`/`cancelled` once no child of the
 * thread is open. The `worktree_remove` op is armed here; run `finishClose` after the commit. The branch is kept
 * unless `deleteBranch` (02 §5). Returns the kept branch, if any.
 */
export function closeThreadTx(
  deps: LifecycleDeps,
  db: Db,
  t: ThreadRow,
  opts: { deleteBranch: boolean; cause: "coordinator" | "operator" },
): string | null {
  if (t.state !== "done" && t.state !== "failed" && t.state !== "cancelled") {
    throw new PpError("E_STATE", `t${t.seq} is ${t.state}; only a done, failed or cancelled thread closes`, {
      state: t.state,
    });
  }
  if (hasOpenRun(db, t.id)) {
    throw new PpError("E_STATE", `t${t.seq}'s process is still stopping; close it once it has ended`, {
      state: t.state,
    });
  }
  transitionThread(db, deps.clock, { threadId: t.id, row: "T27", to: "closed", cause: opts.cause });
  const ws = workspaceRow(db, t.id);
  deps.workspace.close(db, t.id, { deleteBranch: opts.deleteBranch });
  return ws?.kind === "worktree" ? ws.branch : null;
}

/** After T27's commit: the pending snapshot first (D67), then the worktree removal. */
export async function finishClose(deps: Pick<LifecycleDeps, "workspace">, threadId: string): Promise<void> {
  await deps.workspace.snapshot(threadId);
  await deps.workspace.remove(threadId);
}

export function threadCloseHandler(env: ThreadToolsEnv) {
  return (raw: Readonly<Record<string, unknown>>, run: ToolRun): unknown => {
    const args = raw as ToolArgs<"thread_close">;
    const out = env.txns.tx("tool_call", (db) => {
      const r = env.ops.runDb(db, opCall("thread_close", raw, run), (opId) => {
        const t = threadOf(db, args.thread_id);
        const branch = closeThreadTx(env, db, t, { deleteBranch: false, cause: "coordinator" });
        writeAudit(db, env.clock, {
          actor: "coordinator",
          action: "thread_close",
          runGen: run.runGen,
          subject: t.id,
          opId,
        });
        return { thread_id: t.id, state: "closed" as const, ...(branch === null ? {} : { branch }) };
      });
      return { ...r.result, replayed: r.replayed };
    });
    if (!out.replayed) {
      const tid = out.thread_id;
      background(env, `close:${tid}`, () => finishClose(env, tid));
    }
    return out;
  };
}
