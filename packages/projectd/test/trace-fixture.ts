// Store rows for the trace tests: the minimum NOT NULL columns of 02 §7, written directly because the writers that
// own them (dispatcher, inbox, ops) land in other M3 lanes.

import type { Clock } from "../src/clock/index.ts";
import type { Db } from "../src/store/db.ts";

export function seedBoot(db: Db, clock: Clock): number {
  return Number(
    db
      .prepare(
        "INSERT INTO daemon_boots (pid, pid_start, os_boot_id, pkg_version, started_at) VALUES (1, 1, 'b', 'v', ?)",
      )
      .run(clock.wallMs()).lastInsertRowid,
  );
}

export function seedThread(db: Db, clock: Clock, id: string, seq: number): void {
  db.prepare(
    `INSERT INTO threads (id, seq, title, type, brief, state, state_since, deadline_ms, created_at)
     VALUES (?, ?, 'title', 'code', 'brief text', 'running', ?, 3600000, ?)`,
  ).run(id, seq, clock.wallMs(), clock.wallMs());
}

export function seedRun(db: Db, clock: Clock, id: string, threadId: string | null, bootId: number): void {
  db.prepare(
    `INSERT INTO thread_runs (id, role, thread_id, run_state, proc_status, agent_dir, daemon_boot_id, started_at)
     VALUES (?, ?, ?, 'streaming', 'alive', '/agents/x', ?, ?)`,
  ).run(id, threadId === null ? "coordinator" : "thread", threadId, bootId, clock.wallMs());
}

export function seedEvent(
  db: Db,
  clock: Clock,
  e: { id: string; target: string; kind: string; origin: string; messageId?: string; threadId?: string },
): void {
  db.prepare(
    `INSERT INTO events (id, target, origin, kind, priority, payload, trust, thread_id, message_id, available_at,
       created_at)
     VALUES (?, ?, ?, ?, 0, '{"text":"secret payload"}', 'authority', ?, ?, ?, ?)`,
  ).run(e.id, e.target, e.origin, e.kind, e.threadId ?? null, e.messageId ?? null, clock.wallMs(), clock.wallMs());
}

export function seedDispatch(
  db: Db,
  clock: Clock,
  d: { id: string; runId: string; owner: string; runGen: number; scopeEventId: string },
): void {
  db.prepare(
    `INSERT INTO dispatches (id, thread_run_id, owner, run_gen, scope_event_id, mode, started_at)
     VALUES (?, ?, ?, ?, ?, 'initial', ?)`,
  ).run(d.id, d.runId, d.owner, d.runGen, d.scopeEventId, clock.wallMs());
}

export function deliver(db: Db, clock: Clock, eventId: string, dispatchId: string): void {
  db.prepare("INSERT INTO deliveries (event_id, dispatch_id, mode, delivered_at) VALUES (?, ?, 'initial', ?)").run(
    eventId,
    dispatchId,
    clock.wallMs(),
  );
  db.prepare("UPDATE events SET status = 'delivered', delivered_dispatch_id = ? WHERE id = ?").run(dispatchId, eventId);
}
