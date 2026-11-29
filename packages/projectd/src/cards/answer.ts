// T-decision (01 T19, §1.5, §1.6; 02 §7.1): `op.decision_answer`, from `decision.answer` (`pp decide`) or a
// validated `decision_close`. One CAS on the card decides the winner; the loser changes nothing and is told when the
// card was answered or cancelled (P4). The winner, in the same transaction: a blocking card's linked tickets
// `satisfied` with the answer as one inbox event and a digest hint (D65), or a non-blocking card's `card_event` to
// the coordinator (D10); a projectd card's option action (D66); the thread's T19; the operator ack post.

import type { DecisionAnswerResult } from "@pp/protocol";
import { PpError } from "@pp/protocol";
import { writeAudit } from "../audit/audit.ts";
import { addHint } from "../inbox/digest.ts";
import { enqueueEvent } from "../inbox/events.ts";
import type { EventTarget } from "../inbox/kinds.ts";
import { postOperator } from "../inbox/posts.ts";
import type { Db } from "../store/db.ts";
import { getThread, transitionThread } from "../thread/state.ts";
import { cancelThreadByCard } from "./cancel.ts";
import { type CardEnv, digestLimits, extensionMs, inboxCtx } from "./env.ts";
import { type OptionAction, TEXT_ACTIONS } from "./options.ts";
import { cardActions, cardCause, cardOptions, type CardRow, getCard, hasOpenBlockingCard } from "./rows.ts";

export interface CardAnswer {
  decisionId: string;
  option: number;
  text?: string | undefined;
  /** `operator` for `pp decide` and `decision_close` (02 `decisions.resolved_by`). */
  resolvedBy: "operator";
  /** `decision_close`'s operator message: `decisions.answered_by_message_id`. */
  messageId?: string | undefined;
}

const iso = (ms: number | null): string => (ms === null ? "an unknown time" : new Date(ms).toISOString());

/** The loser's note (01 §1.5: "answered at T", "thread cancelled at T"). */
function closedNote(db: Db, card: CardRow): DecisionAnswerResult {
  if (card.status === "cancelled") {
    const t = card.thread_id === null ? undefined : getThread(db, card.thread_id);
    const what = t?.state === "cancelled" || t?.state === "closed" ? "thread cancelled" : "card cancelled";
    return { status: "cancelled", note: `${what} at ${iso(card.resolved_at)}` };
  }
  const label = card.answer === null ? "" : `: ${cardOptions(card)[card.answer] ?? card.answer}`;
  return { status: "already_resolved", note: `already answered at ${iso(card.resolved_at)}${label}` };
}

/** Validates the option against the card; `E_NOT_FOUND`, `E_SCHEMA` (bounds, missing text). */
function checkOption(db: Db, a: CardAnswer): CardRow {
  const card = getCard(db, a.decisionId);
  if (card === undefined) throw new PpError("E_NOT_FOUND", `no card ${a.decisionId}`);
  const options = cardOptions(card);
  if (a.option >= options.length) {
    throw new PpError("E_SCHEMA", `card ${card.id} has options 0..${options.length - 1}`, { options });
  }
  const action = cardActions(db, card)[a.option];
  if (action !== undefined && TEXT_ACTIONS.includes(action) && (a.text === undefined || a.text.trim() === "")) {
    throw new PpError("E_SCHEMA", `option ${a.option} (${options[a.option]}) needs the answer text (--text)`);
  }
  return card;
}

/** Transaction body of T-decision. */
export function answerCard(env: CardEnv, db: Db, a: CardAnswer): DecisionAnswerResult {
  const card = checkOption(db, a);
  if (card.status !== "open") return closedNote(db, card);
  const now = env.clock.wallMs();
  const won = db
    .prepare(
      `UPDATE decisions SET status = 'resolved', resolved_by = ?, answer = ?, answered_by_message_id = ?,
         resolved_at = ?, revision = revision + 1
       WHERE id = ? AND status = 'open'`,
    )
    .run(a.resolvedBy, a.option, a.messageId ?? null, now, card.id).changes;
  if (won !== 1) return closedNote(db, getCard(db, card.id) ?? card);

  const label = cardOptions(card)[a.option] ?? String(a.option);
  const action = cardActions(db, card)[a.option] ?? "answer";
  const ctx = inboxCtx(env, db);
  const answer = {
    decision_id: card.id,
    question: card.question,
    option: a.option,
    label,
    ...(a.text === undefined ? {} : { text: a.text }),
  };
  writeAudit(db, env.clock, {
    actor: a.resolvedBy,
    origin: "operator",
    action: "card_answered",
    subject: card.thread_id ?? card.id,
    detail: { decision_id: card.id, option: a.option, action, message_id: a.messageId ?? null },
  });

  if (card.thread_id === null) {
    // D10: a non-blocking card blocks nothing; its answer is a card event the coordinator relays with thread_send.
    enqueueEvent(ctx, { kind: "card_event", target: "coordinator", payload: answer });
  } else {
    applyBlocking(env, db, card, card.thread_id, action, answer);
  }
  postOperator(ctx, { kind: "ack", text: `Decision ${card.id}: answered "${label}".`, decisionId: card.id });
  return { status: "resolved", note: `answered: ${label}` };
}

type Answer = Readonly<Record<string, unknown>>;

function applyBlocking(
  env: CardEnv,
  db: Db,
  card: CardRow,
  threadId: string,
  action: OptionAction,
  answer: Answer,
): void {
  const t = getThread(db, threadId);
  if (t === undefined) throw new PpError("E_NOT_FOUND", `no thread ${threadId}`);
  const ctx = inboxCtx(env, db);
  const target = threadId as EventTarget;
  const notice = (msg: string) => enqueueEvent(ctx, { kind: "notice", target, payload: { text: msg } });
  const hint = (msg: string) =>
    addHint(
      ctx,
      { origin: "projectd", threadId, text: msg, flush: "card_answered", data: { decision_id: card.id } },
      digestLimits(env),
    );
  hint(`card ${card.id} for t${t.seq} answered: option ${String(answer["option"])} "${String(answer["label"])}".`);

  switch (action) {
    case "answer":
    case "answer_text":
    case "rebrief": {
      // One inbox event carries the answer; the linked tickets are satisfied by it (D65).
      const eventId = enqueueEvent(ctx, { kind: "decision_answer", target, payload: answer });
      db.prepare(
        `UPDATE tickets SET status = 'satisfied', answer_event_id = ?
         WHERE decision_id = ? AND status = 'open'`,
      ).run(eventId, card.id);
      wake(env, db, threadId);
      return;
    }
    case "resume":
      if (cardCause(db, card) === "provider_error") {
        db.prepare("UPDATE threads SET provider_error_streak = 0 WHERE id = ?").run(threadId);
      }
      notice("operator: resume");
      wake(env, db, threadId);
      return;
    case "extend": {
      const ms = extensionMs(env, t.type);
      db.prepare("UPDATE threads SET deadline_ms = deadline_ms + ?, extensions = extensions + 1 WHERE id = ?").run(
        ms,
        threadId,
      );
      notice(`operator: deadline extended by ${Math.round(ms / 60_000)} min`);
      wake(env, db, threadId);
      return;
    }
    case "raise":
      db.prepare("UPDATE threads SET cap_raises = cap_raises + 1 WHERE id = ?").run(threadId);
      notice(`operator: thread cap raised (×${t.cap_raises + 2})`);
      wake(env, db, threadId);
      return;
    case "restart":
      db.prepare("UPDATE threads SET restarts_used = 0, free_resumes = 0, provider_error_streak = 0 WHERE id = ?").run(
        threadId,
      );
      notice("operator: restart");
      wake(env, db, threadId);
      return;
    case "restart_yes":
      if (t.state === "failed") {
        db.prepare("UPDATE threads SET restarts_used = 0, free_resumes = 0 WHERE id = ?").run(threadId);
        transitionThread(db, env.clock, { threadId, row: "T26", to: "ready", cause: null });
        notice("operator: restart");
        env.onReady?.();
      }
      return;
    case "restart_no":
      return;
    case "cancel":
      cancelThreadByCard(env, db, threadId, card.id);
      return;
  }
}

/**
 * T19: a `waiting_operator` thread with no other open blocking card → `ready`. While another card is open the thread
 * keeps waiting and the answer is held with its other events. A thread in any other state keeps it: the answer is
 * delivered with its next dispatch (01 §1.5; D120).
 */
function wake(env: CardEnv, db: Db, threadId: string): void {
  const t = getThread(db, threadId);
  if (t?.state !== "waiting_operator" || hasOpenBlockingCard(db, threadId)) return;
  transitionThread(db, env.clock, { threadId, row: "T19", to: "ready", cause: null });
  env.onReady?.();
}
