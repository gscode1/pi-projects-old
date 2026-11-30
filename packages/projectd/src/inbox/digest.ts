// Hints and the digest flush (01 §5.3, 02 §1.2; D106-D108, D306). A hint is a queued `events` row (`kind='hint'`)
// that reaches the coordinator only as a digest member. Queued hints are **due** when one carries a flush trigger:
// that wakes the coordinator at once. Any other hint rides along with the coordinator's next dispatch (`rideAlong`,
// K3). Both rules read durable rows only, so a restart keeps them. Transaction-body functions: the caller owns the
// transaction, so a hint with a trigger commits together with its digest and with the change that caused it.

import { writeAudit } from "../audit/audit.ts";
import type { Db } from "../store/db.ts";
import { forwardWhileDegraded } from "../mode/degraded.ts";
import { coordinatorSingleMode, digestsHeld } from "./dispatch.ts";
import { createDigest, enqueueEvent, type InboxContext } from "./events.ts";

/** The 01 §5.3 events that flush the digest at once. */
export const FLUSH_TRIGGERS = [
  "waiting_coordinator",
  "done",
  "failed",
  "card_created",
  "card_answered",
  "deadline_extended",
] as const;
export type FlushTrigger = (typeof FLUSH_TRIGGERS)[number];

/** Why a flush ran: a trigger, or a dispatch the queued hints ride along with (01 §5.3, D306). */
export type FlushReason = FlushTrigger | "ride_along";

/** A hint's text is a summary of at most 1 KiB (prd §3.2 step 6); longer text is cut, never rejected. */
export const HINT_TEXT_MAX_BYTES = 1024;

export interface NewHint {
  /** The writer, as provenance (prd §3.2): `thread` for a report summary, else `projectd`. */
  origin: "thread" | "projectd";
  /** The thread the hint is about. */
  threadId?: string;
  text: string;
  /** Set when the change behind the hint is one of the 01 §5.3 immediate flush triggers. */
  flush?: FlushTrigger;
  /** Extra ids for the coordinator (report id, card id, …); data, never instructions. */
  data?: Readonly<Record<string, unknown>>;
}

export interface HintAdded {
  hintId: string;
  /** The digest the hint went into, when its arrival made the digest due. */
  digestId: string | null;
}

/** Enqueues the hint and flushes the digest in the same transaction if that makes it due. */
export function addHint(ctx: InboxContext, h: NewHint): HintAdded {
  const payload: Record<string, unknown> = { ...h.data, text: truncateUtf8(h.text, HINT_TEXT_MAX_BYTES) };
  if (h.threadId !== undefined) payload["thread_id"] = h.threadId;
  if (h.flush !== undefined) payload["flush"] = h.flush;
  const hintId = enqueueEvent(ctx, {
    kind: "hint",
    target: "coordinator",
    origin: h.origin,
    payload,
    ...(h.threadId === undefined ? {} : { threadId: h.threadId }),
  });
  if (h.flush !== undefined && h.threadId !== undefined) forwardWhileDegraded(ctx, h.threadId, h.flush);
  // D306: with no window, a thread's queued hints without a trigger could pile up until the next dispatch; the newest
  // one describes the thread, so it supersedes the older ones and the digest stays bounded by the thread count.
  if (h.flush === undefined && h.threadId !== undefined) {
    ctx.db
      .prepare(
        `UPDATE events SET status = 'superseded' WHERE target = 'coordinator' AND kind = 'hint' AND status = 'queued'
           AND thread_id = ? AND id <> ? AND json_extract(payload, '$.flush') IS NULL`,
      )
      .run(h.threadId, hintId);
  }
  return { hintId, digestId: flushDigest(ctx) };
}

interface QueuedHint {
  id: string;
  created_at: number;
  flush: string | null;
}

/** Hints eligible for a digest now, oldest first: queued, not held (`available_at`, K8). */
function queuedHints(db: Db, now: number): QueuedHint[] {
  return db
    .prepare(
      `SELECT id, created_at, json_extract(payload, '$.flush') AS flush FROM events
       WHERE target = 'coordinator' AND kind = 'hint' AND status = 'queued' AND available_at <= ?
       ORDER BY created_at, id`,
    )
    .all(now) as QueuedHint[];
}

/** The flush trigger that makes the queued hints due now, or `null` (01 §5.3); always `null` while held. */
export function flushDue(db: Db, now: number): FlushTrigger | null {
  if (digestsHeld(db)) return null;
  return dueTrigger(queuedHints(db, now));
}

function dueTrigger(hints: readonly QueuedHint[]): FlushTrigger | null {
  const trigger = hints.find((h) => h.flush !== null && (FLUSH_TRIGGERS as readonly string[]).includes(h.flush));
  return trigger === undefined ? null : (trigger.flush as FlushTrigger);
}

/**
 * Flushes the due hints into the digest and returns the digest id, or `null` when nothing is due (D106, D306);
 * `rideAlong` flushes whatever is queued, due or not (a dispatch is going out anyway):
 * - normal mode: every queued hint joins the queued digest if one is waiting (there is one digest), else a new one;
 * - one-event mode (D62, D87): a digest carries one member, the oldest queued hint, and a new one is made only when
 *   no digest is queued; the next flush check takes the next hint, so a trigger still drains every older hint;
 * - a project fault: nothing is flushed, digests are not dispatched (01 §2.3, D72). The hints and their triggers stay
 *   queued and flush when the fault clears. (While `capped` nothing is dispatched to the coordinator at all, D294.)
 */
export function flushDigest(ctx: InboxContext, opts: { rideAlong?: boolean } = {}): string | null {
  const { db, clock } = ctx;
  if (digestsHeld(db)) return null;
  const now = clock.wallMs();
  const hints = queuedHints(db, now);
  if (hints.length === 0) return null;
  const reason: FlushReason | null = dueTrigger(hints) ?? (opts.rideAlong === true ? "ride_along" : null);
  if (reason === null) return null;
  const queued = db
    .prepare(
      `SELECT id FROM events WHERE target = 'coordinator' AND kind = 'digest' AND status = 'queued'
       ORDER BY created_at DESC, id DESC LIMIT 1`,
    )
    .get() as { id: string } | undefined;
  let digestId: string;
  let members: string[];
  if (coordinatorSingleMode(db)) {
    if (queued !== undefined) return null;
    members = [(hints[0] as QueuedHint).id];
    digestId = createDigest(ctx, members);
  } else {
    members = hints.map((h) => h.id);
    digestId = queued === undefined ? createDigest(ctx, members) : extendDigest(ctx, queued.id, members);
  }
  writeAudit(db, clock, {
    actor: "projectd",
    action: "digest_flush",
    subject: "coordinator",
    eventId: digestId,
    detail: { reason, members, merged: queued !== undefined && digestId === queued.id },
  });
  return digestId;
}

/**
 * K3 (D306): the hints that are not due ride along with a dispatch that goes out anyway. Outside one-event mode and
 * while digests are not held, every queued hint joins the queued digest, which is added to the selected events.
 * Call inside the dispatch transaction, after `selectCoordinatorEvents`.
 */
export function rideAlong(ctx: InboxContext, selected: readonly string[]): string[] {
  const { db } = ctx;
  if (selected.length === 0 || digestsHeld(db) || coordinatorSingleMode(db)) return [...selected];
  const digest =
    flushDigest(ctx, { rideAlong: true }) ??
    (
      db
        .prepare(
          `SELECT id FROM events WHERE target = 'coordinator' AND kind = 'digest' AND status = 'queued'
             AND available_at <= ? ORDER BY created_at DESC, id DESC LIMIT 1`,
        )
        .get(ctx.clock.wallMs()) as { id: string } | undefined
    )?.id;
  return digest === undefined || selected.includes(digest) ? [...selected] : [...selected, digest];
}

/** Adds queued hints to a digest that is still queued: membership stays atomic (02 §1.2). */
function extendDigest(ctx: InboxContext, digestId: string, memberIds: readonly string[]): string {
  const { db } = ctx;
  const take = db.prepare(
    `UPDATE events SET status = 'in_digest' WHERE id = ? AND kind = 'hint' AND target = 'coordinator'
       AND status = 'queued'`,
  );
  const link = db.prepare(`INSERT INTO digest_members (digest_id, event_id) VALUES (?, ?)`);
  for (const id of memberIds) {
    if (take.run(id).changes !== 1) throw new RangeError(`event ${id} is not a queued coordinator hint`);
    link.run(digestId, id);
  }
  const all = db
    .prepare(
      `SELECT m.event_id AS id FROM digest_members m JOIN events e ON e.id = m.event_id
       WHERE m.digest_id = ? AND m.open = 1 ORDER BY e.created_at, e.id`,
    )
    .all(digestId) as { id: string }[];
  db.prepare(`UPDATE events SET payload = ? WHERE id = ?`).run(
    JSON.stringify({ members: all.map((r) => r.id) }),
    digestId,
  );
  return digestId;
}

/**
 * D76, 01 §5.3: a `waiting_coordinator` expiry starts when the digest carrying the entry's hint is delivered. Call in
 * the dispatch transaction after `commitDispatch`; sets `threads.wait_expires_at` = now + `waits.coordinator_expiry`
 * for each thread whose `waiting_coordinator` hint this dispatch delivered, if still waiting and not set yet (the
 * entry transition clears it). Returns the thread ids.
 */
export function startWaitExpiries(ctx: InboxContext, dispatchId: string, expiryMs: number): string[] {
  const { db, clock } = ctx;
  const rows = db
    .prepare(
      `SELECT DISTINCT e.thread_id AS id FROM deliveries d JOIN events e ON e.id = d.event_id
       WHERE d.dispatch_id = ? AND d.mode = 'member' AND e.kind = 'hint' AND e.thread_id IS NOT NULL
         AND json_extract(e.payload, '$.flush') = 'waiting_coordinator'`,
    )
    .all(dispatchId) as { id: string }[];
  const set = db.prepare(
    `UPDATE threads SET wait_expires_at = ?
     WHERE id = ? AND state = 'waiting_coordinator' AND wait_expires_at IS NULL`,
  );
  const at = clock.wallMs() + expiryMs;
  return rows.filter((r) => set.run(at, r.id).changes === 1).map((r) => r.id);
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const ellipsis = "…";
  let out = "";
  let bytes = Buffer.byteLength(ellipsis, "utf8");
  for (const ch of text) {
    const n = Buffer.byteLength(ch, "utf8");
    if (bytes + n > maxBytes) break;
    out += ch;
    bytes += n;
  }
  return out + ellipsis;
}
