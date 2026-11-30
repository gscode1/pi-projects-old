// Selection and T-dispatch (01 §2.1 K3, §1.4 O4; 02 §1.1, §7.1). One transaction inserts the `dispatches` row
// (`run_gen + 1`), a `deliveries` row per event (digest members as `member`), sets each event `delivered` and the
// child run `dispatching`. Only after the commit is the prompt written (for the coordinator via `promptCoordinator`,
// whose `run_start{delivered}` is this function's `delivered`). A delivered event with no ack goes back to `queued`
// when the dispatch settles (settle.ts), so delivery is at least once and operations make the duplicate harmless.

import { PpError } from "@pp/protocol";
import { writeAudit } from "../audit/audit.ts";
import type { Db } from "../store/db.ts";
import { createDigest, type InboxContext } from "./events.ts";
import type { EventOrigin } from "./kinds.ts";

/** K3 coalesces at most this many operator events into one dispatch (D62). */
export const COALESCE_MAX = 50;

/**
 * The coordinator is in one-event mode after any K6 failure until one coordinator run passes the run-end check
 * (D61, D62), and while in `backoff`. Derived from durable rows, so it survives a projectd restart.
 */
export function coordinatorSingleMode(db: Db): boolean {
  const row = db
    .prepare(
      `SELECT
         (SELECT coord_state FROM project WHERE id = 1) AS state,
         (SELECT max(at) FROM coord_failures) AS failed_at,
         (SELECT max(settled_at) FROM dispatches WHERE owner = 'coordinator' AND outcome = 'passed') AS passed_at`,
    )
    .get() as { state: string | null; failed_at: number | null; passed_at: number | null };
  if (row.state === "backoff") return true;
  if (row.failed_at === null) return false;
  return row.passed_at === null || row.failed_at >= row.passed_at;
}

/** `capped` or a project fault set: digests are neither flushed nor dispatched (01 §2.3, §5.3, D72). */
export function digestsHeld(db: Db): boolean {
  const p = db.prepare(`SELECT capped, fault_class FROM project WHERE id = 1`).get() as
    { capped: number; fault_class: string | null } | undefined;
  return p !== undefined && (p.capped === 1 || p.fault_class !== null);
}

/** `capped` (01 §7, D72): the coordinator is dispatched only for `origin=operator` events, from the reserve. */
export function coordinatorCapped(db: Db): boolean {
  return (db.prepare(`SELECT capped FROM project WHERE id = 1`).get() as { capped: number } | undefined)?.capped === 1;
}

/** K1/K3 have something to deliver: a queued coordinator event that is not a hint, held back or a held digest. */
export function coordinatorDeliverable(db: Db, now: number): boolean {
  return (
    db
      .prepare(
        `SELECT 1 FROM events WHERE target = 'coordinator' AND status = 'queued' AND kind <> 'hint'
           AND NOT (kind = 'digest' AND ?) AND (? = 0 OR origin = 'operator') AND available_at <= ? LIMIT 1`,
      )
      .get(digestsHeld(db) ? 1 : 0, coordinatorCapped(db) ? 1 : 0, now) !== undefined
  );
}

/**
 * K3 (01 §2.1, D62): every queued `origin=operator` event (≤ 50) together, else one event, the oldest of the highest
 * priority. In one-event mode always one. Hints are never delivered alone (§5.3); held events (`available_at` in the
 * future) wait, and so do digests while `digestsHeld` (D107). In one-event mode a digest carries exactly one member
 * (D87): a selected digest with more members is `superseded`, its members go back to `queued`, and a one-member digest
 * with the oldest queued hint takes its place. So this may write: call it inside the dispatch transaction.
 */
export function selectCoordinatorEvents(ctx: InboxContext, opts: { single?: boolean } = {}): string[] {
  const { db } = ctx;
  const now = ctx.clock.wallMs();
  const single = opts.single ?? coordinatorSingleMode(db);
  if (!single) {
    const ops = db
      .prepare(
        `SELECT id FROM events WHERE target = 'coordinator' AND status = 'queued' AND origin = 'operator'
           AND available_at <= ? ORDER BY created_at, id LIMIT ?`,
      )
      .all(now, COALESCE_MAX) as { id: string }[];
    if (ops.length > 0) return ops.map((r) => r.id);
  }
  const one = db
    .prepare(
      `SELECT id, kind FROM events WHERE target = 'coordinator' AND status = 'queued' AND kind <> 'hint'
         AND NOT (kind = 'digest' AND ?) AND (? = 0 OR origin = 'operator') AND available_at <= ?
       ORDER BY priority, created_at, id LIMIT 1`,
    )
    .get(digestsHeld(db) ? 1 : 0, coordinatorCapped(db) ? 1 : 0, now) as { id: string; kind: string } | undefined;
  if (one === undefined) return [];
  if (!single || one.kind !== "digest") return [one.id];
  const members = (
    db.prepare(`SELECT count(*) AS n FROM digest_members WHERE digest_id = ? AND open = 1`).get(one.id) as {
      n: number;
    }
  ).n;
  if (members <= 1) return [one.id];
  return [splitDigest(ctx, one.id)];
}

/** D87: supersede a multi-member digest and put the oldest queued hint alone in a new digest. */
function splitDigest(ctx: InboxContext, digestId: string): string {
  const { db } = ctx;
  db.prepare(`UPDATE events SET status = 'superseded' WHERE id = ? AND status = 'queued'`).run(digestId);
  db.prepare(
    `UPDATE events SET status = 'queued' WHERE status = 'in_digest' AND id IN
       (SELECT event_id FROM digest_members WHERE digest_id = ? AND open = 1)`,
  ).run(digestId);
  db.prepare(`UPDATE digest_members SET open = 0 WHERE digest_id = ?`).run(digestId);
  const oldest = db
    .prepare(
      `SELECT id FROM events WHERE target = 'coordinator' AND kind = 'hint' AND status = 'queued'
       ORDER BY created_at, id LIMIT 1`,
    )
    .get() as { id: string };
  const single = createDigest(ctx, [oldest.id]);
  writeAudit(db, ctx.clock, {
    actor: "projectd",
    action: "digest_split",
    subject: "coordinator",
    eventId: single,
    detail: { superseded: digestId, member: oldest.id },
  });
  return single;
}

/** O4 (01 §1.4): a thread run coalesces every deliverable inbox event into one prompt, in priority order. */
export function selectThreadEvents(db: Db, threadId: string, now: number): string[] {
  const rows = db
    .prepare(
      `SELECT id FROM events WHERE target = ? AND status = 'queued' AND available_at <= ?
         ORDER BY priority, created_at, id LIMIT ?`,
    )
    .all(threadId, now, COALESCE_MAX) as { id: string }[];
  return rows.map((r) => r.id);
}

export type DispatchMode = "initial" | "resume" | "nudge" | "continue";

export interface DispatchRequest {
  /** `coordinator` or the thread id (`dispatches.owner`). */
  owner: string;
  threadRunId: string;
  mode: DispatchMode;
  /**
   * In delivery order. A redelivery (`resume`, `nudge`) lists the unacked ids of the dispatch it continues; unacked
   * digest members went back to `queued` at settle (02 §1.2), so the caller puts them in a new digest first.
   */
  eventIds: readonly string[];
  /** `resume`/`nudge`: the dispatch this one continues; its scope is reused (02 §2). */
  continues?: string;
  /**
   * The dispatch is the successor of a pending `stop_run` (01 §3.5 step 5): it needs that action pending and clears it.
   * Any other dispatch needs the child's `pending_action` empty (01 §3.4: deliveries are held while an action runs).
   */
  completesAction?: boolean;
}

export interface CommittedDispatch {
  dispatchId: string;
  runGen: number;
  scopeEventId: string;
  /** Every delivered id with its origin, digest members included: the `run_start{delivered}` payload (04 §2). */
  delivered: { event_id: string; origin: EventOrigin }[];
}

/** T-dispatch (01 §8.3, 02 §7.1 "Dispatch"). Call inside `txns.tx("dispatch", …)`; throws `E_STALE_RUN` if fenced. */
export function commitDispatch(ctx: InboxContext, req: DispatchRequest): CommittedDispatch {
  const { db, clock, ids } = ctx;
  if (req.eventIds.length === 0) throw new RangeError("a dispatch delivers at least one event");
  const now = clock.wallMs();
  const isCoordinator = req.owner === "coordinator";

  const run = db
    .prepare(
      `UPDATE thread_runs SET run_state = 'dispatching',
         pending_action = CASE WHEN ? THEN NULL ELSE pending_action END,
         action_since = CASE WHEN ? THEN NULL ELSE action_since END
       WHERE id = ? AND run_state IN ('launching', 'settled') AND role = ? AND ifnull(thread_id, '') = ?
         AND (pending_action IS NOT NULL) = ?
       RETURNING id`,
    )
    .get(
      req.completesAction === true ? 1 : 0,
      req.completesAction === true ? 1 : 0,
      req.threadRunId,
      isCoordinator ? "coordinator" : "thread",
      isCoordinator ? "" : req.owner,
      req.completesAction === true ? 1 : 0,
    );
  if (run === undefined) {
    writeAudit(db, clock, {
      actor: "projectd",
      action: "fenced",
      subject: req.owner,
      detail: { at: "dispatch", thread_run_id: req.threadRunId },
    });
    throw new PpError("E_STALE_RUN", `child run ${req.threadRunId} cannot take a dispatch now`);
  }

  const gen = (
    isCoordinator
      ? db
          .prepare(`UPDATE project SET coord_run_gen = coord_run_gen + 1 WHERE id = 1 RETURNING coord_run_gen AS g`)
          .get()
      : db.prepare(`UPDATE threads SET run_gen = run_gen + 1 WHERE id = ? RETURNING run_gen AS g`).get(req.owner)
  ) as { g: number } | undefined;
  if (gen === undefined) throw new RangeError(`unknown dispatch owner ${req.owner}`);

  let scopeEventId: string;
  if (req.mode === "resume" || req.mode === "nudge") {
    if (req.continues === undefined) throw new RangeError(`a ${req.mode} dispatch names the dispatch it continues`);
    const prev = db
      .prepare(`SELECT scope_event_id FROM dispatches WHERE id = ? AND owner = ?`)
      .get(req.continues, req.owner) as { scope_event_id: string } | undefined;
    if (prev === undefined) throw new RangeError(`dispatch ${req.continues} is not ${req.owner}'s`);
    scopeEventId = prev.scope_event_id;
  } else {
    scopeEventId = req.eventIds[0] as string;
  }

  const dispatchId = ids();
  db.prepare(
    `INSERT INTO dispatches (id, thread_run_id, owner, run_gen, scope_event_id, mode, started_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(dispatchId, req.threadRunId, req.owner, gen.g, scopeEventId, req.mode, now);

  const deliveryMode = req.mode === "continue" ? "initial" : req.mode;
  const take = db.prepare(
    `UPDATE events SET status = 'delivered', delivered_dispatch_id = ?
     WHERE id = ? AND target = ? AND status = ? RETURNING origin, kind`,
  );
  const deliver = db.prepare(`INSERT INTO deliveries (event_id, dispatch_id, mode, delivered_at) VALUES (?, ?, ?, ?)`);
  const membersOf = db.prepare(
    `SELECT m.event_id AS id FROM digest_members m JOIN events e ON e.id = m.event_id
     WHERE m.digest_id = ? AND m.open = 1 ORDER BY e.priority, e.created_at, e.id`,
  );
  const delivered: CommittedDispatch["delivered"] = [];
  for (const id of req.eventIds) {
    const ev = take.get(dispatchId, id, req.owner, "queued") as { origin: EventOrigin; kind: string } | undefined;
    if (ev === undefined) throw new RangeError(`event ${id} is not queued for ${req.owner}`);
    if (ev.kind === "hint") throw new RangeError(`hint ${id} is delivered only as a digest member`);
    deliver.run(id, dispatchId, deliveryMode, now);
    delivered.push({ event_id: id, origin: ev.origin });
    if (ev.kind !== "digest") continue;
    for (const m of membersOf.all(id) as { id: string }[]) {
      const member = take.get(dispatchId, m.id, req.owner, "in_digest") as { origin: EventOrigin } | undefined;
      if (member === undefined) continue;
      deliver.run(m.id, dispatchId, "member", now);
      delivered.push({ event_id: m.id, origin: member.origin });
    }
  }
  writeAudit(db, clock, {
    actor: "projectd",
    action: "dispatch",
    subject: req.owner,
    runGen: gen.g,
    eventId: scopeEventId,
    detail: { dispatch_id: dispatchId, mode: req.mode, delivered: delivered.map((d) => d.event_id) },
  });
  return { dispatchId, runGen: gen.g, scopeEventId, delivered };
}
