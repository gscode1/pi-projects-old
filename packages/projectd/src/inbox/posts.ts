// Operator posts written by projectd itself (01 §0, §5): a `messages(dir='out')` row the CLI pulls by cursor, so the
// commit is the delivery (D26), plus a push `outbox` row in the same transaction when a push channel is on (02 §1.3).
// Transaction-body functions: call them inside the transaction that makes the change they report.

import type { Clock } from "../clock/index.ts";
import type { IdGen } from "../ids.ts";
import type { Db } from "../store/db.ts";

export type ProjectdPostKind = "notice" | "catch_up" | "ack" | "card";
/** The coordinator's `reply` kinds (04 §1.3); its posts take the same path as projectd's own (D26). */
export type ReplyPostKind = "outcome" | "info" | "question" | "ack";

export type ProjectdPost = {
  text: string;
  eventId?: string;
  opId?: string;
  decisionId?: string;
} & ({ kind: ProjectdPostKind; author?: "projectd" } | { kind: ReplyPostKind; author: "coordinator" });

export interface PostContext {
  db: Db;
  clock: Clock;
  ids: IdGen;
  /** `channels.ntfy.enabled`: also queue a content-free push (03 §5 channel rules). */
  push?: boolean;
  /**
   * Wakes operator-socket long polls (`OperatorSocket.notifyOutbound`). Called inside the transaction: a woken
   * `replies.pull` resumes in a later microtask, after the synchronous commit, so it sees the row (or, on a rollback,
   * finds nothing new and waits again).
   */
  onOutbound?: () => void;
}

/** Writes the post (and its push row); returns the `messages` id. */
export function postOperator(ctx: PostContext, post: ProjectdPost): string {
  const { db, clock, ids } = ctx;
  const id = ids();
  const now = clock.wallMs();
  db.prepare(
    `INSERT INTO messages (id, dir, channel, author, kind, text, event_id, op_id, decision_id, created_at)
     VALUES (?, 'out', 'cli', ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    post.author ?? "projectd",
    post.kind,
    post.text,
    post.eventId ?? null,
    post.opId ?? null,
    post.decisionId ?? null,
    now,
  );
  if (ctx.push === true) {
    // The payload is exactly "N items need you": no titles, ids or text leave the machine (03 §5).
    const unseen = db.prepare(`SELECT count(*) AS n FROM messages WHERE dir = 'out' AND seen_at IS NULL`).get() as {
      n: number;
    };
    db.prepare(
      `INSERT INTO outbox (id, channel, message_id, body, idempotent, next_attempt_at, created_at)
       VALUES (?, 'ntfy', ?, ?, 1, ?, ?)`,
    ).run(ids(), id, `${unseen.n} items need you`, now, now);
  }
  ctx.onOutbound?.();
  return id;
}
