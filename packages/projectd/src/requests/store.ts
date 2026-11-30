// Operator requests and the settle rule (D273, D287, D304, 01 §4). Transaction-body functions: the caller owns the
// transaction. A request is an `operator_message` that led to a `thread_start` in the run that delivered it (or a
// follow-up of such work). It stays `open` until a `reply(kind=outcome)` names its threads once none of them is still
// working. While it is open, a live thread covers it, or a `reply(kind=question)` until the operator's next message
// (`asked_msg_id`), or a coordinator card from before D287 while that card is open (`card_id`). Nothing else covers
// it: the coordinator's terminal tools are refused (`E_UNSETTLED`) until something does.

import { PpError } from "@pp/protocol";
import type { Clock } from "../clock/index.ts";
import type { Db } from "../store/db.ts";

export interface RequestRow {
  event_id: string;
  status: "open" | "done";
  card_id: string | null;
  asked_msg_id: string | null;
  created_at: number;
}

const QUOTE_MAX = 240;
const TERMINAL = "('done','failed','cancelled','closed')";
const COLUMNS = "r.event_id, r.status, r.card_id, r.asked_msg_id, r.created_at";
/** `requests r` has an open card of its own (pre-D287) or a question the operator has not answered since. */
const WAITS_ON_OPERATOR = `(EXISTS (SELECT 1 FROM decisions d WHERE d.id = r.card_id AND d.status = 'open')
  OR (r.asked_msg_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM messages m WHERE m.dir = 'in' AND m.author = 'operator' AND m.id > r.asked_msg_id)))`;
/** `requests r` has a thread that is not finished. */
const HAS_LIVE_THREAD = `EXISTS (SELECT 1 FROM threads t WHERE t.request_event_id = r.event_id
  AND t.state NOT IN ${TERMINAL})`;

const oneLine = (s: string): string => s.replace(/\s+/g, " ").trim();
const clip = (s: string, n: number): string => (s.length <= n ? s : `${s.slice(0, n - 1)}…`);

/** The operator's words of a request, from the stored event. */
export function requestQuote(db: Db, eventId: string): string {
  const row = db.prepare("SELECT payload FROM events WHERE id = ?").get(eventId) as { payload: string } | undefined;
  if (row === undefined) return "";
  try {
    const text = (JSON.parse(row.payload) as Record<string, unknown>)["text"];
    return typeof text === "string" ? clip(oneLine(text), QUOTE_MAX) : "";
  } catch {
    return "";
  }
}

/**
 * T1 linking: the request a new thread belongs to. Order: a `follows` parent's request (reopened if it was done), else
 * the newest operator message delivered in this dispatch (a new request), else the request of the thread whose
 * terminal hint this dispatch delivered.
 */
export function linkRequest(
  db: Db,
  clock: Clock,
  a: { threadId: string; follows?: string | undefined; dispatchId: string },
): string | null {
  let eventId: string | null = null;
  if (a.follows !== undefined) {
    const p = db.prepare("SELECT request_event_id AS r FROM threads WHERE id = ?").get(a.follows) as
      { r: string | null } | undefined;
    eventId = p?.r ?? null;
  }
  if (eventId === null) {
    const m = db
      .prepare(
        `SELECT e.id FROM deliveries d JOIN events e ON e.id = d.event_id
         WHERE d.dispatch_id = ? AND e.kind = 'operator_message' ORDER BY e.id DESC LIMIT 1`,
      )
      .get(a.dispatchId) as { id: string } | undefined;
    if (m !== undefined) {
      db.prepare("INSERT OR IGNORE INTO requests (event_id, status, created_at) VALUES (?, 'open', ?)").run(
        m.id,
        clock.wallMs(),
      );
      eventId = m.id;
    }
  }
  if (eventId === null) {
    const h = db
      .prepare(
        `SELECT t.request_event_id AS r FROM deliveries d JOIN events e ON e.id = d.event_id
         JOIN threads t ON t.id = e.thread_id
         WHERE d.dispatch_id = ? AND e.kind = 'hint' AND t.request_event_id IS NOT NULL ORDER BY e.id DESC LIMIT 1`,
      )
      .get(a.dispatchId) as { r: string } | undefined;
    eventId = h?.r ?? null;
  }
  if (eventId === null) return null;
  db.prepare("UPDATE threads SET request_event_id = ? WHERE id = ?").run(eventId, a.threadId);
  // More work on a settled request reopens it.
  db.prepare("UPDATE requests SET status = 'open', settled_msg_id = NULL, settled_at = NULL WHERE event_id = ?").run(
    eventId,
  );
  return eventId;
}

/**
 * Open requests with no live thread that wait on nobody: nothing is working on them, and the operator was not asked
 * or has written since the question (D287: their answer is the coordinator's to act on).
 */
export function unsettledRequests(db: Db): RequestRow[] {
  return db
    .prepare(
      `SELECT ${COLUMNS} FROM requests r
       WHERE r.status = 'open' AND NOT ${HAS_LIVE_THREAD} AND NOT ${WAITS_ON_OPERATOR}
       ORDER BY r.created_at, r.event_id`,
    )
    .all() as RequestRow[];
}

export function openRequests(db: Db): RequestRow[] {
  return db
    .prepare(`SELECT ${COLUMNS} FROM requests r WHERE r.status = 'open' ORDER BY r.created_at, r.event_id`)
    .all() as RequestRow[];
}

function waitsOnOperator(db: Db, eventId: string): boolean {
  return (
    db.prepare(`SELECT 1 FROM requests r WHERE r.event_id = ? AND ${WAITS_ON_OPERATOR}`).get(eventId) !== undefined
  );
}

export function threadsOfRequest(db: Db, eventId: string): { id: string; state: string }[] {
  return db.prepare("SELECT id, state FROM threads WHERE request_event_id = ? ORDER BY seq").all(eventId) as {
    id: string;
    state: string;
  }[];
}

function threadList(db: Db, eventId: string): string {
  return (
    threadsOfRequest(db, eventId)
      .map((t) => `${t.id} (${t.state})`)
      .join(", ") || "none"
  );
}

/** Throws `E_UNSETTLED` if any open request has nothing live on it (run-end check at a terminal tool, D273). */
export function assertSettled(db: Db): void {
  const rows = unsettledRequests(db);
  if (rows.length === 0) return;
  const parts = rows.map(
    (r) =>
      `Operator request ${r.event_id}: "${requestQuote(db, r.event_id)}"\n  threads: ${threadList(db, r.event_id)}`,
  );
  throw new PpError(
    "E_UNSETTLED",
    `E_UNSETTLED: an operator request is open and nothing is working on it.\n${parts.join("\n")}\n` +
      "Settle it in this run with one of: thread_start (follows=<thread>) to continue the work; reply(kind=question) " +
      "asking the operator what they must do or decide (it covers the request until their next message); or " +
      "reply(kind=outcome, refs.thread_ids=<its threads>) telling the operator the result, gaps included.",
    { requests: rows.map((r) => ({ event_id: r.event_id, threads: threadsOfRequest(db, r.event_id) })) },
  );
}

/**
 * `reply`: `kind=question` marks every request nothing else covers as asked (D287); `kind=outcome` settles each
 * request of the named threads that has no live thread left (D304). Then the settle rule must hold (`E_UNSETTLED`
 * rolls the reply back).
 */
export function applyReply(
  db: Db,
  clock: Clock,
  a: { kind: string; messageId: string; threadIds: readonly string[] },
): void {
  if (a.kind === "question") {
    for (const r of unsettledRequests(db)) {
      db.prepare("UPDATE requests SET asked_msg_id = ? WHERE event_id = ?").run(a.messageId, r.event_id);
    }
  }
  if (a.kind === "outcome" && a.threadIds.length > 0) {
    db.prepare(
      `UPDATE requests AS r SET status = 'done', settled_msg_id = ?, settled_at = ?
       WHERE r.status = 'open' AND NOT ${HAS_LIVE_THREAD}
         AND r.event_id IN (SELECT t.request_event_id FROM threads t
                            WHERE t.id IN (SELECT value FROM json_each(?)))`,
    ).run(a.messageId, clock.wallMs(), JSON.stringify([...new Set(a.threadIds)]));
  }
  assertSettled(db);
}

function blockingCard(db: Db, r: RequestRow): string | undefined {
  if (r.card_id === null) return undefined;
  return db.prepare("SELECT 1 FROM decisions WHERE id = ? AND status = 'open'").get(r.card_id) === undefined
    ? undefined
    : r.card_id;
}

/** An open request for the operator: their words, how long it has been open and what it waits on (catch-up). */
export function requestLines(db: Db, r: RequestRow, nowMs: number): string {
  const mins = Math.max(1, Math.round((nowMs - r.created_at) / 60_000));
  const card = blockingCard(db, r);
  const waiting =
    card !== undefined
      ? `, blocked on card ${card}`
      : waitsOnOperator(db, r.event_id)
        ? ", waiting for your answer"
        : "";
  return `- "${requestQuote(db, r.event_id)}" (open ${mins} min${waiting}; threads: ${threadList(db, r.event_id)})`;
}

/** The `StatusView.open_requests` entries (D273). */
export function statusRequests(db: Db): { event_id: string; said: string; since: number; blocked_card?: string }[] {
  return openRequests(db).map((r) => {
    const card = blockingCard(db, r);
    return {
      event_id: r.event_id,
      said: requestQuote(db, r.event_id),
      since: r.created_at,
      ...(card === undefined ? {} : { blocked_card: card }),
    };
  });
}
