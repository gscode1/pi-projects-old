// Reads of the `decisions` table (02 §7): the card row, its option actions (D119), the views of 04 §1.3 and the
// blocking test of D10 (a card with a `thread_id` is an obligation of that thread while it is open).

import type { DecisionView } from "@pp/protocol";
import type { Db } from "../store/db.ts";
import type { OptionAction } from "./options.ts";

export interface CardRow {
  id: string;
  thread_id: string | null;
  question: string;
  options: string;
  recommended: number;
  reason: string;
  origin: "coordinator" | "projectd";
  status: "open" | "resolved" | "cancelled";
  resolved_by: "operator" | "coordinator" | null;
  answer: number | null;
  answered_by_message_id: string | null;
  reminder_step: number;
  next_reminder_at: number | null;
  op_id: string;
  created_at: number;
  resolved_at: number | null;
}

export function getCard(db: Db, id: string): CardRow | undefined {
  return db.prepare("SELECT * FROM decisions WHERE id = ?").get(id) as CardRow | undefined;
}

export function cardOptions(card: Pick<CardRow, "options">): string[] {
  return JSON.parse(card.options) as string[];
}

/** The operation that created a projectd card; its args carry the option actions (D119). */
export const PROJECTD_CARD_TOOL = "projectd_card";

/** Each option's action: a projectd card's from its creating operation, a coordinator card's are plain answers. */
export function cardActions(db: Db, card: Pick<CardRow, "op_id" | "options" | "origin">): OptionAction[] {
  const n = cardOptions(card).length;
  if (card.origin === "projectd") {
    const op = db.prepare("SELECT tool, args FROM operations WHERE id = ?").get(card.op_id) as
      { tool: string; args: string } | undefined;
    if (op?.tool === PROJECTD_CARD_TOOL) {
      const actions = (JSON.parse(op.args) as { actions?: OptionAction[] }).actions;
      if (actions !== undefined && actions.length === n) return actions;
    }
    throw new RangeError(`projectd card ${card.op_id} has no option actions`);
  }
  return Array.from({ length: n }, () => "answer" as const);
}

/** The cause a projectd card was made for (`provider_error` resumes also reset the streak). */
export function cardCause(db: Db, card: Pick<CardRow, "op_id" | "origin">): string | null {
  if (card.origin !== "projectd") return null;
  const op = db.prepare("SELECT args FROM operations WHERE id = ?").get(card.op_id) as { args: string } | undefined;
  return op === undefined ? null : ((JSON.parse(op.args) as { cause?: string }).cause ?? null);
}

/** Open blocking cards of a thread, oldest first (D10). */
export function openBlockingCards(db: Db, threadId: string): string[] {
  return (
    db
      .prepare("SELECT id FROM decisions WHERE thread_id = ? AND status = 'open' ORDER BY created_at, id")
      .all(threadId) as { id: string }[]
  ).map((r) => r.id);
}

export function hasOpenBlockingCard(db: Db, threadId: string): boolean {
  return openBlockingCards(db, threadId).length > 0;
}

/** T18's guard (D65): an open card linked to one of the thread's open tickets holds the wait expiry. */
export function hasLinkedOpenCard(db: Db, threadId: string): boolean {
  return (
    db
      .prepare(
        `SELECT 1 FROM tickets k JOIN decisions d ON d.id = k.decision_id
         WHERE k.thread_id = ? AND k.status = 'open' AND d.status = 'open' LIMIT 1`,
      )
      .get(threadId) !== undefined
  );
}

export function decisionView(db: Db, card: CardRow): DecisionView {
  const tickets = (
    db.prepare("SELECT id FROM tickets WHERE decision_id = ? ORDER BY created_at, id").all(card.id) as { id: string }[]
  ).map((t) => t.id);
  return {
    decision_id: card.id,
    ...(card.thread_id === null ? {} : { thread_id: card.thread_id }),
    origin: card.origin,
    question: card.question,
    options: cardOptions(card),
    recommended: card.recommended,
    reason: card.reason,
    status: card.status,
    ...(card.answer === null ? {} : { answer: card.answer }),
    ...(card.resolved_by === null ? {} : { resolved_by: card.resolved_by }),
    ticket_ids: tickets,
    created_at: card.created_at,
  };
}

export function listDecisions(db: Db, status?: CardRow["status"]): DecisionView[] {
  const rows = (
    status === undefined
      ? db.prepare("SELECT * FROM decisions ORDER BY created_at, id").all()
      : db.prepare("SELECT * FROM decisions WHERE status = ? ORDER BY created_at, id").all(status)
  ) as CardRow[];
  return rows.map((r) => decisionView(db, r));
}
