// `thread_send` (01 T17, T20, T21, T21b, T28, T29, §1.5; 02 §7.1 "DB tool call + T-satisfy"): one transaction puts a
// `thread_message` event in the thread's inbox and, with `ticket_id`, satisfies that open ticket with it. A waiting
// thread wakes (`waiting_coordinator` T17, `waiting_timer` T21); a queued, ready, running or stalled thread gets it at
// its next dispatch (T21b); a `waiting_operator` thread holds it until the card is answered, except for a late answer
// to a ticket a projectd card escalated (T20), and refuses it while a deadline or cost card decides (T29). A terminal
// thread refuses it: changes after the end are a new thread (T28, D11).

import { PpError, type ToolArgs } from "@pp/protocol";
import { enqueueEvent } from "../../inbox/events.ts";
import { postOperator } from "../../inbox/posts.ts";
import type { Db } from "../../store/db.ts";
import { TERMINAL_STATES, type ThreadState, type TransitionId } from "../../thread/machine.ts";
import { getThread, type ThreadRow, transitionThread } from "../../thread/state.ts";
import type { ToolRun } from "../tools.ts";
import { ack, ackAgain, checkAcks, inboxCtx, opCall, type ThreadToolsEnv } from "./env.ts";

/** `waiting_operator` causes whose card alone resolves the wait (01 §1.6, P5). */
const LIMIT_CAUSES = ["deadline", "thread_cost"];

interface Ticket {
  id: string;
  status: string;
  decision_id: string | null;
}

interface Card {
  id: string;
  origin: string;
  status: string;
  question: string;
}

function ticketOf(db: Db, t: ThreadRow, ticketId: string): Ticket {
  const ticket = db
    .prepare("SELECT id, status, decision_id FROM tickets WHERE id = ? AND thread_id = ?")
    .get(ticketId, t.id) as Ticket | undefined;
  if (ticket?.status !== "open") {
    throw new PpError("E_NO_TICKET", `${ticketId} is not an open ticket of t${t.seq}`, { ticket_id: ticketId });
  }
  return ticket;
}

/** T20: the ticket's escalation card, while it is an open projectd card (01 §1.5). */
function escalationCard(db: Db, ticket: Ticket): Card | undefined {
  if (ticket.decision_id === null) return undefined;
  const card = db.prepare("SELECT id, origin, status, question FROM decisions WHERE id = ?").get(ticket.decision_id) as
    Card | undefined;
  return card?.origin === "projectd" && card.status === "open" ? card : undefined;
}

export function threadSendHandler(env: ThreadToolsEnv) {
  return (raw: Readonly<Record<string, unknown>>, run: ToolRun): unknown => {
    const args = raw as ToolArgs<"thread_send">;
    return env.txns.tx("tool_call", (db) => {
      const ctx = inboxCtx(env, db);
      const r = env.ops.runDb(db, opCall("thread_send", raw, run), (opId) => {
        checkAcks(db, run, "thread_send", args.event_ids);
        const t = getThread(db, args.thread_id);
        if (t === undefined) throw new PpError("E_NOT_FOUND", `no thread ${args.thread_id}`);
        if (TERMINAL_STATES.includes(t.state)) {
          // T28 (D11): a finished thread stays finished.
          throw new PpError(
            "E_STATE",
            `t${t.seq} is ${t.state}; use thread_start(follows="${t.id}") for further changes`,
            { state: t.state },
          );
        }
        if (t.state === "waiting_operator" && t.state_cause !== null && LIMIT_CAUSES.includes(t.state_cause)) {
          // T29 (P5): only the operator's card answer resolves a deadline or cost wait.
          throw new PpError(
            "E_OVER_LIMIT",
            `t${t.seq} waits for the operator (${t.state_cause}); only the card resolves it`,
            {
              cause: t.state_cause,
            },
          );
        }
        const ticket = args.ticket_id === undefined ? undefined : ticketOf(db, t, args.ticket_id);
        const card = ticket === undefined || t.state !== "waiting_operator" ? undefined : escalationCard(db, ticket);
        const eventId = enqueueEvent(ctx, {
          kind: "thread_message",
          target: `t${t.seq}`,
          payload: { text: args.text, ...(ticket === undefined ? {} : { ticket_id: ticket.id }) },
        });
        if (ticket !== undefined) {
          // T-satisfy (01 §1.5): the obligation and its answer commit together.
          db.prepare("UPDATE tickets SET status = 'satisfied', answer_event_id = ? WHERE id = ?").run(
            eventId,
            ticket.id,
          );
        }
        if (card !== undefined) {
          db.prepare(
            `UPDATE decisions SET status = 'resolved', resolved_by = 'coordinator', resolved_at = ?,
               revision = revision + 1 WHERE id = ? AND status = 'open'`,
          ).run(env.clock.wallMs(), card.id);
          postOperator(ctx, {
            kind: "notice",
            text: `No longer needed: the coordinator answered t${t.seq}'s question "${card.question.slice(0, 200)}".`,
            opId,
          });
        }
        const next = wake(t, card !== undefined);
        if (next !== undefined) transitionThread(db, env.clock, { threadId: t.id, row: next.row, to: next.to });
        const unacked = ack(ctx, run, "thread_send", args.event_ids, opId);
        return { event_id: eventId, thread_state: next?.to ?? t.state, unacked };
      });
      if (!r.replayed) return { ...r.result, replayed: false };
      return { ...r.result, unacked: ackAgain(ctx, run, "thread_send", args.event_ids, r.opId), replayed: true };
    });
  };
}

/** The transition a delivered message causes; undefined: the state stays (T21b, or held while `waiting_operator`). */
function wake(t: ThreadRow, answersCard: boolean): { row: TransitionId; to: ThreadState } | undefined {
  switch (t.state) {
    case "waiting_coordinator":
      return { row: "T17", to: "ready" };
    case "waiting_timer":
      return { row: "T21", to: "ready" };
    case "waiting_operator":
      return answersCard ? { row: "T20", to: "ready" } : undefined;
    default:
      return undefined;
  }
}
