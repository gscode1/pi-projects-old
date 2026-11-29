// `replies.pull` (04 §3, D26): the operator's posts by cursor. projectd is the only writer and every message id is a
// monotonic ULID generated inside its write transaction, so `WHERE dir='out' AND id > ? ORDER BY id` is complete and
// gap-free, and a client that keeps its cursor never sees a post twice.

import { type MessageView, PpError, type RepliesPullParams, type RepliesPullResult } from "@pp/protocol";
import type { Clock } from "../clock/index.ts";
import type { Db } from "../store/db.ts";
import type { MethodContext } from "./methods.ts";

export const DEFAULT_PULL_LIMIT = 100;

interface MessageRow {
  id: string;
  dir: "in" | "out";
  author: MessageView["author"];
  kind: MessageView["kind"];
  text: string;
  created_at: number;
  seen_at: number | null;
  event_id: string | null;
  decision_id: string | null;
  op_id: string | null;
}

export const cursorOf = (messageId: string): string => `m:${messageId}`;

function messageIdOf(cursor: string): string {
  if (!cursor.startsWith("m:")) throw new PpError("E_SCHEMA", `invalid cursor ${JSON.stringify(cursor)}`);
  return cursor.slice(2);
}

export function messageView(db: Db, row: MessageRow): MessageView {
  const acked =
    row.op_id === null
      ? []
      : (db.prepare("SELECT id, message_id FROM events WHERE ack_op_id = ? ORDER BY id").all(row.op_id) as {
          id: string;
          message_id: string | null;
        }[]);
  const v: MessageView = {
    message_id: row.id,
    dir: row.dir,
    author: row.author,
    kind: row.kind,
    text: row.text,
    created_at: row.created_at,
    acks: acked.map((e) => e.id),
    in_reply_to_message_ids: acked.flatMap((e) => (e.message_id === null ? [] : [e.message_id])),
  };
  if (row.seen_at !== null) v.seen_at = row.seen_at;
  if (row.event_id !== null) v.event_id = row.event_id;
  if (row.decision_id !== null) v.decision_id = row.decision_id;
  return v;
}

const COLUMNS = "id, dir, author, kind, text, created_at, seen_at, event_id, decision_id, op_id";

/** One pull in one transaction: read the page, optionally mark it seen, count what is still unseen. */
export function pullOnce(db: Db, clock: Clock, p: RepliesPullParams): RepliesPullResult {
  const limit = p.limit ?? DEFAULT_PULL_LIMIT;
  return db
    .transaction((): RepliesPullResult => {
      let rows: MessageRow[];
      if (p.cursor !== undefined) {
        rows = db
          .prepare(`SELECT ${COLUMNS} FROM messages WHERE dir = 'out' AND id > ? ORDER BY id LIMIT ?`)
          .all(messageIdOf(p.cursor), limit) as MessageRow[];
      } else {
        // No cursor: start at the oldest unseen post (a client that lost its cursor re-reads from there).
        rows = db
          .prepare(
            `SELECT ${COLUMNS} FROM messages WHERE dir = 'out'
               AND id >= (SELECT min(id) FROM messages WHERE dir = 'out' AND seen_at IS NULL)
             ORDER BY id LIMIT ?`,
          )
          .all(limit) as MessageRow[];
      }
      if (p.mark_seen === true && rows.length > 0) {
        const now = clock.wallMs();
        const mark = db.prepare("UPDATE messages SET seen_at = ? WHERE id = ? AND seen_at IS NULL");
        for (const r of rows) {
          if (r.seen_at === null) {
            mark.run(now, r.id);
            r.seen_at = now;
          }
        }
      }
      const last = rows.at(-1);
      let cursor: string | null;
      if (last !== undefined) cursor = cursorOf(last.id);
      else if (p.cursor !== undefined) cursor = p.cursor;
      else {
        // Nothing unseen: hand out the newest post's cursor so the next pull returns only newer ones.
        const newest = db.prepare("SELECT max(id) AS id FROM messages WHERE dir = 'out'").get() as {
          id: string | null;
        };
        cursor = newest.id === null ? null : cursorOf(newest.id);
      }
      const unseen = (
        db.prepare("SELECT count(*) AS n FROM messages WHERE dir = 'out' AND seen_at IS NULL").get() as { n: number }
      ).n;
      return { items: rows.map((r) => messageView(db, r)), cursor, unseen };
    })
    .immediate();
}

/**
 * Long poll: with `wait_ms`, an empty page waits for the next outbound post (or the deadline, or the connection's
 * end) and pulls again. The `res` is the only frame; no `evt` is streamed.
 */
export async function pullReplies(ctx: MethodContext, p: RepliesPullParams): Promise<RepliesPullResult> {
  const { db, clock } = ctx.deps;
  let res = pullOnce(db, clock, p);
  const waitMs = p.wait_ms ?? 0;
  if (res.items.length > 0 || waitMs === 0) return res;
  // The cursor a waiting pull resumes from: without one, the first result already fixed the start point.
  const next: RepliesPullParams = { ...p };
  if (res.cursor !== null) next.cursor = res.cursor;
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), waitMs);
  const onAbort = () => deadline.abort();
  ctx.signal.addEventListener("abort", onAbort, { once: true });
  const expired = new Promise<void>((r) => deadline.signal.addEventListener("abort", () => r(), { once: true }));
  try {
    while (!deadline.signal.aborted) {
      await Promise.race([ctx.outbound(), expired]);
      res = pullOnce(db, clock, next.cursor === undefined ? p : next);
      if (res.items.length > 0) return res;
    }
    return res;
  } finally {
    clearTimeout(timer);
    ctx.signal.removeEventListener("abort", onAbort);
  }
}
