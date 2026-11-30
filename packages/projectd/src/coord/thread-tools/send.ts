// `thread_send` (01 T17, T20, T21, T21b, T28, T29, §1.5; 02 §7.1 "DB tool call + T-satisfy"): one transaction puts a
// `thread_message` event in the thread's inbox, and it answers the thread's pending question: every open ticket is
// satisfied with it (D305). A waiting thread wakes (`waiting_coordinator` T17, `waiting_timer` T21); a queued, ready,
// running or stalled thread gets it at its next dispatch (T21b); a `waiting_operator` thread holds it until the card
// is answered, except for a late answer to a question a projectd card escalated (T20), and refuses it while a
// deadline or cost card decides (T29). A terminal thread refuses it: changes after the end are a new thread (T28, D11).

import { PpError, type ToolArgs } from "@pp/protocol";
import { escalationCard, resolveByCoordinator } from "../../cards/thread-tools.ts";
import { enqueueEvent } from "../../inbox/events.ts";
import { TERMINAL_STATES, type ThreadState, type TransitionId } from "../../thread/machine.ts";
import { getThread, type ThreadRow, transitionThread } from "../../thread/state.ts";
import type { ToolRun } from "../tools.ts";
import { inboxCtx, opCall, type ThreadToolsEnv } from "./env.ts";

/** `waiting_operator` causes whose card alone resolves the wait (01 §1.6, P5). */
const LIMIT_CAUSES = ["deadline", "thread_cost"];

export function threadSendHandler(env: ThreadToolsEnv) {
  return (raw: Readonly<Record<string, unknown>>, run: ToolRun): unknown => {
    const args = raw as ToolArgs<"thread_send">;
    return env.txns.tx("tool_call", (db) => {
      const ctx = inboxCtx(env, db);
      const r = env.ops.runDb(db, opCall("thread_send", raw, run), (opId) => {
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
        const open = db
          .prepare("SELECT decision_id FROM tickets WHERE thread_id = ? AND status = 'open' ORDER BY created_at, id")
          .all(t.id) as { decision_id: string | null }[];
        const card =
          t.state !== "waiting_operator"
            ? undefined
            : open.map((k) => escalationCard(db, k.decision_id)).find((c) => c !== undefined);
        const eventId = enqueueEvent(ctx, {
          kind: "thread_message",
          target: `t${t.seq}`,
          payload: { text: args.text },
        });
        // T-satisfy (01 §1.5): the pending question and its answer commit together.
        db.prepare(
          "UPDATE tickets SET status = 'satisfied', answer_event_id = ? WHERE thread_id = ? AND status = 'open'",
        ).run(eventId, t.id);
        // T20: the card core resolves the escalation card (CAS); a card answered meanwhile holds the event (T19 won).
        const answersCard = card !== undefined && resolveByCoordinator(ctx, card, { threadId: t.id, seq: t.seq, opId });
        const next = wake(t, answersCard);
        if (next !== undefined) transitionThread(db, env.clock, { threadId: t.id, row: next.row, to: next.to });
        return { event_id: eventId, thread_state: next?.to ?? t.state };
      });
      return { ...r.result, replayed: r.replayed };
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
