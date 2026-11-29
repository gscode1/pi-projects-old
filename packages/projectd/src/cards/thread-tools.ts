// The card halves of two coordinator thread tools (01 §1.3 T20, T25; D65, D66): a late `thread_send` that answers a
// ticket a T18 projectd card escalated resolves that card "by coordinator" (the only non-operator resolution of a
// projectd card, 01 §1.5), and `thread_restart` of a `failed` thread opens the T25 card "restart t<n>?".

import { writeAudit } from "../audit/audit.ts";
import type { InboxContext } from "../inbox/events.ts";
import { postOperator } from "../inbox/posts.ts";
import type { Db } from "../store/db.ts";
import { createProjectdCard } from "./create.ts";
import type { CardEnv } from "./env.ts";

/** `card_answered.detail.action` of a T20 resolution (D125). */
const TICKET_ANSWER = "ticket_answer";

export interface EscalationCard {
  id: string;
  question: string;
}

/** T20: the ticket's linked card while it is an open projectd card (01 §1.5), else undefined. */
export function escalationCard(db: Db, decisionId: string | null): EscalationCard | undefined {
  if (decisionId === null) return undefined;
  const card = db.prepare("SELECT id, origin, status, question FROM decisions WHERE id = ?").get(decisionId) as
    { id: string; origin: string; status: string; question: string } | undefined;
  return card?.origin === "projectd" && card.status === "open" ? { id: card.id, question: card.question } : undefined;
}

/**
 * T20 inside the `thread_send` transaction: CAS the card `open → resolved` by the coordinator and tell the operator it
 * is no longer needed. Returns false when the card was answered first (the CAS lost); then nothing changed.
 */
export function resolveByCoordinator(
  ctx: InboxContext,
  card: EscalationCard,
  t: { threadId: string; seq: number; opId: string },
): boolean {
  const won = ctx.db
    .prepare(
      `UPDATE decisions SET status = 'resolved', resolved_by = 'coordinator', resolved_at = ?,
         revision = revision + 1 WHERE id = ? AND status = 'open'`,
    )
    .run(ctx.clock.wallMs(), card.id).changes;
  if (won !== 1) return false;
  writeAudit(ctx.db, ctx.clock, {
    actor: "coordinator",
    action: "card_answered",
    subject: t.threadId,
    opId: t.opId,
    detail: { decision_id: card.id, option: null, action: TICKET_ANSWER, message_id: null },
  });
  postOperator(ctx, {
    kind: "notice",
    text: `No longer needed: the coordinator answered t${t.seq}'s question "${card.question.slice(0, 200)}".`,
    opId: t.opId,
    decisionId: card.id,
  });
  return true;
}

/**
 * T25's `restartCard` seam of the thread tools (D116): the blocking, operator-only projectd card "restart t<n>?"; one
 * card per entry into `failed` (D119's identity uses the state's entry time), so a repeat returns the same card.
 */
export function restartCard(env: CardEnv) {
  return (db: Db, t: { threadId: string; seq: number; cause: string | null; reason: string; opId: string }): string => {
    const row = db.prepare("SELECT state_since FROM threads WHERE id = ?").get(t.threadId) as
      { state_since: number } | undefined;
    if (row === undefined) throw new RangeError(`no thread ${t.threadId}`);
    return createProjectdCard(env, db, { threadId: t.threadId, cause: "restart", since: row.state_since }).decisionId;
  };
}
