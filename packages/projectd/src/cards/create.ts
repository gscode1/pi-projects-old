// Card creation (02 §7.1 "Card created", D10, D65): one transaction writes the `decisions` row, links tickets
// (`tickets.decision_id`), posts the card to the operator (`messages(kind='card', decision_id)` + push) and audits it.
// Every card is projectd's and a blocking obligation of its thread (D287); the caller applies the thread transition.

import { writeAudit } from "../audit/audit.ts";
import { addHint } from "../inbox/digest.ts";
import { postOperator } from "../inbox/posts.ts";
import { sysScope } from "../ops/operations.ts";
import type { Db } from "../store/db.ts";
import { getThread } from "../thread/state.ts";
import { type CardEnv, digestLimits, firstReminderAt, inboxCtx } from "./env.ts";
import { type AskTicket, projectdCardSpec, type ProjectdCardCause } from "./options.ts";
import { PROJECTD_CARD_TOOL } from "./rows.ts";

export interface NewCard {
  opId: string;
  threadId: string | null;
  question: string;
  options: readonly string[];
  recommended: number;
  reason: string;
  /** Tickets this card answers (D65); each must belong to `threadId`. */
  ticketIds: readonly string[];
}

/**
 * The operator's view of a card: question, numbered options, the reason and how to answer. The answer hint names the
 * thread (D288: `pp decide t3 1`); a card without a thread (only from before D287) is named by its id.
 */
export function renderCard(id: string, c: Omit<NewCard, "opId" | "ticketIds">): string {
  const head = c.threadId === null ? `Decision ${id}` : `Decision ${id} (${c.threadId})`;
  const lines = c.options.map((o, i) => `  [${i}] ${o}${i === c.recommended ? "  (recommended)" : ""}`);
  const answer =
    c.threadId === null
      ? `Answer: pp decide ${id} <option>`
      : `Answer: /pp-decide ${c.threadId} <option>  (or pp decide ${c.threadId} <option>)`;
  return [`${head}: ${c.question}`, ...lines, `Why: ${c.reason}`, answer].join("\n");
}

/** Transaction body: inserts the card and its post; returns the decision id. */
export function insertCard(env: CardEnv, db: Db, c: NewCard): string {
  const id = env.ids();
  const now = env.clock.wallMs();
  db.prepare(
    `INSERT INTO decisions (id, thread_id, question, options, recommended, reason, origin, status, op_id, created_at,
                            next_reminder_at)
     VALUES (?, ?, ?, ?, ?, ?, 'projectd', 'open', ?, ?, ?)`,
  ).run(
    id,
    c.threadId,
    c.question,
    JSON.stringify(c.options),
    c.recommended,
    c.reason,
    c.opId,
    now,
    firstReminderAt(env, now),
  );
  const link = db.prepare("UPDATE tickets SET decision_id = ? WHERE id = ? AND thread_id = ?");
  for (const t of c.ticketIds) {
    if (link.run(id, t, c.threadId).changes !== 1) throw new RangeError(`ticket ${t} is not a ticket of ${c.threadId}`);
  }
  postOperator(inboxCtx(env, db), { kind: "card", text: renderCard(id, c), decisionId: id, opId: c.opId });
  writeAudit(db, env.clock, {
    actor: "projectd",
    action: "card_created",
    subject: c.threadId ?? id,
    opId: c.opId,
    detail: { decision_id: id, blocking: c.threadId !== null, tickets: c.ticketIds },
  });
  return id;
}

export interface ProjectdCardRequest {
  threadId: string;
  cause: ProjectdCardCause | string;
  /** Distinguishes one entry into the cause from the next (e.g. `threads.state_since`); part of the identity. */
  since: number;
  /** T18 `ask`: the ticket the thread asked; its options become the card's. */
  ticket?: AskTicket;
  /** Tickets the card answers (D65). */
  ticketIds?: readonly string[];
}

/**
 * Transaction body for projectd's own cards (T13 wait causes, T18, T25, deadline, thread cost): one operation per
 * thread, cause and entry (`sys:card:<tid>`), whose args record the option actions (D119). Posts the card and a
 * digest hint (flush `card_created`). The caller applies the thread transition.
 */
export function createProjectdCard(
  env: CardEnv,
  db: Db,
  r: ProjectdCardRequest,
): { decisionId: string; replayed: boolean } {
  const t = getThread(db, r.threadId);
  if (t === undefined) throw new RangeError(`no thread ${r.threadId}`);
  const spec = projectdCardSpec(r.cause, `t${t.seq}`, r.ticket);
  const ticketIds = r.ticketIds ?? [];
  const out = env.ops.runDb(
    db,
    {
      scope: sysScope("card", r.threadId),
      tool: PROJECTD_CARD_TOOL,
      actor: "projectd",
      args: {
        thread_id: r.threadId,
        cause: r.cause,
        since: r.since,
        options: spec.options.map((o) => o.label),
        actions: spec.options.map((o) => o.effect),
      },
      identity: { thread_id: r.threadId, cause: r.cause, since: r.since },
    },
    (opId) => {
      const decisionId = insertCard(env, db, {
        opId,
        threadId: r.threadId,
        question: spec.question,
        options: spec.options.map((o) => o.label),
        recommended: spec.recommended,
        reason: spec.reason,
        ticketIds,
      });
      addHint(
        inboxCtx(env, db),
        {
          origin: "projectd",
          threadId: r.threadId,
          text: `t${t.seq} needs the operator (${r.cause}): card ${decisionId} is open.`,
          flush: "card_created",
          data: { decision_id: decisionId },
        },
        digestLimits(env),
      );
      return { decision_id: decisionId };
    },
  );
  return { decisionId: out.result.decision_id, replayed: out.replayed };
}
