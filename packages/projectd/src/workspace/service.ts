// Workspace operations (02 §1.4, §5, §7.1; D67, D68, D39): projectd's own external operations around the
// `WorkspaceProvider`. Each one is bracketed: Txn 1 records the operation `pending` with its intent (inside the
// transaction of `thread_start`, of the terminal transition or of close, so the intent and the state change commit
// together), the provider effect runs outside any transaction, and Txn 2 records the outcome. The startup reconciler
// (02 §4 step 6) settles whatever a crash left `pending`.
//
// Thread transitions stay with the thread state machine: it passes the hooks for `int.workspace_ready` (T31),
// `int.workspace_failed` (T30) and the T27 close that `tm.retention` fires.

import { PpError } from "@pp/protocol";
import { writeAudit } from "../audit/audit.ts";
import type { Clock } from "../clock/index.ts";
import type { IdGen } from "../ids.ts";
import { postOperator } from "../inbox/posts.ts";
import { type Operations, sysScope } from "../ops/operations.ts";
import type { Db } from "../store/db.ts";
import type { TxnOp, Txns } from "../store/txn.ts";
import { hasOpenRun, releaseShared, retentionDue, snapshotSkipped, type WorkspaceRow, workspaceRow } from "./rows.ts";
import type {
  CreateIntent,
  DiffStatResult,
  ProbeKind,
  ProbeResult,
  PushIntent,
  RemoveIntent,
  SnapshotIntent,
  SnapshotResult,
  WorkspacePlan,
  WorkspaceProvider,
} from "./types.ts";

export interface WorkspaceHooks {
  /** `int.workspace_ready` (T31), inside the transaction that sets the workspace `active`. */
  ready(db: Db, threadId: string): void;
  /** `int.workspace_failed` (T30: thread `failed`, brief superseded, post, hint), inside the op's failure txn. */
  failed(db: Db, threadId: string, error: string): void;
  /** T27 by `tm.retention`: closes the thread if it is still terminal; `false` leaves it alone. */
  retentionClose(db: Db, threadId: string): boolean;
}

export interface WorkspaceLimits {
  snapshotMaxFiles: number;
  snapshotMaxBytes: number;
}

export interface WorkspaceServiceDeps {
  /** Reads outside transactions (single writer: projectd); every write goes through `txns`. */
  db: Db;
  txns: Txns;
  ops: Operations;
  clock: Clock;
  ids: IdGen;
  provider: WorkspaceProvider;
  hooks: WorkspaceHooks;
  /** `workspace.snapshot_max_files` / `.snapshot_max_bytes` (live). */
  limits: () => WorkspaceLimits;
  /** `channels.ntfy.enabled`. */
  push?: () => boolean;
}

export type DeliverOutcome = { pushedSha: string; replayed: boolean } | { pushError: string };

export interface DeliverPreview {
  branch: string;
  baseSha: string;
  sha: string;
  diff: DiffStatResult;
  skipped?: { files: number; bytes: number };
  pushedSha?: string;
}

export interface ReconcileSummary {
  done: number;
  failed: number;
  uncertain: number;
}

const WORKSPACE_OPS: readonly ProbeKind[] = ["worktree_create", "worktree_snapshot", "worktree_remove", "branch_push"];

interface PendingOp {
  id: string;
  tool: ProbeKind;
  intent: string | null;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class WorkspaceService {
  private readonly d: WorkspaceServiceDeps;
  private readonly inflight = new Map<string, Promise<unknown>>();

  constructor(deps: WorkspaceServiceDeps) {
    this.d = deps;
  }

  /** Before `thread_start`'s transaction (D68): names, base sha and the dirty-base warning (D27). Reads only. */
  inspect(
    t: Parameters<WorkspaceProvider["inspect"]>[0],
    base: Parameters<WorkspaceProvider["inspect"]>[1] = {},
  ): Promise<WorkspacePlan> {
    return this.d.provider.inspect(t, base);
  }

  /**
   * Inside `thread_start`'s transaction (02 §7.1, D68, D76): `worktree` → row `creating` + `sys:worktree_create:<tid>`
   * `pending`; `none` → row `active`; `shared` → no row until admission. A restart (T26) after a failed add calls it
   * again and arms the same operation once more.
   */
  register(db: Db, threadId: string, plan: WorkspacePlan): { opId?: string } {
    if (plan.kind === "shared") return {};
    if (plan.kind === "none") {
      db.prepare(
        `INSERT INTO workspaces (thread_id, kind, path, status) VALUES (?, 'none', ?, 'active')
         ON CONFLICT (thread_id) DO NOTHING`,
      ).run(threadId, plan.cwd);
      return {};
    }
    if (plan.branch === undefined || plan.baseSha === undefined) {
      throw new PpError("E_INTERNAL", `worktree plan for ${threadId} lacks a branch or base sha`);
    }
    db.prepare(
      `INSERT INTO workspaces (thread_id, kind, path, branch, base_ref, base_sha, base_dirty, status)
       VALUES (?, 'worktree', ?, ?, ?, ?, ?, 'creating') ON CONFLICT (thread_id) DO NOTHING`,
    ).run(threadId, plan.cwd, plan.branch, plan.baseRef ?? null, plan.baseSha, plan.baseDirty ? 1 : 0);
    const intent: CreateIntent = { threadId, path: plan.cwd, branch: plan.branch, baseSha: plan.baseSha };
    const { opId } = this.d.ops.beginPending(
      db,
      {
        scope: sysScope("worktree_create", threadId),
        tool: "worktree_create",
        actor: "projectd",
        args: { thread_id: threadId },
        identity: { thread_id: threadId },
      },
      intent,
    );
    db.prepare(`UPDATE workspaces SET op_id = ? WHERE thread_id = ?`).run(opId, threadId);
    return { opId };
  }

  /** After `thread_start` returned: `git worktree add` for the pending operation (D68). */
  async create(threadId: string): Promise<"active" | "failed" | "none"> {
    const op = this.pendingOp("worktree_create", sysScope("worktree_create", threadId));
    if (op === undefined) return "none";
    return (await this.runOp(op)) === "done" ? "active" : "failed";
  }

  /**
   * Inside the terminal transaction (O1, O2, T24; D67): a `worktree` gets its `worktree_snapshot` op `pending`, run
   * by `snapshot()` after `int.reaped`; a `shared` workspace becomes `kept`, which releases the lease (D76).
   */
  terminal(db: Db, threadId: string): { snapshotOpId?: string } {
    const row = workspaceRow(db, threadId);
    if (row === undefined) return {};
    if (row.kind === "shared") {
      releaseShared(db, threadId);
      return {};
    }
    if (row.kind !== "worktree" || row.status !== "active" || row.branch === null) return {};
    const thread = db.prepare(`SELECT run_gen FROM threads WHERE id = ?`).get(threadId) as
      { run_gen: number } | undefined;
    const runGen = thread?.run_gen ?? 0;
    const limits = this.d.limits();
    const intent: SnapshotIntent = {
      threadId,
      path: row.path,
      branch: row.branch,
      maxFiles: limits.snapshotMaxFiles,
      maxBytes: limits.snapshotMaxBytes,
    };
    // One snapshot per terminal state: a restart (T26) and a later terminal state dispatch again (new run_gen).
    const { opId } = this.d.ops.beginPending(
      db,
      {
        scope: sysScope("worktree_snapshot", threadId),
        tool: "worktree_snapshot",
        actor: "projectd",
        args: { thread_id: threadId, run_gen: runGen },
        identity: { thread_id: threadId, run_gen: runGen },
      },
      intent,
    );
    return { snapshotOpId: opId };
  }

  /** After `int.reaped` (D67): the pending snapshot; `E_STATE` while a child run of the thread is still open. */
  async snapshot(threadId: string): Promise<SnapshotResult | undefined> {
    const op = this.pendingOp("worktree_snapshot", sysScope("worktree_snapshot", threadId));
    if (op === undefined) return undefined;
    if (hasOpenRun(this.d.db, threadId)) {
      throw new PpError("E_STATE", `${threadId}: the snapshot waits until the child is reaped (D67)`);
    }
    await this.runOp(op);
    const row = this.d.db.prepare(`SELECT status, result FROM operations WHERE id = ?`).get(op.id) as {
      status: string;
      result: string | null;
    };
    return row.status === "done" && row.result !== null ? (JSON.parse(row.result) as SnapshotResult) : undefined;
  }

  /**
   * `pp deliver` (D39, D280: the only push projectd makes; `deliver.push` is gone): a plain push of the deliverable branch from projectd's
   * environment (D34). Only `worktree` workspaces of `done` or `closed` threads push. A failure leaves the thread
   * as it is, stores the error on the op and posts a notice; it is retried only by another `pp deliver` (FB25).
   */
  async deliver(
    threadId: string,
    opts: { remote: string; sha?: string; actor?: "projectd" | "operator"; notify?: boolean },
  ): Promise<DeliverOutcome> {
    const { row } = this.deliverable(threadId, opts.remote);
    const branch = row.branch ?? "";
    const sha = opts.sha ?? row.snapshot_sha ?? row.head_sha;
    if (sha === null) throw new PpError("E_STATE", `${threadId} has no recorded deliverable yet`);
    // D280: already on the remote (a thread pushed it, or an earlier deliver did): nothing to push.
    if (
      (row.pushed_sha === sha && row.push_remote === opts.remote) ||
      (sha === (row.snapshot_sha ?? row.head_sha) && (await this.observe(threadId, opts.remote)))
    ) {
      return { pushedSha: sha, replayed: true };
    }
    const intent: PushIntent = { threadId, remote: opts.remote, branch, sha };
    let effectError: string | undefined;
    try {
      const out = await this.d.ops.runExternal(
        "branch_push",
        {
          scope: `sys:deliver:${threadId}:${sha}`,
          tool: "branch_push",
          actor: opts.actor ?? "projectd",
          args: { remote: intent.remote, branch: intent.branch, sha },
          identity: { remote: intent.remote, branch: intent.branch, sha },
        },
        {
          intent: () => intent,
          effect: async (i, opId) => {
            try {
              return await this.d.provider.push(i, opId);
            } catch (err) {
              effectError = errorText(err);
              throw err;
            }
          },
          complete: (tx, eff, i, opId) => {
            this.recordPushed(tx, i, eff.pushedSha, opId, opts.notify === true);
            return { pushedSha: eff.pushedSha };
          },
        },
      );
      return { pushedSha: out.result.pushedSha, replayed: out.replayed };
    } catch (err) {
      if (effectError === undefined) throw err;
      const error = effectError;
      this.d.txns.tx("branch_push", (tx) =>
        this.post(tx, `delivery of ${threadId} failed: ${error}; retry with \`pp deliver ${threadId}\``),
      );
      return { pushError: error };
    }
  }

  /**
   * D274: one read-only `git ls-remote` of the thread's branch at `done`. When the remote shows it at the recorded
   * sha (the thread pushed it itself, or `pp deliver` did), `pushed_sha` is set: an "observed" fact, not a claim.
   * Never writes to the remote; a failed or inconclusive probe changes nothing.
   */
  async observe(threadId: string, remote: string): Promise<boolean> {
    if (remote === "none") return false;
    const row = workspaceRow(this.d.db, threadId);
    if (row === undefined || row.kind !== "worktree" || row.branch === null) return false;
    const sha = row.snapshot_sha ?? row.head_sha;
    if (sha === null || row.pushed_sha === sha) return false;
    let seen: ProbeResult;
    try {
      seen = await this.d.provider.probe({
        kind: "branch_push",
        opId: `observe:${threadId}`,
        intent: { threadId, remote, branch: row.branch, sha },
      });
    } catch {
      return false;
    }
    if (seen !== "done") return false;
    const branch = row.branch;
    this.d.txns.tx("branch_push", (db) => {
      db.prepare(`UPDATE workspaces SET pushed_sha = ?, push_remote = ? WHERE thread_id = ?`).run(
        sha,
        remote,
        threadId,
      );
      writeAudit(db, this.d.clock, {
        actor: "projectd",
        action: "branch_observed",
        subject: threadId,
        detail: { remote, branch, sha },
      });
    });
    return true;
  }

  /** The preconditions of a push (D39): a `done` or `closed` thread with a `worktree` branch and a real remote. */
  private deliverable(threadId: string, remote: string): { row: WorkspaceRow } {
    const db = this.d.db;
    const thread = db.prepare(`SELECT state FROM threads WHERE id = ?`).get(threadId) as { state: string } | undefined;
    if (thread === undefined) throw new PpError("E_NOT_FOUND", `no thread ${threadId}`);
    const row = workspaceRow(db, threadId);
    if (row === undefined || row.kind !== "worktree" || row.branch === null) {
      throw new PpError("E_NOT_ALLOWED", `${threadId} has no worktree branch; shared and none workspaces never push`);
    }
    if (thread.state !== "done" && thread.state !== "closed") {
      throw new PpError("E_STATE", `${threadId} is ${thread.state}; only done or closed threads are delivered`);
    }
    if (remote === "none") throw new PpError("E_NOT_ALLOWED", "workspace.push_remote is none");
    return { row };
  }

  /**
   * What `pp deliver` shows before it asks (D194): the branch, the sha a push would send, its diff stat against the
   * base, and the uncommitted files the snapshot cap left out. Reads only.
   */
  async preview(threadId: string, remote: string): Promise<DeliverPreview> {
    this.deliverable(threadId, remote);
    await this.observe(threadId, remote);
    const row = workspaceRow(this.d.db, threadId) as WorkspaceRow;
    const sha = row.snapshot_sha ?? row.head_sha;
    if (sha === null || row.base_sha === null)
      throw new PpError("E_STATE", `${threadId} has no recorded deliverable yet`);
    const diff = await this.d.provider.diffStat({ baseSha: row.base_sha, sha });
    const skipped = snapshotSkipped(this.d.db, threadId);
    return {
      branch: row.branch ?? "",
      baseSha: row.base_sha,
      sha,
      diff,
      ...(skipped === undefined ? {} : { skipped }),
      ...(row.pushed_sha === null ? {} : { pushedSha: row.pushed_sha }),
    };
  }

  /**
   * Inside the close transaction (T27) or a linked follow-up's start for its parent (D11, `superseded`): the
   * `worktree_remove` op `pending`; `remove()` runs it. The branch is kept unless `deleteBranch`.
   */
  close(db: Db, threadId: string, opts: { deleteBranch: boolean; superseded?: boolean }): { opId?: string } {
    const row = workspaceRow(db, threadId);
    if (row === undefined || row.kind !== "worktree" || row.branch === null) return {};
    if (row.status === "removed" || row.status === "orphaned") return {};
    if (opts.superseded === true) {
      db.prepare(`UPDATE workspaces SET status = 'superseded' WHERE thread_id = ?`).run(threadId);
    }
    const intent: RemoveIntent = { threadId, path: row.path, branch: row.branch, deleteBranch: opts.deleteBranch };
    const { opId } = this.d.ops.beginPending(
      db,
      {
        scope: sysScope("worktree_remove", threadId),
        tool: "worktree_remove",
        actor: "projectd",
        args: { thread_id: threadId, delete_branch: opts.deleteBranch },
        identity: { thread_id: threadId },
      },
      intent,
    );
    return { opId };
  }

  /** The pending `worktree_remove` of `close()`. */
  async remove(threadId: string): Promise<"removed" | "failed" | "none"> {
    const op = this.pendingOp("worktree_remove", sysScope("worktree_remove", threadId));
    if (op === undefined) return "none";
    return (await this.runOp(op)) === "done" ? "removed" : "failed";
  }

  /**
   * `tm.retention` (01 T27): every terminal thread whose `workspace.retention_days` ran out is closed through the
   * state machine's hook and its worktree removed (branch kept). Returns the closed thread ids.
   */
  async sweepRetention(retentionDays: number): Promise<string[]> {
    const due = retentionDue(this.d.db, this.d.clock.wallMs(), retentionDays);
    const closed: string[] = [];
    for (const threadId of due) {
      const ok = this.d.txns.tx("snapshot", (db) => {
        if (!this.d.hooks.retentionClose(db, threadId)) return false;
        writeAudit(db, this.d.clock, { actor: "projectd", action: "retention_close", subject: threadId });
        this.close(db, threadId, { deleteBranch: false });
        return true;
      });
      if (!ok) continue;
      closed.push(threadId);
      await this.remove(threadId);
    }
    return closed;
  }

  /**
   * Startup step 6 (02 §4) for the workspace kinds, oldest first: probe, then settle. `worktree_create`,
   * `worktree_snapshot` and `worktree_remove` run their idempotent effect again (proven done → it finds the work
   * done; not done → it repairs and does it). `branch_push` is never pushed at startup (D39, D69). A failed probe makes
   * the operation `uncertain`.
   */
  async reconcile(): Promise<ReconcileSummary> {
    const placeholders = WORKSPACE_OPS.map(() => "?").join(", ");
    const pending = this.d.db
      .prepare(
        `SELECT id, tool, intent FROM operations WHERE status = 'pending' AND tool IN (${placeholders})
         ORDER BY created_at, id`,
      )
      .all(...WORKSPACE_OPS) as PendingOp[];
    const summary: ReconcileSummary = { done: 0, failed: 0, uncertain: 0 };
    for (const op of pending) {
      const probe = await this.d.provider.probe({
        kind: op.tool,
        opId: op.id,
        intent: JSON.parse(op.intent ?? "null"),
      } as Parameters<WorkspaceProvider["probe"]>[0]);
      if (probe === "unknown") {
        this.d.txns.tx(txnOpOf(op.tool), (db) => this.d.ops.markUncertain(db, op.id, "reconciler probe failed"));
        summary.uncertain++;
        continue;
      }
      if (op.tool === "branch_push") {
        const intent = JSON.parse(op.intent ?? "null") as PushIntent;
        this.d.txns.tx("branch_push", (db) => {
          if (probe === "done") {
            this.d.ops.settle(db, op.id, { status: "done", result: { pushedSha: intent.sha } }, "reconciler");
            this.recordPushed(db, intent, intent.sha, op.id, true);
          } else {
            this.d.ops.settle(
              db,
              op.id,
              { status: "failed", error: "interrupted by a projectd restart" },
              "reconciler",
            );
            this.post(db, `delivery of ${intent.threadId} interrupted; run \`pp deliver ${intent.threadId}\``, op.id);
          }
        });
        summary[probe === "done" ? "done" : "failed"]++;
        continue;
      }
      summary[(await this.runOp(op, "reconciler")) === "done" ? "done" : "failed"]++;
    }
    return summary;
  }

  private pendingOp(tool: ProbeKind, scope: string): PendingOp | undefined {
    return this.d.db
      .prepare(
        `SELECT id, tool, intent FROM operations WHERE scope = ? AND tool = ? AND status = 'pending'
         ORDER BY created_at DESC, id DESC LIMIT 1`,
      )
      .get(scope, tool) as PendingOp | undefined;
  }

  /** Runs one pending create/snapshot/remove op (effect → Txn 2); a concurrent call waits for the same run. */
  private runOp(op: PendingOp, resolvedBy?: "reconciler"): Promise<"done" | "failed"> {
    const running = this.inflight.get(op.id);
    if (running !== undefined) return running as Promise<"done" | "failed">;
    const run = this.execute(op, resolvedBy).finally(() => this.inflight.delete(op.id));
    this.inflight.set(op.id, run);
    return run;
  }

  private async execute(op: PendingOp, resolvedBy?: "reconciler"): Promise<"done" | "failed"> {
    const txnOp = txnOpOf(op.tool);
    // Txn 1 re-reads the row: the op may have been settled since it was listed.
    return this.d.txns.external(txnOp, {
      txn1: (db) => {
        const row = db.prepare(`SELECT status, intent FROM operations WHERE id = ?`).get(op.id) as
          { status: string; intent: string | null } | undefined;
        return row?.status === "pending" ? (JSON.parse(row.intent ?? "null") as unknown) : undefined;
      },
      effect: async (intent): Promise<{ ok: true; value: unknown } | { ok: false; error: string } | undefined> => {
        if (intent === undefined) return undefined;
        try {
          return { ok: true, value: await this.effectOf(op, intent) };
        } catch (err) {
          return { ok: false, error: errorText(err) };
        }
      },
      txn2: (db, out, intent) => {
        if (out === undefined) return "done";
        if (!out.ok) {
          this.d.ops.settle(db, op.id, { status: "failed", error: out.error }, resolvedBy);
          this.onFailed(db, op, intent, out.error);
          return "failed";
        }
        this.d.ops.settle(db, op.id, { status: "done", result: out.value ?? {} }, resolvedBy);
        this.onDone(db, op, intent, out.value);
        return "done";
      },
    });
  }

  private effectOf(op: PendingOp, intent: unknown): Promise<unknown> {
    const p = this.d.provider;
    switch (op.tool) {
      case "worktree_create":
        return p.prepare(intent as CreateIntent, op.id);
      case "worktree_snapshot":
        return p.snapshot(intent as SnapshotIntent, op.id);
      case "worktree_remove":
        return p.cleanup(intent as RemoveIntent, op.id);
      case "branch_push":
        throw new PpError("E_INTERNAL", "branch_push runs through deliver()");
    }
  }

  private onDone(db: Db, op: PendingOp, intent: unknown, value: unknown): void {
    const { clock } = this.d;
    switch (op.tool) {
      case "worktree_create": {
        const { threadId } = intent as CreateIntent;
        const changed = db
          .prepare(`UPDATE workspaces SET status = 'active' WHERE thread_id = ? AND status = 'creating'`)
          .run(threadId).changes;
        if (changed === 1) {
          writeAudit(db, clock, { actor: "projectd", action: "workspace_ready", subject: threadId, opId: op.id });
          this.d.hooks.ready(db, threadId);
        }
        return;
      }
      case "worktree_snapshot": {
        const { threadId } = intent as SnapshotIntent;
        const r = value as SnapshotResult;
        db.prepare(`UPDATE workspaces SET head_sha = ?, snapshot_sha = ? WHERE thread_id = ?`).run(
          r.headSha,
          r.snapshotSha ?? null,
          threadId,
        );
        writeAudit(db, clock, {
          actor: "projectd",
          action: "snapshot",
          subject: threadId,
          opId: op.id,
          detail: { ...r },
        });
        if (r.skipped !== undefined) {
          this.post(
            db,
            `${threadId}: snapshot skipped: ${r.skipped.files} changed files, ${r.skipped.bytes} bytes are over ` +
              `the cap (workspace.snapshot_max_files / snapshot_max_bytes); the worktree is kept as it is.`,
            op.id,
          );
        }
        return;
      }
      case "worktree_remove": {
        const { threadId } = intent as RemoveIntent;
        db.prepare(`UPDATE workspaces SET status = 'removed', removed_at = ? WHERE thread_id = ?`).run(
          clock.wallMs(),
          threadId,
        );
        writeAudit(db, clock, { actor: "projectd", action: "workspace_removed", subject: threadId, opId: op.id });
        return;
      }
      case "branch_push":
        return;
    }
  }

  private onFailed(db: Db, op: PendingOp, intent: unknown, error: string): void {
    switch (op.tool) {
      case "worktree_create":
        this.d.hooks.failed(db, (intent as CreateIntent).threadId, error);
        return;
      case "worktree_snapshot":
        this.post(
          db,
          `${(intent as SnapshotIntent).threadId}: snapshot failed: ${error}; the worktree is kept.`,
          op.id,
        );
        return;
      case "worktree_remove": {
        const i = intent as RemoveIntent;
        this.post(db, `${i.threadId}: the worktree could not be removed: ${error}; it is kept at ${i.path}.`, op.id);
        return;
      }
      case "branch_push":
        return;
    }
  }

  private recordPushed(db: Db, intent: PushIntent, sha: string, opId: string, notify: boolean): void {
    db.prepare(`UPDATE workspaces SET pushed_sha = ?, push_remote = ? WHERE thread_id = ?`).run(
      sha,
      intent.remote,
      intent.threadId,
    );
    writeAudit(db, this.d.clock, {
      actor: "projectd",
      action: "branch_pushed",
      subject: intent.threadId,
      opId,
      detail: { remote: intent.remote, branch: intent.branch, sha },
    });
    if (notify) this.post(db, `${intent.threadId} delivered: ${sha}`, opId);
  }

  private post(db: Db, text: string, opId?: string): void {
    postOperator(
      { db, clock: this.d.clock, ids: this.d.ids, push: this.d.push?.() ?? false },
      { kind: "notice", text, ...(opId === undefined ? {} : { opId }) },
    );
  }
}

/** The 02 §7.1 row kind (fault point, 04 §8.2) of each workspace operation. */
function txnOpOf(tool: ProbeKind): TxnOp {
  switch (tool) {
    case "worktree_create":
      return "worktree_create";
    case "branch_push":
      return "branch_push";
    case "worktree_snapshot":
    case "worktree_remove":
      return "snapshot";
  }
}
