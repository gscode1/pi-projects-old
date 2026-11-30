// `threads.list`, `thread.get` and the operator's `thread.cancel`, `.close`, `.restart` (04 §3; D195). The lifecycle
// methods are the operator's side of T24, T27 and T26: they run the same transaction bodies as the coordinator's tools
// (`coord/thread-tools/lifecycle.ts`), with the actor `operator` and no acks.

import {
  PpError,
  ThreadCancelParams,
  ThreadCloseParams,
  ThreadGetParams,
  type ThreadGetResult,
  type ThreadLifecycleResult,
  ThreadRestartParams,
  ThreadsListParams,
  type ThreadsListResult,
} from "@pp/protocol";
import { writeAudit } from "../audit/audit.ts";
import { cancelThreadCards } from "../cards/cancel.ts";
import { cancelThreadTx, closeThreadTx, finishCancel, finishClose } from "../coord/thread-tools/lifecycle.ts";
import { listThreads, readThread } from "../coord/thread-tools/views.ts";
import { addHint } from "../inbox/digest.ts";
import { enqueueEvent } from "../inbox/events.ts";
import type { EventTarget } from "../inbox/kinds.ts";
import { digestLimits, inboxCtx } from "../cards/env.ts";
import { defineMethod, type MethodTable } from "../opsock/methods.ts";
import type { Db } from "../store/db.ts";
import { getThread, type ThreadRow, transitionThread } from "../thread/state.ts";
import { type EnvSource, envOf, workspaceOf } from "./env.ts";

const DEFAULT_LIMIT = 100;

export function threadsList(db: Db, p: ThreadsListParams): ThreadsListResult {
  return { threads: listThreads(db, p.states ?? [], p.limit ?? DEFAULT_LIMIT) };
}

export function threadGet(db: Db, p: ThreadGetParams): ThreadGetResult {
  const r = readThread(db, p.thread_id, p.reports ?? 3);
  if (r === undefined) throw new PpError("E_NOT_FOUND", `no thread ${p.thread_id}`);
  return { thread: r.thread, reports: r.reports, obligations: r.obligations, workspace: r.workspace };
}

function threadOf(db: Db, threadId: string): ThreadRow {
  const t = getThread(db, threadId);
  if (t === undefined) throw new PpError("E_NOT_FOUND", `no thread ${threadId}`);
  return t;
}

export function addThreadMethods(table: MethodTable, source: EnvSource): MethodTable {
  table.set(
    "threads.list",
    defineMethod({ gate: "none", params: ThreadsListParams, handle: (ctx, p) => threadsList(ctx.deps.db, p) }),
  );
  table.set(
    "thread.get",
    defineMethod({ gate: "none", params: ThreadGetParams, handle: (ctx, p) => threadGet(ctx.deps.db, p) }),
  );

  table.set(
    "thread.cancel",
    defineMethod({
      gate: "ancestry",
      params: ThreadCancelParams,
      handle: (_ctx, p): ThreadLifecycleResult => {
        const env = envOf(source);
        const deps = { clock: env.clock, workspace: workspaceOf(env), threads: env.threads };
        let endChild: (() => Promise<void>) | undefined;
        const out = env.txns.tx("tool_call", (db) => {
          const t = threadOf(db, p.thread_id);
          endChild = cancelThreadTx(deps, db, t, "operator", () => {
            writeAudit(db, env.clock, {
              actor: "operator",
              origin: "operator",
              action: "thread_cancel",
              subject: t.id,
              detail: { from: t.state },
            });
            addHint(
              inboxCtx(env, db),
              { origin: "projectd", threadId: t.id, text: `t${t.seq} was cancelled by the operator.` },
              digestLimits(env),
            );
          });
          return { thread_id: t.id, state: "cancelled" as const };
        });
        env.background(`cancel:${p.thread_id}`, finishCancel(deps, p.thread_id, endChild));
        return out;
      },
    }),
  );

  table.set(
    "thread.close",
    defineMethod({
      gate: "ancestry",
      params: ThreadCloseParams,
      handle: (_ctx, p): ThreadLifecycleResult => {
        const env = envOf(source);
        const deps = { clock: env.clock, workspace: workspaceOf(env), threads: env.threads };
        const deleteBranch = p.delete_branch === true;
        const out = env.txns.tx("tool_call", (db) => {
          const t = threadOf(db, p.thread_id);
          const branch = closeThreadTx(deps, db, t, { deleteBranch, cause: "operator" });
          writeAudit(db, env.clock, {
            actor: "operator",
            origin: "operator",
            action: "thread_close",
            subject: t.id,
            detail: { from: t.state, delete_branch: deleteBranch },
          });
          return { thread_id: t.id, state: "closed" as const, ...(branch === null ? {} : { branch }) };
        });
        env.background(`close:${p.thread_id}`, finishClose(deps, p.thread_id));
        return out;
      },
    }),
  );

  table.set(
    "thread.restart",
    defineMethod({
      gate: "ancestry",
      params: ThreadRestartParams,
      handle: (_ctx, p): ThreadLifecycleResult => {
        const env = envOf(source);
        const out = env.txns.tx("tool_call", (db) => {
          const t = threadOf(db, p.thread_id);
          // T26 is for a `failed` thread; a `waiting_coordinator` one is the coordinator's to resume (T17).
          if (t.state !== "failed") {
            throw new PpError("E_STATE", `t${t.seq} is ${t.state}; only a failed thread restarts`, { state: t.state });
          }
          db.prepare("UPDATE threads SET restarts_used = 0, free_resumes = 0 WHERE id = ?").run(t.id);
          transitionThread(db, env.clock, { threadId: t.id, row: "T26", to: "ready", cause: null });
          // Its "restart t<n>?" card (T25) is moot now; a late answer finds it cancelled.
          cancelThreadCards(db, env.clock.wallMs(), t.id);
          enqueueEvent(inboxCtx(env, db), {
            kind: "notice",
            target: t.id as EventTarget,
            payload: { text: "operator: restart" },
          });
          writeAudit(db, env.clock, {
            actor: "operator",
            origin: "operator",
            action: "thread_restart",
            subject: t.id,
            detail: { from: t.state },
          });
          return { thread_id: t.id, state: "ready" as const };
        });
        env.onReady?.();
        env.threads()?.kick();
        return out;
      },
    }),
  );
  return table;
}
