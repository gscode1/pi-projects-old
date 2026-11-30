// Operator requests and the settle rule (D273, D287, 01 §4). Transaction-body functions: the caller owns the
// transaction. A request is an `operator_message` that led to a `thread_start` in the run that delivered it (or a
// follow-up of such work). It stays `open` until a `reply(kind=outcome)` marks each of its items and names its
// threads. While it is open, a live thread covers it, or a `reply(kind=question)` until the operator's next message
// (`asked_msg_id`), or a coordinator card from before D287 while that card is open (`card_id`).

import { PpError } from "@pp/protocol";
import type { Clock } from "../clock/index.ts";
import type { Db } from "../store/db.ts";

export type ItemState = "open" | "done" | "not_done" | "dropped";

export interface RequestItem {
  n: number;
  text: string;
  state: ItemState;
  note: string | null;
  /** D274: the coordinator's URL/ID/sha for an external write, and how far projectd vouches for it. */
  cited: string | null;
  evidence: "observed" | "cited" | null;
}

export interface RequestRow {
  event_id: string;
  status: "open" | "done";
  card_id: string | null;
  asked_msg_id: string | null;
  created_at: number;
}

/** What the coordinator marks in a reply (the optional `outcomes` of `reply`). */
export interface ItemMark {
  item: number;
  state: ItemState;
  note?: string | undefined;
  cited?: string | undefined;
}

const QUOTE_MAX = 240;
const TERMINAL = "('done','failed','cancelled','closed')";
const COLUMNS = "r.event_id, r.status, r.card_id, r.asked_msg_id, r.created_at";
/** `requests r` has an open card of its own (pre-D287) or a question the operator has not answered since. */
const WAITS_ON_OPERATOR = `(EXISTS (SELECT 1 FROM decisions d WHERE d.id = r.card_id AND d.status = 'open')
  OR (r.asked_msg_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM messages m WHERE m.dir = 'in' AND m.author = 'operator' AND m.id > r.asked_msg_id)))`;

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

export function itemsOf(db: Db, eventId: string): RequestItem[] {
  return db
    .prepare("SELECT n, text, state, note, cited, evidence FROM request_items WHERE request_event_id = ? ORDER BY n")
    .all(eventId) as RequestItem[];
}

function addItems(db: Db, clock: Clock, eventId: string, texts: readonly string[]): void {
  const base = (
    db.prepare("SELECT coalesce(max(n), 0) AS m FROM request_items WHERE request_event_id = ?").get(eventId) as {
      m: number;
    }
  ).m;
  const ins = db.prepare(
    "INSERT INTO request_items (request_event_id, n, text, state, updated_at) VALUES (?, ?, ?, 'open', ?)",
  );
  texts.forEach((t, i) => ins.run(eventId, base + i + 1, clip(oneLine(t), 300), clock.wallMs()));
}

/**
 * T1 linking: the request a new thread belongs to. Order: a `follows` parent's request (reopened if it was done), else
 * the newest operator message delivered in this dispatch (a new request), else the request of the thread whose
 * terminal hint this dispatch delivered. `outcomes` are the operator's stated outcomes, in their words; with none, the
 * message itself is the one item.
 */
export function linkRequest(
  db: Db,
  clock: Clock,
  a: { threadId: string; follows?: string | undefined; dispatchId: string; outcomes?: readonly string[] | undefined },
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
  const existing = itemsOf(db, eventId);
  if (existing.length === 0) {
    addItems(
      db,
      clock,
      eventId,
      a.outcomes !== undefined && a.outcomes.length > 0 ? a.outcomes : [requestQuote(db, eventId)],
    );
  } else if (a.outcomes !== undefined && a.outcomes.length > 0) {
    addItems(db, clock, eventId, a.outcomes);
  }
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
       WHERE r.status = 'open'
         AND NOT EXISTS (SELECT 1 FROM threads t WHERE t.request_event_id = r.event_id AND t.state NOT IN ${TERMINAL})
         AND NOT ${WAITS_ON_OPERATOR}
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

function hasLiveWork(db: Db, r: RequestRow): boolean {
  const live = db
    .prepare(`SELECT 1 FROM threads WHERE request_event_id = ? AND state NOT IN ${TERMINAL} LIMIT 1`)
    .get(r.event_id);
  return live !== undefined || waitsOnOperator(db, r.event_id);
}

const ITEM_MARK = { open: "open", done: "done", not_done: "NOT DONE", dropped: "dropped" } as const;

/** One line per item, for hints, `E_UNSETTLED` and `pp status`. */
export function renderItems(items: readonly RequestItem[]): string {
  return items
    .map(
      (i) =>
        `  ${i.n}. [${ITEM_MARK[i.state]}] ${i.text}${i.note === null ? "" : ` (${clip(oneLine(i.note), 120)})`}` +
        (i.cited === null ? "" : ` {${i.evidence ?? "cited"}: ${clip(oneLine(i.cited), 120)}}`),
    )
    .join("\n");
}

/** The coordinator's own open checklist items, echoed so the model sees what it said it would do (guidance). */
function openChecklist(db: Db): string[] {
  const row = db.prepare("SELECT items FROM checklists WHERE owner = 'project'").get() as { items: string } | undefined;
  if (row === undefined) return [];
  try {
    return (JSON.parse(row.items) as { text: string; done: boolean }[])
      .filter((i) => !i.done)
      .slice(0, 10)
      .map((i) => i.text);
  } catch {
    return [];
  }
}

function unsettledError(db: Db, why: string, rows: readonly RequestRow[]): PpError {
  const parts = rows.map((r) => {
    const threads = threadsOfRequest(db, r.event_id);
    return (
      `Operator request ${r.event_id}: "${requestQuote(db, r.event_id)}"\n` +
      `  threads: ${threads.map((t) => `${t.id} (${t.state})`).join(", ") || "none"}\n${renderItems(itemsOf(db, r.event_id))}`
    );
  });
  const checklist = openChecklist(db);
  return new PpError(
    "E_UNSETTLED",
    `${why}\n${parts.join("\n")}\n` +
      (checklist.length === 0 ? "" : `Your open checklist items: ${checklist.join("; ")}\n`) +
      "Settle it in this run with one of: thread_start (follows=<thread>) to continue the work; reply(kind=question) " +
      "asking the operator what they must do or decide (it covers the request until their next message); or " +
      "reply(kind=outcome, refs.thread_ids=<its threads>, outcomes=[{item, state: done|not_done|dropped, note}]) " +
      "marking every item with evidence or the gap.",
    { requests: rows.map((r) => ({ event_id: r.event_id, items: itemsOf(db, r.event_id) })) },
  );
}

/** Throws `E_UNSETTLED` if any open request has nothing live on it (run-end check at a terminal tool, D273). */
export function assertSettled(db: Db): void {
  const rows = unsettledRequests(db);
  if (rows.length > 0) {
    throw unsettledError(db, "E_UNSETTLED: an operator request is open and nothing is working on it.", rows);
  }
}

/** D287: a `reply(kind=question)` covers every request nothing else covers, until the operator's next message. */
function markAsked(db: Db, messageId: string): void {
  for (const r of unsettledRequests(db)) {
    db.prepare("UPDATE requests SET asked_msg_id = ? WHERE event_id = ?").run(messageId, r.event_id);
  }
}

/**
 * `reply`: applies the item marks to the request of the named threads; `kind=question` marks the uncovered requests
 * asked, `kind=outcome` settles the named one. Throws `E_SCHEMA` for a bad mark and `E_UNSETTLED` for an item left
 * unmarked, a `not_done` item with no follow-up thread or open question, or any other request still unsettled
 * afterwards.
 */
export function applyReply(
  db: Db,
  clock: Clock,
  a: {
    kind: string;
    messageId: string;
    dispatchId: string;
    threadIds: readonly string[];
    marks: readonly ItemMark[];
  },
): void {
  const requestIds = [
    ...new Set(
      a.threadIds
        .map(
          (t) =>
            (
              db.prepare("SELECT request_event_id AS r FROM threads WHERE id = ?").get(t) as
                { r: string | null } | undefined
            )?.r,
        )
        .filter((r): r is string => r != null),
    ),
  ];
  if (a.marks.length > 0 && requestIds.length !== 1) {
    throw new PpError("E_SCHEMA", "outcomes need refs.thread_ids naming threads of exactly one operator request");
  }
  const target = requestIds[0];
  const now = clock.wallMs();
  if (target !== undefined) {
    const items = new Map(itemsOf(db, target).map((i) => [i.n, i]));
    for (const m of a.marks) {
      if (!items.has(m.item)) throw new PpError("E_SCHEMA", `request ${target} has no item ${m.item}`);
      if ((m.state === "done" || m.state === "not_done") && (m.note ?? "").trim() === "") {
        throw new PpError("E_SCHEMA", `item ${m.item}: ${m.state} needs a note (the evidence, or the gap)`);
      }
      if (m.state === "dropped" && !dropAllowed(db, target, a.dispatchId)) {
        throw new PpError(
          "E_SCHEMA",
          `item ${m.item}: dropped needs the operator's word: an answered card of this request or an operator message in this run`,
        );
      }
      const cited = m.state === "done" && (m.cited ?? "").trim() !== "" ? (m.cited ?? "").trim() : null;
      db.prepare(
        `UPDATE request_items SET state = ?, note = ?, cited = ?, evidence = ?, updated_at = ?
         WHERE request_event_id = ? AND n = ?`,
      ).run(
        m.state,
        m.note ?? null,
        cited,
        cited === null ? null : evidenceClass(db, a.threadIds, cited),
        now,
        target,
        m.item,
      );
      // A mark back to open reopens a settled request (the operator said it is not done).
      if (m.state === "open") {
        db.prepare(
          "UPDATE requests SET status = 'open', settled_msg_id = NULL, settled_at = NULL WHERE event_id = ?",
        ).run(target);
      }
    }
  }
  if (a.kind === "question") markAsked(db, a.messageId);
  if (a.kind === "outcome") {
    for (const id of requestIds) {
      const req = db.prepare(`SELECT ${COLUMNS} FROM requests r WHERE r.event_id = ?`).get(id) as RequestRow;
      if (req.status !== "open") continue;
      const items = itemsOf(db, id);
      const unmarked = items.filter((i) => i.state === "open");
      if (unmarked.length > 0) {
        throw unsettledError(
          db,
          `E_UNSETTLED: mark every item in the outcome; unmarked: ${unmarked.map((i) => i.n).join(", ")}.`,
          [req],
        );
      }
      // A re-marked `not_done` must be re-stated by this reply: it must have been marked in this call.
      const stale = items.filter((i) => i.state === "not_done" && !a.marks.some((m) => m.item === i.n));
      if (stale.length > 0) {
        throw unsettledError(
          db,
          `E_UNSETTLED: restate item(s) ${stale.map((i) => i.n).join(", ")} (not done) with the current gap.`,
          [req],
        );
      }
      if (items.some((i) => i.state === "not_done")) {
        if (!hasLiveWork(db, req)) {
          throw unsettledError(
            db,
            "E_UNSETTLED: an item is not done, so the request stays open: it needs a follow-up thread, or a " +
              "reply(kind=question) to the operator before this outcome, in this run.",
            [req],
          );
        }
        continue;
      }
      db.prepare("UPDATE requests SET status = 'done', settled_msg_id = ?, settled_at = ? WHERE event_id = ?").run(
        a.messageId,
        now,
        id,
      );
    }
  }
  assertSettled(db);
}

/**
 * D274: "observed" when the cited text names a branch or sha that projectd's own `git ls-remote` saw on the remote for
 * one of the named threads (`workspaces.pushed_sha`); otherwise "cited": the coordinator's word, not checked here.
 */
function evidenceClass(db: Db, threadIds: readonly string[], cited: string): "observed" | "cited" {
  for (const id of threadIds) {
    const w = db.prepare("SELECT branch, pushed_sha FROM workspaces WHERE thread_id = ?").get(id) as
      { branch: string | null; pushed_sha: string | null } | undefined;
    if (w?.pushed_sha == null) continue;
    if (cited.includes(w.pushed_sha.slice(0, 7)) || (w.branch !== null && cited.includes(w.branch))) return "observed";
  }
  return "cited";
}

/** `dropped` is the operator's call: a resolved card of the request, or an operator message in this very run. */
function dropAllowed(db: Db, eventId: string, dispatchId: string): boolean {
  const card = db
    .prepare(
      `SELECT 1 FROM requests r JOIN decisions d ON d.id = r.card_id WHERE r.event_id = ? AND d.status = 'resolved'`,
    )
    .get(eventId);
  if (card !== undefined) return true;
  const msg = db
    .prepare(
      `SELECT 1 FROM deliveries d JOIN events e ON e.id = d.event_id
       WHERE d.dispatch_id = ? AND e.kind = 'operator_message' AND e.id > ? LIMIT 1`,
    )
    .get(dispatchId, eventId);
  return msg !== undefined;
}

/** An open request for the operator: their words, how long it has been open, and each item's state (`pp status`, catch-up). */
export function requestLines(db: Db, r: RequestRow, nowMs: number): string {
  const mins = Math.max(1, Math.round((nowMs - r.created_at) / 60_000));
  const blocked =
    r.card_id !== null &&
    db.prepare("SELECT 1 FROM decisions WHERE id = ? AND status = 'open'").get(r.card_id) !== undefined;
  const waiting = blocked
    ? `, blocked on card ${r.card_id}`
    : waitsOnOperator(db, r.event_id)
      ? ", waiting for your answer"
      : "";
  return `- "${requestQuote(db, r.event_id)}" (open ${mins} min${waiting})\n` + renderItems(itemsOf(db, r.event_id));
}

/** The `StatusView.open_requests` entries (D273). */
export function statusRequests(db: Db): {
  event_id: string;
  said: string;
  since: number;
  blocked_card?: string;
  items: {
    n: number;
    text: string;
    state: ItemState;
    note?: string;
    cited?: string;
    evidence?: "observed" | "cited";
  }[];
}[] {
  return openRequests(db).map((r) => {
    const blocked =
      r.card_id !== null &&
      db.prepare("SELECT 1 FROM decisions WHERE id = ? AND status = 'open'").get(r.card_id) !== undefined;
    return {
      event_id: r.event_id,
      said: requestQuote(db, r.event_id),
      since: r.created_at,
      ...(blocked && r.card_id !== null ? { blocked_card: r.card_id } : {}),
      items: itemsOf(db, r.event_id).map((i) => ({
        n: i.n,
        text: i.text,
        state: i.state,
        ...(i.note === null ? {} : { note: i.note }),
        ...(i.cited === null ? {} : { cited: i.cited }),
        ...(i.evidence === null ? {} : { evidence: i.evidence }),
      })),
    };
  });
}
