// Card reminders (01 §1.1, 03 §6.1, D65, D190): an open card is posted to the operator again 1 h, 4 h and 24 h after it
// was created (`waits.reminders`, offsets from `created_at`), then daily in the catch-up summary (M8). Each reminder is
// a `messages(kind='card', decision_id)` post with push, like the card itself. A card never expires and is never
// answered by a reminder (D10). Wall clock only (01 §6): a gap moves a due reminder to now + 5 min, not into a burst.

import { writeAudit } from "../audit/audit.ts";
import { postOperator } from "../inbox/posts.ts";
import type { Db } from "../store/db.ts";
import { renderCard } from "./create.ts";
import { type CardEnv, inboxCtx, reminderOffsets } from "./env.ts";
import { type CardRow, cardOptions } from "./rows.ts";

/** What a clock gap and a restart move a due reminder to (01 §6, 02 §4 step 8). */
export const REMINDER_DEFER_MS = 5 * 60_000;
/** Least spacing between two reminders of one card, so a late tick never posts several at once. */
const MIN_SPACING_MS = 60_000;

const ago = (ms: number): string => {
  const h = Math.round(ms / 3_600_000);
  return h >= 1 ? `${h} h` : `${Math.round(ms / 60_000)} min`;
};

/** Transaction body: posts reminder `step` of one card if it is still open and due; returns whether it did. */
export function remindCard(env: CardEnv, db: Db, card: CardRow): boolean {
  const now = env.clock.wallMs();
  const offsets = reminderOffsets(env);
  const nextOffset = offsets[card.reminder_step + 1];
  const next = nextOffset === undefined ? null : Math.max(card.created_at + nextOffset, now + MIN_SPACING_MS);
  const won = db
    .prepare(
      `UPDATE decisions SET reminder_step = reminder_step + 1, next_reminder_at = ?, revision = revision + 1
       WHERE id = ? AND status = 'open' AND reminder_step = ? AND next_reminder_at <= ?`,
    )
    .run(next, card.id, card.reminder_step, now).changes;
  if (won !== 1) return false;
  const body = renderCard(card.id, {
    threadId: card.thread_id,
    question: card.question,
    options: cardOptions(card),
    recommended: card.recommended,
    reason: card.reason,
    origin: card.origin,
  });
  postOperator(inboxCtx(env, db), {
    kind: "card",
    text: `Reminder, open for ${ago(now - card.created_at)}.\n${body}`,
    decisionId: card.id,
  });
  writeAudit(db, env.clock, {
    actor: "projectd",
    action: "card_reminded",
    subject: card.thread_id ?? card.id,
    detail: { decision_id: card.id, step: card.reminder_step + 1 },
  });
  return true;
}

/** The tick's pass: every open card whose reminder is due, one transaction each. Returns how many were posted. */
export function remindCards(env: CardEnv): number {
  const due = env.db
    .prepare(
      `SELECT id FROM decisions WHERE status = 'open' AND next_reminder_at IS NOT NULL AND next_reminder_at <= ?
       ORDER BY next_reminder_at, id`,
    )
    .all(env.clock.wallMs()) as { id: string }[];
  let n = 0;
  for (const { id } of due) {
    const posted = env.txns.tx("decision", (db) => {
      const card = db.prepare("SELECT * FROM decisions WHERE id = ?").get(id) as CardRow | undefined;
      return card !== undefined && card.status === "open" && remindCard(env, db, card);
    });
    if (posted) n++;
  }
  return n;
}

/** A reminder already due when a clock gap is seen moves to `now + 5 min` instead of firing (01 §6, D163). */
export function deferCardReminders(db: Db, wallNow: number): number {
  return db
    .prepare(
      `UPDATE decisions SET next_reminder_at = ? WHERE status = 'open' AND next_reminder_at IS NOT NULL
         AND next_reminder_at <= ?`,
    )
    .run(wallNow + REMINDER_DEFER_MS, wallNow).changes as number;
}
