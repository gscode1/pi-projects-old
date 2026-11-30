// The read tools `thread_read` and `thread_list` (04 §1.2-§1.3): store reads shaped as the protocol views. Read tools
// write no `operations` row and are not identity-bound (04 §1.1).

import {
  PpError,
  type ObligationView,
  type ReportView,
  type ThreadView,
  type ToolArgs,
  type WorkspaceView,
} from "@pp/protocol";
import type { Db } from "../../store/db.ts";
import { snapshotSkipped, workspaceRow } from "../../workspace/rows.ts";
import type { ThreadToolsEnv } from "./env.ts";

interface ThreadDbRow {
  id: string;
  seq: number;
  title: string;
  type: "readonly" | "code";
  brief: string;
  state: ThreadView["state"];
  state_cause: string | null;
  state_since: number;
  parent_thread_id: string | null;
  active_ms: number;
  deadline_ms: number;
  restarts_used: number;
  extensions: number;
  cap_raises: number;
  cost_micros: number;
  created_at: number;
  terminal_at: number | null;
}

const THREAD_SELECT = `SELECT t.id, t.seq, t.title, t.type, t.brief, t.state, t.state_cause, t.state_since,
    t.parent_thread_id, t.active_ms, t.deadline_ms, t.restarts_used, t.extensions, t.cap_raises, t.created_at,
    t.terminal_at, (SELECT ifnull(sum(u.cost_micros), 0) FROM usage u WHERE u.thread_id = t.id) AS cost_micros
  FROM threads t`;

function threadView(r: ThreadDbRow): ThreadView {
  return {
    thread_id: r.id,
    seq: r.seq,
    title: r.title,
    type: r.type,
    state: r.state,
    ...(r.state_cause === null ? {} : { state_cause: r.state_cause }),
    state_since: r.state_since,
    ...(r.parent_thread_id === null ? {} : { parent_thread_id: r.parent_thread_id }),
    active_ms: r.active_ms,
    deadline_ms: r.deadline_ms,
    restarts_used: r.restarts_used,
    extensions: r.extensions,
    cap_raises: r.cap_raises,
    cost_usd: r.cost_micros / 1e6,
    created_at: r.created_at,
    ...(r.terminal_at === null ? {} : { terminal_at: r.terminal_at }),
  };
}

function reports(db: Db, threadId: string, limit: number): ReportView[] {
  const rows = db
    .prepare(
      `SELECT id, kind, summary, next, head_sha, created_at FROM reports WHERE thread_id = ? AND accepted = 1
       ORDER BY created_at DESC, id DESC LIMIT ?`,
    )
    .all(threadId, limit) as {
    id: string;
    kind: ReportView["kind"];
    summary: string;
    next: string | null;
    head_sha: string | null;
    created_at: number;
  }[];
  return rows.map((r) => ({
    report_id: r.id,
    kind: r.kind,
    summary: r.summary,
    ...(r.next === null ? {} : { next: r.next }),
    ...(r.head_sha === null ? {} : { head_sha: r.head_sha }),
    created_at: r.created_at,
  }));
}

/** Tickets and timers still `open` or `satisfied`, and open cards (01 §1.5). */
function obligations(db: Db, threadId: string): ObligationView[] {
  const tickets = db
    .prepare(
      `SELECT id, status, question, decision_id, created_at FROM tickets
       WHERE thread_id = ? AND status IN ('open', 'satisfied') ORDER BY created_at, id`,
    )
    .all(threadId) as {
    id: string;
    status: ObligationView["status"];
    question: string;
    decision_id: string | null;
    created_at: number;
  }[];
  const timers = db
    .prepare(
      `SELECT id, status, fire_at, created_at FROM timers WHERE owner = ? AND status IN ('open', 'satisfied')
       ORDER BY fire_at, id`,
    )
    .all(threadId) as { id: string; status: ObligationView["status"]; fire_at: number; created_at: number }[];
  const cards = db
    .prepare(
      `SELECT id, status, question, created_at FROM decisions WHERE thread_id = ? AND status = 'open'
       ORDER BY created_at, id`,
    )
    .all(threadId) as { id: string; status: ObligationView["status"]; question: string; created_at: number }[];
  return [
    ...tickets.map((t) => ({
      kind: "ticket" as const,
      id: t.id,
      status: t.status,
      question: t.question,
      ...(t.decision_id === null ? {} : { decision_id: t.decision_id }),
      created_at: t.created_at,
    })),
    ...timers.map((t) => ({
      kind: "timer" as const,
      id: t.id,
      status: t.status,
      fire_at: t.fire_at,
      created_at: t.created_at,
    })),
    ...cards.map((c) => ({
      kind: "decision" as const,
      id: c.id,
      status: c.status,
      question: c.question,
      decision_id: c.id,
      created_at: c.created_at,
    })),
  ];
}

function workspaceView(db: Db, t: ThreadDbRow): WorkspaceView {
  const row = workspaceRow(db, t.id);
  if (row === undefined) {
    // A `shared` row is taken at the first admission (D76); a `worktree` row exists from `thread_start` on.
    const vcs = (db.prepare("SELECT vcs FROM project WHERE id = 1").get() as { vcs: string } | undefined)?.vcs;
    const kind = t.type === "readonly" ? "none" : vcs === "git" ? "worktree" : "shared";
    return { kind, status: "creating", base_dirty: false };
  }
  const skipped = snapshotSkipped(db, t.id);
  return {
    kind: row.kind,
    status: row.status,
    ...(row.branch === null ? {} : { branch: row.branch }),
    ...(row.base_sha === null ? {} : { base_sha: row.base_sha }),
    base_dirty: row.base_dirty === 1,
    ...(row.head_sha === null ? {} : { head_sha: row.head_sha }),
    ...(row.snapshot_sha === null ? {} : { snapshot_sha: row.snapshot_sha }),
    ...(row.pushed_sha === null ? {} : { pushed_sha: row.pushed_sha }),
    ...(skipped === undefined ? {} : { snapshot_skipped: skipped }),
  };
}

/** One thread with its reports, open obligations and workspace; `undefined` for an unknown id. */
export function readThread(
  db: Db,
  threadId: string,
  reportsLimit: number,
):
  | {
      thread: ThreadView;
      reports: ReportView[];
      obligations: ObligationView[];
      workspace: WorkspaceView;
      brief: string;
    }
  | undefined {
  const t = db.prepare(`${THREAD_SELECT} WHERE t.id = ?`).get(threadId) as ThreadDbRow | undefined;
  if (t === undefined) return undefined;
  return {
    thread: threadView(t),
    reports: reports(db, t.id, reportsLimit),
    obligations: obligations(db, t.id),
    workspace: workspaceView(db, t),
    brief: t.brief,
  };
}

/** Newest first (`seq` descending), optionally only the given states. */
export function listThreads(db: Db, states: readonly string[], limit: number): ThreadView[] {
  const where = states.length === 0 ? "" : ` WHERE t.state IN (${states.map(() => "?").join(", ")})`;
  const rows = db
    .prepare(`${THREAD_SELECT}${where} ORDER BY t.seq DESC LIMIT ?`)
    .all(...states, limit) as ThreadDbRow[];
  return rows.map(threadView);
}

export function threadRead(env: ThreadToolsEnv, raw: Readonly<Record<string, unknown>>): unknown {
  const args = raw as ToolArgs<"thread_read">;
  const r = readThread(env.db, args.thread_id, args.reports ?? 3);
  if (r === undefined) throw new PpError("E_NOT_FOUND", `no thread ${args.thread_id}`);
  return {
    thread: r.thread,
    reports: r.reports,
    obligations: r.obligations,
    workspace: r.workspace,
    // The brief is the thread's own instructions, so only on request (D117).
    ...(args.include_brief === true ? { brief: r.brief } : {}),
    replayed: false,
  };
}

export function threadList(env: ThreadToolsEnv, raw: Readonly<Record<string, unknown>>): unknown {
  const args = raw as ToolArgs<"thread_list">;
  return { threads: listThreads(env.db, args.states ?? [], args.limit ?? 30), replayed: false };
}
