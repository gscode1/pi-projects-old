// Card creation (02 §7.1 "Card created", D10, D65): one transaction writes the `decisions` row, links tickets
// (`tickets.decision_id`), posts the card to the operator (`messages(kind='card', decision_id)` + push) and audits it.
// A card with a `thread_id` is a blocking obligation of that thread: T22 moves a waiting or not yet running thread
// to `waiting_operator`; a running or stalled thread keeps its state and O3 applies the card at run end (T23).

import { writeAudit } from "../audit/audit.ts";
import { addHint } from "../inbox/digest.ts";
import { postOperator } from "../inbox/posts.ts";
import { sysScope } from "../ops/operations.ts";
import type { Db } from "../store/db.ts";
import { getThread, transitionThread } from "../thread/state.ts";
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
  origin: "coordinator" | "projectd";
  /** Tickets this card answers (D65); each must belong to `threadId`. */
  ticketIds: readonly string[];
}

/** The operator's view of a card: question, numbered options, the reason and how to answer. */
export function renderCard(id: string, c: Omit<NewCard, "opId" | "ticketIds">): string {
  const head = c.threadId === null ? `Decision ${id}` : `Decision ${id} (${c.threadId})`;
  const lines = c.options.map((o, i) => `  [${i}] ${o}${i === c.recommended ? "  (recommended)" : ""}`);
  return [`${head}: ${c.question}`, ...lines, `Why: ${c.reason}`, `Answer: pp decide ${id} <option>`].join("\n");
}

/** Transaction body: inserts the card and its post; returns the decision id. */
export function insertCard(env: CardEnv, db: Db, c: NewCard): string {
  const id = env.ids();
  const now = env.clock.wallMs();
  db.prepare(
    `INSERT INTO decisions (id, thread_id, question, options, recommended, reason, origin, status, op_id, created_at,
                            next_reminder_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)`,
  ).run(
    id,
    c.threadId,
    c.question,
    JSON.stringify(c.options),
    c.recommended,
    c.reason,
    c.origin,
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
    actor: c.origin,
    action: "card_created",
    subject: c.threadId ?? id,
    opId: c.opId,
    detail: { decision_id: id, blocking: c.threadId !== null, tickets: c.ticketIds },
  });
  return id;
}

const T22_FROM = ["queued", "ready", "waiting_timer", "waiting_coordinator"] as const;

/**
 * The blocking half of a card for its thread (D10): T22 → `waiting_operator(decision)` from a state that has no
 * process; T23 (running, stalled) and a thread already `waiting_operator` keep their state (several cards per
 * thread are allowed, 01 §1.5). Returns the row applied, or null.
 */
export function blockThread(env: CardEnv, db: Db, threadId: string): "T22" | "T23" | null {
  const t = getThread(db, threadId);
  if (t === undefined) return null;
  if ((T22_FROM as readonly string[]).includes(t.state)) {
    transitionThread(db, env.clock, { threadId, row: "T22", to: "waiting_operator", cause: "decision" });
    return "T22";
  }
  return t.state === "running" || t.state === "stalled" ? "T23" : null;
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
        origin: "projectd",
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
