// Degraded mode (01 §2.2, P40; D63, D22, D72; M8-4, D229). Project mode `normal | degraded` is `project.coord_mode`;
// it is set only here. Entry: coordinator failures (K6) since the last passing run, at least
// `coordinator.degraded_failures` of them inside `coordinator.degraded_window`. Exit: one coordinator run that
// passes the run-end check. While degraded projectd answers the operator in fixed templates (no model involved),
// forwards thread `done`/`failed` the same way and turns every `waiting_coordinator` entry into a card at once.
// Transaction-body functions: the caller owns the transaction.

import { writeAudit } from "../audit/audit.ts";
import type { EffectiveConfig } from "../config/load.ts";
import type { InboxContext } from "../inbox/events.ts";
import { postOperator } from "../inbox/posts.ts";
import type { Db } from "../store/db.ts";

const stamp = (ms: number) => `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
const SINCE = "degraded_since";

export function isDegraded(db: Db): boolean {
  return (
    (db.prepare("SELECT coord_mode FROM project WHERE id = 1").get() as { coord_mode: string } | undefined)
      ?.coord_mode === "degraded"
  );
}

/** Failures that count toward entry: after the last passing coordinator run, inside the window (01 §2.2). */
function recentFailures(db: Db, since: number): number {
  return (
    db
      .prepare(
        `SELECT count(*) AS n FROM coord_failures WHERE at >= ?
           AND at >= coalesce((SELECT max(settled_at) FROM dispatches WHERE owner = 'coordinator' AND outcome = 'passed'), 0)`,
      )
      .get(since) as { n: number }
  ).n;
}

/** Call after a K6 failure row is written. Returns true when it put the project into `degraded`. */
export function enterDegradedIfDue(ctx: InboxContext, config: EffectiveConfig): boolean {
  const { db, clock } = ctx;
  if (isDegraded(db)) return false;
  const now = clock.wallMs();
  if (
    recentFailures(db, now - config.durationMs("coordinator.degraded_window")) <
    config.number("coordinator.degraded_failures")
  ) {
    return false;
  }
  db.prepare("UPDATE project SET coord_mode = 'degraded' WHERE id = 1").run();
  const first = db
    .prepare("SELECT min(at) AS at FROM coord_failures WHERE at >= ?")
    .get(now - config.durationMs("coordinator.degraded_window")) as { at: number | null };
  const since = first.at ?? now;
  db.prepare("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v").run(
    SINCE,
    String(since),
  );
  const running = (
    db.prepare("SELECT count(*) AS n FROM thread_runs WHERE role = 'thread' AND run_state <> 'ended'").get() as {
      n: number;
    }
  ).n;
  writeAudit(db, clock, {
    actor: "projectd",
    action: "degraded_enter",
    subject: "project",
    detail: { since, running },
  });
  postOperator(
    { ...ctx, push: config.boolean("channels.ntfy.enabled") },
    {
      kind: "notice",
      text: `Coordinator down since ${stamp(since)}; ${running} thread${running === 1 ? "" : "s"} running; \`pp status\`.`,
    },
  );
  // D22: the 30 min wait is for a coordinator that can read the digest; none can, so the card is made at once.
  db.prepare(
    "UPDATE threads SET wait_expires_at = ? WHERE state = 'waiting_coordinator' AND (wait_expires_at IS NULL OR wait_expires_at > ?)",
  ).run(now, now);
  return true;
}

/** Call inside the transaction of a coordinator run that passed the run-end check. True when it ended `degraded`. */
export function exitDegraded(ctx: InboxContext, config: EffectiveConfig): boolean {
  const { db, clock } = ctx;
  if (!isDegraded(db)) return false;
  db.prepare("UPDATE project SET coord_mode = 'normal' WHERE id = 1").run();
  db.prepare("DELETE FROM meta WHERE k = ?").run(SINCE);
  writeAudit(db, clock, { actor: "projectd", action: "degraded_exit", subject: "project" });
  postOperator(
    { ...ctx, push: config.boolean("channels.ntfy.enabled") },
    { kind: "notice", text: "Coordinator back." },
  );
  return true;
}

/** Every queued operator event with no template answer yet gets one, once (D63). Returns the ids answered. */
export function templateAnswerDegraded(ctx: InboxContext, retryAt: number | null): string[] {
  const { db, clock } = ctx;
  if (!isDegraded(db)) return [];
  const rows = db
    .prepare(
      `SELECT id FROM events WHERE target = 'coordinator' AND origin = 'operator' AND status = 'queued'
         AND auto_answered_at IS NULL ORDER BY created_at, id`,
    )
    .all() as { id: string }[];
  const now = clock.wallMs();
  const text =
    "The coordinator is not answering right now" +
    `${retryAt === null ? "" : `; projectd retries at ${stamp(Math.max(retryAt, now))}`}. ` +
    "Your message is saved and will be answered when it is back.";
  for (const r of rows) {
    postOperator(ctx, { kind: "notice", text, eventId: r.id });
    db.prepare("UPDATE events SET auto_answered_at = ? WHERE id = ?").run(now, r.id);
    writeAudit(db, clock, { actor: "projectd", action: "degraded_template", subject: "coordinator", eventId: r.id });
  }
  return rows.map((r) => r.id);
}

/** A thread's `done` or `failed` while degraded reaches the operator in a fixed template (01 §2.2). */
export function forwardWhileDegraded(ctx: InboxContext, threadId: string, flush: string): void {
  const { db } = ctx;
  if ((flush !== "done" && flush !== "failed") || !isDegraded(db)) return;
  const t = db.prepare("SELECT seq FROM threads WHERE id = ?").get(threadId) as { seq: number } | undefined;
  if (t === undefined) return;
  postOperator(ctx, {
    kind: "notice",
    text: `t${t.seq} ${flush === "done" ? "is done" : "failed"}. The coordinator is down; \`pp status\` or \`pp thread show t${t.seq}\` has the details.`,
  });
}
