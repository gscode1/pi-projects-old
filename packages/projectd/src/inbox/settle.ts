// The inbox half of T-run-end (01 §4, 02 §1.1, §7.1; D43 as defined by D61). Every event delivered in a dispatch
// and still unacked goes back to `queued`; only an **attributable failed dispatch** adds `attempts + 1`:
//   thread events: +1 for each O7 miss of the dispatch that delivered them;
//   coordinator events: +1 when the dispatch delivered the event alone and ended without acking it, by a run-end miss
//   (K4b, or the second miss in K6) or by a K6 failure of that run.
// Never counted: a dispatch that delivered more than one event, provider/transport error stops (K8), cap stops (K9),
// fault stops, projectd restarts, `int.gap`, operator stops. At `events.dead_after_attempts` the event is `dead`, with
// an operator notice in the same transaction; for an operator message that notice is a template reply naming it, so
// G4's visible response holds (D61).

import { writeAudit } from "../audit/audit.ts";
import type { InboxContext } from "./events.ts";
import { postOperator } from "./posts.ts";

export type SettleCause =
  /** Coordinator: D ⊆ A. Thread: an accepted report, acked first with `ackAllDelivered`. */
  | "passed"
  /** Thread O7: no accepted report. */
  | "report_miss"
  /** Coordinator run-end check failed (K4b, or the second consecutive miss that becomes K6). */
  | "run_end_miss"
  /** Coordinator K6 failure of this run: `rpc.exit`, `rpc.prompt_failed` (non-fault), `wd.R0/R2/R4/R6/R8`, turn cap. */
  | "coord_failure"
  | "provider_error"
  | "cap_stop"
  | "fault"
  | "operator_stop"
  | "gap"
  /** Coordinator K5: a context rotation (overflow) ended the run; not a failure (01 §2.1). */
  | "rotate"
  /** `rpc.prompt_failed` while a project fault is set or that sets one (02 §7.1: outcome `rejected`). */
  | "prompt_rejected"
  /** Startup recovery: a dispatch the previous projectd left open. */
  | "restart"
  /** Thread: the child failed under the run (`rpc.exit`, a start window, `rpc.prompt_failed` busy); never counted. */
  | "thread_failure";

type DispatchOutcome = "passed" | "missed" | "aborted" | "rejected" | "interrupted";

const OUTCOME: Record<SettleCause, DispatchOutcome> = {
  passed: "passed",
  report_miss: "missed",
  run_end_miss: "missed",
  coord_failure: "aborted",
  provider_error: "aborted",
  cap_stop: "aborted",
  fault: "aborted",
  operator_stop: "aborted",
  gap: "aborted",
  rotate: "aborted",
  prompt_rejected: "rejected",
  restart: "interrupted",
  thread_failure: "aborted",
};

export interface SettleRequest {
  dispatchId: string;
  cause: SettleCause;
  /** `events.dead_after_attempts` (04 §6, default 5). */
  deadAfterAttempts: number;
  /** Hold the requeued events until then (K8: now + the free-resume wait, 01 §2.1). */
  availableAt?: number;
}

export interface SettleResult {
  /** The dispatch was already settled: a fenced no-op, audited (02 §7 fencing). */
  fenced: boolean;
  requeued: string[];
  dead: string[];
  /** Whether this dispatch's misses counted (`attempts + 1`). */
  attributable: boolean;
}

interface Unacked {
  id: string;
  kind: string;
  origin: string;
  target: string;
  attempts: number;
  message_id: string | null;
}

/** Call inside the T-run-end transaction (`txns.tx("run_end", …)`). */
export function settleDispatch(ctx: InboxContext, req: SettleRequest): SettleResult {
  const { db, clock } = ctx;
  const now = clock.wallMs();
  const owner = db.prepare(`SELECT owner FROM dispatches WHERE id = ?`).get(req.dispatchId) as
    { owner: string } | undefined;
  if (owner === undefined) throw new RangeError(`unknown dispatch ${req.dispatchId}`);
  const isCoordinator = owner.owner === "coordinator";
  if (
    isCoordinator
      ? req.cause === "report_miss" || req.cause === "thread_failure"
      : req.cause === "run_end_miss" || req.cause === "coord_failure"
  ) {
    throw new RangeError(`cause ${req.cause} does not apply to ${owner.owner}`);
  }
  const unacked = db
    .prepare(
      `SELECT e.id, e.kind, e.origin, e.target, e.attempts, e.message_id
       FROM deliveries d JOIN events e ON e.id = d.event_id
       WHERE d.dispatch_id = ? AND e.status = 'delivered' AND e.delivered_dispatch_id = d.dispatch_id
       ORDER BY d.rowid`,
    )
    .all(req.dispatchId) as Unacked[];
  if (req.cause === "passed" && unacked.length > 0) {
    throw new RangeError(`dispatch ${req.dispatchId} passed with unacked ids ${unacked.map((u) => u.id).join(", ")}`);
  }

  const dispatch = db
    .prepare(
      `UPDATE dispatches SET outcome = ?, settled_at = ? WHERE id = ? AND settled_at IS NULL
       RETURNING owner, run_gen`,
    )
    .get(OUTCOME[req.cause], now, req.dispatchId) as { owner: string; run_gen: number } | undefined;
  if (dispatch === undefined) {
    writeAudit(db, clock, {
      actor: "projectd",
      action: "fenced",
      detail: { at: "settle", dispatch_id: req.dispatchId, cause: req.cause },
    });
    return { fenced: true, requeued: [], dead: [], attributable: false };
  }

  const delivered = (
    db
      .prepare(
        // A digest counts as its members (D87): a one-member digest delivered that hint alone.
        `SELECT count(*) AS n FROM deliveries d JOIN events e ON e.id = d.event_id
         WHERE d.dispatch_id = ? AND e.kind <> 'digest'`,
      )
      .get(req.dispatchId) as { n: number }
  ).n;
  const attributable =
    req.cause === "report_miss" || ((req.cause === "run_end_miss" || req.cause === "coord_failure") && delivered === 1);

  const deliveryOutcome =
    req.cause === "report_miss" || req.cause === "run_end_miss"
      ? "unacked"
      : req.cause === "prompt_rejected"
        ? "rejected"
        : "interrupted";
  const markDelivery = db.prepare(
    `UPDATE deliveries SET outcome = ? WHERE event_id = ? AND dispatch_id = ? AND outcome IS NULL`,
  );
  const requeue = db.prepare(
    `UPDATE events SET status = 'queued', attempts = ?, available_at = max(available_at, ?) WHERE id = ?`,
  );
  const requeued: string[] = [];
  const dead: string[] = [];
  for (const u of unacked) {
    markDelivery.run(deliveryOutcome, u.id, req.dispatchId);
    if (u.kind === "digest") {
      // The digest row never gains attempts (D87); unacked members go back to `queued` (their own rows here, counted
      // when the digest carried only them) and join the next digest (02 §1.2).
      db.prepare(`UPDATE events SET status = 'superseded' WHERE id = ?`).run(u.id);
      continue;
    }
    const attempts = u.attempts + (attributable ? 1 : 0);
    if (attributable && attempts >= req.deadAfterAttempts) {
      markDead(ctx, u, attempts, dispatch.run_gen);
      dead.push(u.id);
    } else {
      requeue.run(attempts, req.availableAt ?? 0, u.id);
      requeued.push(u.id);
    }
  }
  // Every digest delivered here is closed: acked if all its members were, else superseded above.
  db.prepare(
    `UPDATE digest_members SET open = 0 WHERE open = 1 AND digest_id IN
       (SELECT d.event_id FROM deliveries d JOIN events e ON e.id = d.event_id
        WHERE d.dispatch_id = ? AND e.kind = 'digest')`,
  ).run(req.dispatchId);

  if (requeued.length + dead.length > 0) {
    writeAudit(db, clock, {
      actor: "projectd",
      action: "events_requeued",
      subject: dispatch.owner,
      runGen: dispatch.run_gen,
      detail: { dispatch_id: req.dispatchId, cause: req.cause, attributable, requeued, dead },
    });
  }
  return { fenced: false, requeued, dead, attributable };
}

/**
 * Startup recovery (02 §1.1, §4): a dispatch the previous projectd left open is settled as `restart`, so its
 * delivered events with no ack are queued again, not counted.
 */
export function requeueOpenDispatches(ctx: InboxContext, deadAfterAttempts: number): string[] {
  const open = ctx.db.prepare(`SELECT id FROM dispatches WHERE settled_at IS NULL ORDER BY started_at, id`).all() as {
    id: string;
  }[];
  return open.flatMap((d) => settleDispatch(ctx, { dispatchId: d.id, cause: "restart", deadAfterAttempts }).requeued);
}

/** `YYYY-MM-DD HH:MM UTC` for operator text; the message row carries the exact time. */
function stamp(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

function markDead(ctx: InboxContext, u: Unacked, attempts: number, runGen: number): void {
  const { db, clock } = ctx;
  db.prepare(`UPDATE events SET status = 'dead', attempts = ? WHERE id = ?`).run(attempts, u.id);
  let text: string;
  if (u.origin === "operator" && u.message_id !== null) {
    const msg = db.prepare(`SELECT text, created_at FROM messages WHERE id = ?`).get(u.message_id) as {
      text: string;
      created_at: number;
    };
    text =
      `I could not get the coordinator to answer your message (${stamp(msg.created_at)}): ` +
      `${msg.text.slice(0, 80)}; resend it or see \`pp status\``;
  } else {
    text = `Inbox event ${u.id} (${u.kind} for ${u.target}) was dropped after ${attempts} failed deliveries; see \`pp status\``;
  }
  postOperator(ctx, { kind: "notice", text, eventId: u.id });
  writeAudit(db, clock, {
    actor: "projectd",
    origin: u.origin,
    action: "event_dead",
    subject: u.target,
    runGen,
    eventId: u.id,
    detail: { attempts, kind: u.kind },
  });
}
