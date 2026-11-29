import { join } from "node:path";
import type { InboxContext } from "../src/inbox/events.ts";
import { createIdGen, type IdGen } from "../src/ids.ts";
import { type Db, openProjectDb } from "../src/store/db.ts";
import { Txns } from "../src/store/txn.ts";
import { FakeClock } from "../src/testing/clock.ts";
import { tempDir } from "./helpers.ts";

export interface EventView {
  status: string;
  attempts: number;
  available_at: number;
  ack_op_id: string | null;
  trust: string;
  priority: number;
  origin: string;
}

export interface OutMessage {
  text: string;
  kind: string;
  author: string;
  event_id: string | null;
}

export interface InboxStore {
  dir: string;
  db: Db;
  clock: FakeClock;
  ids: IdGen;
  txns: Txns;
  ctx: InboxContext;
  coordRun: string;
  thread(seq: number): { threadId: string; runId: string };
  settleRun(runId: string): void;
  event(id: string): EventView;
  outMessages(): OutMessage[];
}

/** A migrated project.db with the project row, one daemon boot and a coordinator child run in `launching`. */
export function inboxStore(): InboxStore {
  const dir = tempDir();
  const clock = new FakeClock();
  let seed = 0;
  const ids = createIdGen(clock, () => ((seed = (seed * 9301 + 49297) % 233280), seed / 233280));
  const db: Db = openProjectDb(join(dir, "project.db"), join(dir, "backups"), clock).db;
  const txns = new Txns(db);
  const ctx: InboxContext = { db, clock, ids };
  const now = clock.wallMs();
  db.prepare(`INSERT INTO project (id, root, vcs) VALUES (1, ?, 'none')`).run(dir);
  const boot = Number(
    db
      .prepare(
        `INSERT INTO daemon_boots (pid, pid_start, os_boot_id, pkg_version, started_at) VALUES (1, 1, 'b', '0', ?)`,
      )
      .run(now).lastInsertRowid,
  );

  function childRun(role: "coordinator" | "thread", threadId: string | null): string {
    const id = ids();
    db.prepare(
      `INSERT INTO thread_runs (id, role, thread_id, run_state, proc_status, agent_dir, daemon_boot_id, started_at)
       VALUES (?, ?, ?, 'launching', 'alive', ?, ?, ?)`,
    ).run(id, role, threadId, join(dir, id), boot, now);
    return id;
  }

  const coordRun = childRun("coordinator", null);

  function thread(seq: number): { threadId: string; runId: string } {
    const threadId = `t${seq}`;
    db.prepare(
      `INSERT INTO threads (id, seq, title, type, brief, state, state_since, deadline_ms, created_at)
       VALUES (?, ?, 'a thread', 'code', 'brief', 'running', ?, 3600000, ?)`,
    ).run(threadId, seq, now, now);
    return { threadId, runId: childRun("thread", threadId) };
  }

  /** What the runtime does on `agent_settled` before the next dispatch (01 §1.2). */
  function settleRun(runId: string): void {
    db.prepare(`UPDATE thread_runs SET run_state = 'settled' WHERE id = ?`).run(runId);
  }

  function event(id: string): EventView {
    return db.prepare(`SELECT * FROM events WHERE id = ?`).get(id) as EventView;
  }

  function outMessages(): OutMessage[] {
    return db
      .prepare(`SELECT text, kind, author, event_id FROM messages WHERE dir = 'out' ORDER BY id`)
      .all() as OutMessage[];
  }

  return { dir, db, clock, ids, txns, ctx, coordRun, thread, settleRun, event, outMessages };
}
