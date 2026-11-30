// `thread_start` (01 T1, 02 §7.1 `thread_start`, D68, D11, D52): the workspace is inspected before the transaction
// (reads only: base sha and the dirty-base warning, D27/D100), then one transaction inserts the thread `queued`, its
// brief (with a follow-up's parent facts, D301), its `workspaces` row and, for a worktree, the
// `sys:worktree_create:<tid>` operation `pending`, and acks. The tool returns at once; projectd adds the worktree
// afterwards (T31 `active`, or T30 `failed` + post + hint).
// Guards: model in `models.allowed.<type>`, `follows` is `done`/`failed`, fewer than `threads.starts_per_24h` starts in
// the rolling 24 h (else `E_OVER_LIMIT` and one operator post per full window, D118).

import { PpError, type ToolArgs } from "@pp/protocol";
import { writeAudit } from "../../audit/audit.ts";
import { postOperator } from "../../inbox/posts.ts";
import { enqueueEvent } from "../../inbox/events.ts";
import { linkRequest } from "../../requests/store.ts";
import { digestOf } from "../../ops/canonical.ts";
import { identityOf } from "../../ops/identity.ts";
import type { Db } from "../../store/db.ts";
import { markAdmissible } from "../../store/txn.ts";
import { type BriefPayload, parentFacts } from "../../thread/brief.ts";
import { getThread } from "../../thread/state.ts";
import { auditStateChange } from "../../trace/schema.ts";
import { workspaceRow } from "../../workspace/rows.ts";
import type { WorkspacePlan } from "../../workspace/types.ts";
import type { ToolRun } from "../tools.ts";
import { ack, ackAgain, background, checkAcks, fence, inboxCtx, opCall, type ThreadToolsEnv } from "./env.ts";

const DAY_MS = 86_400_000;

/** Thread numbers handed to an `inspect` in flight, so two concurrent starts never name the same worktree. */
export class SeqReservations {
  private readonly held = new Set<number>();

  reserve(db: Db): number {
    const max = (db.prepare("SELECT coalesce(max(seq), 0) AS m FROM threads").get() as { m: number }).m;
    const seq = Math.max(max, ...this.held) + 1;
    this.held.add(seq);
    return seq;
  }

  release(seq: number): void {
    this.held.delete(seq);
  }
}

interface Parent {
  id: string;
  seq: number;
  branch: string | undefined;
}

function checkModel(env: ThreadToolsEnv, args: ToolArgs<"thread_start">): void {
  if (args.model === undefined) return;
  const allowed = env.config.get(`models.allowed.${args.type}`) as readonly string[];
  if (!allowed.includes(args.model)) {
    throw new PpError("E_NOT_ALLOWED", `model ${args.model} is not in models.allowed.${args.type}`, {
      allowed: [...allowed],
    });
  }
}

/** D11: a follow-up of a `done` or `failed` thread starts from its branch tip, after its snapshot. */
async function parentOf(env: ThreadToolsEnv, follows: string | undefined): Promise<Parent | undefined> {
  if (follows === undefined) return undefined;
  const t = getThread(env.db, follows);
  if (t === undefined) throw new PpError("E_NOT_FOUND", `no thread ${follows}`);
  if (t.state !== "done" && t.state !== "failed") {
    throw new PpError("E_STATE", `follows: ${follows} is ${t.state}; only a done or failed thread can be followed`, {
      state: t.state,
    });
  }
  // The snapshot the parent's terminal state left pending (D67) holds the work the follow-up builds on.
  await env.workspace.snapshot(follows);
  const ws = workspaceRow(env.db, follows);
  return { id: follows, seq: t.seq, branch: ws?.kind === "worktree" ? (ws.branch ?? undefined) : undefined };
}

/** Rolling-window starts (D52, D118): the count, and the time the oldest counted start leaves the window. */
function startsInWindow(db: Db, now: number): { count: number; oldest: number | null; newest: number | null } {
  const r = db
    .prepare("SELECT count(*) AS n, min(created_at) AS lo, max(created_at) AS hi FROM threads WHERE created_at > ?")
    .get(now - DAY_MS) as { n: number; lo: number | null; hi: number | null };
  return { count: r.n, oldest: r.lo, newest: r.hi };
}

/**
 * The refusal of a start over the budget: one operator post per full window, i.e. the first refusal after the
 * newest counted start (D118). Returns the message for the tool error.
 */
function refuseStart(env: ThreadToolsEnv, db: Db, limit: number, w: ReturnType<typeof startsInWindow>): string {
  const until = (w.oldest ?? env.clock.wallMs()) + DAY_MS;
  const text =
    `Thread starts paused until ${new Date(until).toISOString()}: ${w.count} started in 24 h; ` +
    "raise `threads.starts_per_24h`";
  const posted = db.prepare("SELECT 1 FROM audit WHERE action = 'start_budget_posted' AND at >= ?").get(w.newest ?? 0);
  writeAudit(db, env.clock, {
    actor: "projectd",
    action: posted === undefined ? "start_budget_posted" : "start_budget_refused",
    detail: { count: w.count, limit, until },
  });
  if (posted === undefined) postOperator(inboxCtx(env, db), { kind: "notice", text });
  return `${w.count} threads started in the last 24 h (threads.starts_per_24h = ${limit}); next start after ${new Date(until).toISOString()}`;
}

function workspaceResult(plan: WorkspacePlan) {
  return {
    kind: plan.kind,
    status: plan.kind === "worktree" ? ("creating" as const) : ("active" as const),
    ...(plan.branch === undefined ? {} : { branch: plan.branch }),
    ...(plan.baseSha === undefined ? {} : { base_sha: plan.baseSha }),
    base_dirty: plan.baseDirty,
    dirty_count: plan.dirtyCount,
    includes_uncommitted: false as const,
  };
}

export function threadStartHandler(env: ThreadToolsEnv) {
  const seqs = new SeqReservations();
  return async (raw: Readonly<Record<string, unknown>>, run: ToolRun): Promise<unknown> => {
    const args = raw as ToolArgs<"thread_start">;
    // The cheap refusals come before any git read: acks (FS-14), model, follows. An identical repeat (02 §2) skips
    // the ack check (its ids may be from an earlier dispatch of the scope) and the start budget.
    const known = () =>
      env.db
        .prepare("SELECT 1 FROM operations WHERE scope = ? AND tool = 'thread_start' AND identity_digest = ?")
        .get(run.scope, digestOf(identityOf("thread_start", raw))) !== undefined;
    if (!known()) checkAcks(env.db, run, "thread_start", args.event_ids);
    checkModel(env, args);
    const parent = await parentOf(env, args.follows);
    const seq = seqs.reserve(env.db);
    const threadId = `t${seq}`;
    try {
      const plan = await env.workspace.inspect(
        { threadId, type: args.type, title: args.title },
        {
          ...(args.base === undefined ? {} : { ref: args.base }),
          ...(parent?.branch === undefined ? {} : { followsBranch: parent.branch }),
        },
      );
      let removeParent = false as boolean;
      const out = env.txns.tx("thread_start", (db) => {
        fence(env, run);
        const ctx = inboxCtx(env, db);
        const call = opCall("thread_start", raw, run);
        // D276: `"none"` (the default) skips the starts guard and its first-refusal post.
        const startsLimit = env.config.get("threads.starts_per_24h");
        if (!known() && typeof startsLimit === "number") {
          const w = startsInWindow(db, env.clock.wallMs());
          if (w.count >= startsLimit) return { refused: refuseStart(env, db, startsLimit, w) };
        }
        const r = env.ops.runDb(db, call, (opId) => {
          if (getThread(db, threadId) !== undefined) {
            throw new PpError("E_INTERNAL", `thread ${threadId} exists already`);
          }
          const now = env.clock.wallMs();
          const cause = plan.kind === "worktree" ? "workspace_creating" : null;
          db.prepare(
            `INSERT INTO threads (id, seq, title, type, brief, model, state, state_cause, state_since, cause_first_at,
               parent_thread_id, deadline_ms, created_op_id, created_at)
             VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?)`,
          ).run(
            threadId,
            seq,
            args.title,
            args.type,
            args.brief,
            args.model ?? null,
            cause,
            now,
            cause === null ? null : now,
            parent?.id ?? null,
            env.config.durationMs(`limits.${args.type}.deadline`),
            opId,
            now,
          );
          markAdmissible(db);
          auditStateChange(db, env.clock, {
            machine: "thread",
            subject: threadId,
            from: "none",
            to: "queued",
            cause: "T1",
          });
          if (args.model !== undefined && args.model !== env.config.string(`models.default.${args.type}`)) {
            // P66: a model override is audited.
            writeAudit(db, env.clock, {
              actor: "coordinator",
              action: "model_override",
              subject: threadId,
              opId,
              detail: { model: args.model, default: env.config.string(`models.default.${args.type}`) },
            });
          }
          // D273: the operator's request this thread serves, with the outcomes they asked for.
          linkRequest(db, env.clock, {
            threadId,
            follows: parent?.id,
            dispatchId: run.dispatchId,
            outcomes: args.outcomes,
          });
          // D300/D301: the payload also carries what the pinned `brief` and `parent-thread` sections render.
          const brief: BriefPayload = {
            text: args.brief,
            ...(args.outcomes === undefined ? {} : { outcomes: args.outcomes }),
            ...(parent === undefined ? {} : { parent: parentFacts(db, parent.id) }),
          };
          enqueueEvent(ctx, { kind: "brief", target: `t${seq}`, payload: brief });
          env.workspace.register(db, threadId, plan);
          // D11: the parent's branch holds everything; its worktree is superseded and removed.
          if (parent !== undefined) {
            removeParent =
              env.workspace.close(db, parent.id, { deleteBranch: false, superseded: true }).opId !== undefined;
          }
          const unacked = ack(ctx, run, "thread_start", args.event_ids, opId);
          return { thread_id: threadId, state: "queued" as const, unacked, workspace: workspaceResult(plan) };
        });
        if (!r.replayed) return { started: r.result };
        return { replay: { ...r.result, unacked: ackAgain(ctx, run, "thread_start", args.event_ids, r.opId) } };
      });
      if ("refused" in out) throw new PpError("E_OVER_LIMIT", out.refused);
      if ("replay" in out) return { ...out.replay, replayed: true };
      if (plan.kind === "worktree") {
        // D68: projectd's own operation, after the call returned; T31 kicks admission, T30 fails the thread.
        background(env, `worktree_create:${threadId}`, () => env.workspace.create(threadId));
      } else {
        env.threads()?.kick();
      }
      if (removeParent && parent !== undefined) {
        const pid = parent.id;
        background(env, `worktree_remove:${pid}`, () => env.workspace.remove(pid));
      }
      return { ...out.started, replayed: false };
    } finally {
      seqs.release(seq);
    }
  };
}
