// A migrated project.db plus a WorkspaceService over a given provider, with recording hooks that stand in for the
// thread state machine (T27, T30, T31).

import { join } from "node:path";
import { createIdGen } from "../src/ids.ts";
import { Operations } from "../src/ops/operations.ts";
import { type Db, openProjectDb } from "../src/store/db.ts";
import { Txns } from "../src/store/txn.ts";
import { FakeClock } from "../src/testing/clock.ts";
import { WorkspaceService } from "../src/workspace/service.ts";
import type { WorkspacePlan, WorkspaceProvider } from "../src/workspace/types.ts";
import { tempDir } from "./helpers.ts";

export interface WsStore {
  db: Db;
  clock: FakeClock;
  txns: Txns;
  ops: Operations;
  svc: WorkspaceService;
  ready: string[];
  failed: { threadId: string; error: string }[];
  limits: { snapshotMaxFiles: number; snapshotMaxBytes: number };
  /** Inserts thread t<seq> (`code` unless given) in `queued`. */
  thread(seq: number, type?: "code" | "readonly"): string;
  /** thread_start's transaction: the thread row and `register` together. */
  start(seq: number, plan: WorkspacePlan, type?: "code" | "readonly"): { threadId: string; opId?: string };
  /** A child run of the thread in `streaming` (the slot), or ended. */
  openRun(threadId: string): string;
  endRun(runId: string): void;
  setState(threadId: string, state: string, terminalAt?: number): void;
  op(opId: string): {
    status: string;
    attempt: number;
    error: string | null;
    intent: string | null;
    resolved_by: string | null;
  };
  notices(): string[];
  row(threadId: string): Record<string, unknown> | undefined;
}

export function wsStore(provider: WorkspaceProvider, opts: { root?: string } = {}): WsStore {
  const dir = tempDir();
  const clock = new FakeClock();
  let seed = 0;
  const ids = createIdGen(clock, () => ((seed = (seed * 9301 + 49297) % 233280), seed / 233280));
  const db = openProjectDb(join(dir, "project.db"), join(dir, "backups"), clock).db;
  const txns = new Txns(db);
  const ops = new Operations({ txns, clock, ids });
  db.prepare(`INSERT INTO project (id, root, vcs) VALUES (1, ?, 'git')`).run(opts.root ?? dir);
  const boot = Number(
    db
      .prepare(
        `INSERT INTO daemon_boots (pid, pid_start, os_boot_id, pkg_version, started_at) VALUES (1, 1, 'b', '0', ?)`,
      )
      .run(clock.wallMs()).lastInsertRowid,
  );
  const ready: string[] = [];
  const failed: { threadId: string; error: string }[] = [];
  const limits = { snapshotMaxFiles: 1000, snapshotMaxBytes: 50 * 1024 * 1024 };
  const svc = new WorkspaceService({
    db,
    txns,
    ops,
    clock,
    ids,
    provider,
    limits: () => limits,
    hooks: {
      ready: (_db, threadId) => {
        ready.push(threadId);
      },
      failed: (tx, threadId, error) => {
        failed.push({ threadId, error });
        tx.prepare(`UPDATE threads SET state = 'failed', terminal_at = ? WHERE id = ?`).run(clock.wallMs(), threadId);
      },
      retentionClose: (tx, threadId) =>
        tx
          .prepare(
            `UPDATE threads SET state = 'closed', closed_at = ? WHERE id = ? AND state IN ('done', 'failed', 'cancelled')`,
          )
          .run(clock.wallMs(), threadId).changes === 1,
    },
  });

  function thread(seq: number, type: "code" | "readonly" = "code"): string {
    const threadId = `t${seq}`;
    const now = clock.wallMs();
    db.prepare(
      `INSERT INTO threads (id, seq, title, type, brief, state, state_since, deadline_ms, created_at)
       VALUES (?, ?, 'a thread', ?, 'brief', 'queued', ?, 3600000, ?)`,
    ).run(threadId, seq, type, now, now);
    return threadId;
  }

  return {
    db,
    clock,
    txns,
    ops,
    svc,
    ready,
    failed,
    limits,
    thread,
    start: (seq, plan, type) =>
      txns.tx("thread_start", (tx) => {
        const threadId = thread(seq, type);
        return { threadId, ...svc.register(tx, threadId, plan) };
      }),
    openRun: (threadId) => {
      const id = ids();
      db.prepare(
        `INSERT INTO thread_runs (id, role, thread_id, run_state, proc_status, agent_dir, daemon_boot_id, started_at)
         VALUES (?, 'thread', ?, 'streaming', 'alive', ?, ?, ?)`,
      ).run(id, threadId, join(dir, id), boot, clock.wallMs());
      return id;
    },
    endRun: (runId) =>
      db.prepare(`UPDATE thread_runs SET run_state = 'ended', proc_status = 'reaped' WHERE id = ?`).run(runId),
    setState: (threadId, state, terminalAt) =>
      db.prepare(`UPDATE threads SET state = ?, terminal_at = ? WHERE id = ?`).run(state, terminalAt ?? null, threadId),
    op: (opId) =>
      db.prepare(`SELECT status, attempt, error, intent, resolved_by FROM operations WHERE id = ?`).get(opId) as {
        status: string;
        attempt: number;
        error: string | null;
        intent: string | null;
        resolved_by: string | null;
      },
    notices: () =>
      (
        db.prepare(`SELECT text FROM messages WHERE dir = 'out' AND kind = 'notice' ORDER BY created_at, id`).all() as {
          text: string;
        }[]
      ).map((r) => r.text),
    row: (threadId) =>
      db.prepare(`SELECT * FROM workspaces WHERE thread_id = ?`).get(threadId) as Record<string, unknown> | undefined,
  };
}
