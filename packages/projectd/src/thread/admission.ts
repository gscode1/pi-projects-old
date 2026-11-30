// T2 admission (01 §1.3 T2, §2.3, §7; 02 §3 "Launch handshake" txn 1, §5, §7.1 cost guard): one transaction picks
// the FIFO head among the admissible threads, takes its slot by inserting its `launching` child run, takes a `shared`
// workspace's lease, and moves the thread to `running`, all guarded by the project and thread cost checks read in the
// same transaction. The spawn itself happens after the commit (02 §3 step 2).

import type { Clock } from "../clock/index.ts";
import type { EffectiveConfig } from "../config/load.ts";
import type { Db } from "../store/db.ts";
import { auditStateChange } from "../trace/schema.ts";
import { leaseShared } from "../workspace/rows.ts";
import type { WorkspaceKind } from "../workspace/types.ts";
import { setWaitCause, transitionThread } from "./state.ts";

export interface AdmissionLimits {
  maxRunning: number;
  /** `cost.window` (rolling, default 24 h). */
  windowMs: number;
  /** Each cap is undefined when its key is `"none"` (D275): that dimension is skipped by every guard. */
  projectCapMicros: number | undefined;
  projectTokenCap: number | undefined;
  threadCapMicros: number | undefined;
  threadTokenCap: number | undefined;
}

const micros = (usd: number | undefined) => (usd === undefined ? undefined : Math.round(usd * 1e6));

export function admissionLimits(config: EffectiveConfig): AdmissionLimits {
  const optional = (k: string) => {
    const v = config.get(k);
    return typeof v === "number" ? v : undefined;
  };
  return {
    maxRunning: config.number("threads.max_running"),
    windowMs: config.durationMs("cost.window"),
    projectCapMicros: micros(optional("cost.project_cap")),
    projectTokenCap: optional("cost.project_token_cap"),
    threadCapMicros: micros(optional("cost.thread_cap")),
    threadTokenCap: optional("cost.thread_token_cap"),
  };
}

export type { WorkspaceKind };

export interface Admitted {
  threadId: string;
  seq: number;
  type: "readonly" | "code";
  model: string | null;
  runId: string;
  /** The child's cwd: the worktree, or the project root for `shared` and `none`. */
  cwd: string;
  workspace: WorkspaceKind;
}

/** Why nothing was admitted: a project-wide block, or no candidate passed its own guards. */
export type AdmissionBlock = "safe" | "fault" | "capped" | "no_slot" | "project_cost" | "none";

export type AdmissionResult = { admitted: Admitted } | { blocked: AdmissionBlock };

export interface AdmitRequest {
  limits: AdmissionLimits;
  /** The run token of the child run to insert (`thread_runs.id`, also the agent dir name). */
  runId: string;
  agentDir: (runId: string) => string;
  bootId: number;
  /** A project-fault probe (01 §2.3, D230): the next thread may start although a fault is set. */
  probe?: boolean;
}

interface Candidate {
  id: string;
  seq: number;
  type: "readonly" | "code";
  model: string | null;
  cap_raises: number;
}

interface WorkspaceRow {
  kind: WorkspaceKind;
  path: string;
  status: string;
}

/** Call inside `txns.tx("admit", …)`. Admits at most one thread. */
export function admitNext(db: Db, clock: Clock, req: AdmitRequest): AdmissionResult {
  const now = clock.wallMs();
  const project = db.prepare("SELECT root, vcs, capped, safe, fault_class FROM project WHERE id = 1").get() as
    { root: string; vcs: "git" | "none"; capped: number; safe: number; fault_class: string | null } | undefined;
  if (project === undefined) return { blocked: "none" };
  if (project.safe !== 0) return { blocked: "safe" };
  // 01 §2.3: no dispatch under a project fault except the probe: the coordinator's, or one thread's when the
  // coordinator has no event to probe with (D230).
  if (project.fault_class !== null && req.probe !== true) return { blocked: "fault" };
  if (project.capped !== 0) return { blocked: "capped" };
  const slots = (
    db.prepare("SELECT count(*) AS n FROM thread_runs WHERE role = 'thread' AND run_state <> 'ended'").get() as {
      n: number;
    }
  ).n;
  if (slots >= req.limits.maxRunning) return { blocked: "no_slot" };
  if (!projectGuard(db, now, req.limits)) return { blocked: "project_cost" };

  // FIFO by `ready_at` with every `ready` thread before any `queued` one (T2); a future `ready_at` is a wait (D64).
  const candidates = db
    .prepare(
      `SELECT id, seq, type, model, cap_raises FROM threads
       WHERE state IN ('queued', 'ready') AND coalesce(ready_at, created_at) <= ?
         AND NOT EXISTS (SELECT 1 FROM thread_runs r WHERE r.thread_id = threads.id AND r.run_state <> 'ended')
       ORDER BY CASE state WHEN 'ready' THEN 0 ELSE 1 END, coalesce(ready_at, created_at), seq`,
    )
    .all(now) as Candidate[];
  const workspaceOf = db.prepare("SELECT kind, path, status FROM workspaces WHERE thread_id = ?");
  for (const c of candidates) {
    const ws = workspaceOf.get(c.id) as WorkspaceRow | undefined;
    const place = placement(db, clock, c, ws, project);
    if (place === null) continue;
    if (!threadGuard(db, c, req.limits)) continue;
    // D101: the `shared` lease is the workspace row, taken here in the admission transaction.
    if (place.kind === "shared" && leaseShared(db, c.id, project.root) === "busy") {
      setWaitCause(db, clock, c.id, "workspace_busy");
      continue;
    }
    transitionThread(db, clock, { threadId: c.id, row: "T2", to: "running" });
    db.prepare(
      `INSERT INTO thread_runs (id, role, thread_id, run_state, proc_status, agent_dir, daemon_boot_id, started_at)
       VALUES (?, 'thread', ?, 'launching', 'spawning', ?, ?, ?)`,
    ).run(req.runId, c.id, req.agentDir(req.runId), req.bootId, now);
    db.prepare("UPDATE threads SET current_run_id = ? WHERE id = ?").run(req.runId, c.id);
    auditStateChange(db, clock, { machine: "run", subject: req.runId, from: "none", to: "launching", cause: "T2" });
    return {
      admitted: {
        threadId: c.id,
        seq: c.seq,
        type: c.type,
        model: c.model,
        runId: req.runId,
        cwd: place.cwd,
        workspace: place.kind,
      },
    };
  }
  return { blocked: "none" };
}

/**
 * Where the thread would run, or null when its workspace keeps it waiting: a `worktree` row that is not `active`
 * stays `queued(workspace_creating)` (D68); a `shared` thread's lease is taken after its cost guard (02 §5, D101).
 * A skipped thread does not block the threads behind it.
 */
function placement(
  db: Db,
  clock: Clock,
  c: Candidate,
  ws: WorkspaceRow | undefined,
  project: { root: string; vcs: "git" | "none" },
): { kind: WorkspaceKind; cwd: string } | null {
  if (ws?.kind === "worktree") {
    if (ws.status === "active") return { kind: "worktree", cwd: ws.path };
    setWaitCause(db, clock, c.id, "workspace_creating");
    return null;
  }
  if (ws?.kind === "none" || (ws === undefined && c.type === "readonly")) return { kind: "none", cwd: project.root };
  if (ws?.kind === "shared" || (ws === undefined && project.vcs === "none"))
    return { kind: "shared", cwd: project.root };
  // A `code` thread in a git project whose worktree row does not exist yet: `thread_start` (T1) has not finished.
  setWaitCause(db, clock, c.id, "workspace_creating");
  return null;
}

/**
 * 02 §7.1 cost guard, project part: rolling-window spend below the cap, in dollars and, where set, tokens. The
 * operator reserve pool is outside the cap (01 §7), so only `normal` rows count.
 */
export function projectGuard(db: Db, now: number, l: AdmissionLimits): boolean {
  if (l.projectCapMicros === undefined && l.projectTokenCap === undefined) return true;
  const u = db
    .prepare(
      `SELECT coalesce(sum(cost_micros), 0) AS micros, coalesce(sum(input_tokens + output_tokens), 0) AS tokens
       FROM usage WHERE at > ? AND pool = 'normal'`,
    )
    .get(now - l.windowMs) as { micros: number; tokens: number };
  return (
    (l.projectCapMicros === undefined || u.micros < l.projectCapMicros) &&
    (l.projectTokenCap === undefined || u.tokens < l.projectTokenCap)
  );
}

/** Thread part: lifetime spend below `cost.thread_cap` × (1 + `cap_raises`) (D66), tokens likewise. */
export function threadGuard(db: Db, c: Pick<Candidate, "id" | "cap_raises">, l: AdmissionLimits): boolean {
  if (l.threadCapMicros === undefined && l.threadTokenCap === undefined) return true;
  const u = db
    .prepare(
      `SELECT coalesce(sum(cost_micros), 0) AS micros, coalesce(sum(input_tokens + output_tokens), 0) AS tokens
       FROM usage WHERE thread_id = ?`,
    )
    .get(c.id) as { micros: number; tokens: number };
  const k = 1 + c.cap_raises;
  return (
    (l.threadCapMicros === undefined || u.micros < l.threadCapMicros * k) &&
    (l.threadTokenCap === undefined || u.tokens < l.threadTokenCap * k)
  );
}
