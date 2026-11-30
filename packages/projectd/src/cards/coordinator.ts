// The coordinator's card tools (04 §1.2-§1.3) for `CoordinatorTools`' `handlers` map (D105). Authorization, the
// strict schema (terminal tools also on the raw args) and run fencing are the dispatcher's.
// - `decision_request` (terminal, acks, an operator event included: D17): card + ticket links + T22/T23, one
//   transaction with its operation row and the acks.
// - `decision_close` (non-terminal, no acks): checks the card and the operator message (01 §1.5, 03 §6.1), then the
//   same T-decision as `pp decide`, with `answered_by_message_id` set.

import { PpError, type ToolArgs, type ToolName } from "@pp/protocol";
import type { CoordinatorToolHandler, ToolRun } from "../coord/tools.ts";
import { attachCard } from "../requests/store.ts";
import { ackEvents, unackedIds, validateAcks } from "../inbox/acks.ts";
import type { Db } from "../store/db.ts";
import { TERMINAL_STATES } from "../thread/machine.ts";
import { getThread } from "../thread/state.ts";
import { answerCard } from "./answer.ts";
import { blockThread, insertCard } from "./create.ts";
import { type CardEnv, inboxCtx } from "./env.ts";
import { getCard } from "./rows.ts";

const opCall = (tool: ToolName, args: Readonly<Record<string, unknown>>, run: ToolRun) => ({
  scope: run.scope,
  tool,
  args,
  actor: "coordinator",
  dispatchId: run.dispatchId,
  runGen: run.runGen,
});

/** The thread and tickets a card names (D65); `E_NOT_FOUND`, `E_STATE`, `E_NO_TICKET`. */
function cardTarget(db: Db, args: ToolArgs<"decision_request">): { threadId: string | null; ticketIds: string[] } {
  let threadId = args.thread_id ?? null;
  let ticketIds: string[] = [];
  if (args.ticket_id !== undefined) {
    const t = db.prepare("SELECT thread_id, status FROM tickets WHERE id = ?").get(args.ticket_id) as
      { thread_id: string; status: string } | undefined;
    if (t === undefined || t.status !== "open" || (threadId !== null && t.thread_id !== threadId)) {
      throw new PpError(
        "E_NO_TICKET",
        `${args.ticket_id} is not an open ticket${threadId === null ? "" : ` of ${threadId}`}`,
      );
    }
    // A ticket belongs to one thread: naming it names the thread (D120).
    threadId = t.thread_id;
    ticketIds = [args.ticket_id];
  }
  if (threadId === null) return { threadId, ticketIds };
  const thread = getThread(db, threadId);
  if (thread === undefined) throw new PpError("E_NOT_FOUND", `no thread ${threadId}`);
  if (TERMINAL_STATES.includes(thread.state)) {
    throw new PpError("E_STATE", `${threadId} is ${thread.state}; a card cannot block it`, { state: thread.state });
  }
  if (args.ticket_id === undefined) {
    ticketIds = (
      db
        .prepare("SELECT id FROM tickets WHERE thread_id = ? AND status = 'open' ORDER BY created_at, id")
        .all(threadId) as { id: string }[]
    ).map((r) => r.id);
  }
  return { threadId, ticketIds };
}

export function decisionRequest(env: CardEnv, args: ToolArgs<"decision_request">, run: ToolRun): unknown {
  return env.txns.tx("decision", (db) => {
    const ctx = inboxCtx(env, db);
    const out = env.ops.runDb(db, opCall("decision_request", args, run), (opId) => {
      validateAcks(db, { dispatchId: run.dispatchId, tool: "decision_request", eventIds: args.event_ids });
      if (args.recommended >= args.options.length) {
        throw new PpError("E_SCHEMA", `recommended must index options (0..${args.options.length - 1})`);
      }
      const { threadId, ticketIds } = cardTarget(db, args);
      const decisionId = insertCard(env, db, {
        opId,
        threadId,
        question: args.question,
        options: args.options,
        recommended: args.recommended,
        reason: args.reason,
        origin: "coordinator",
        ticketIds,
      });
      if (threadId !== null) blockThread(env, db, threadId);
      // D273: the card stands for every open request nothing else covers; its question names what the operator does.
      attachCard(db, decisionId);
      const acks = ackEvents(ctx, {
        dispatchId: run.dispatchId,
        tool: "decision_request",
        eventIds: args.event_ids,
        opId,
      });
      return { decision_id: decisionId, unacked: acks.unacked };
    });
    if (!out.replayed) return { ...out.result, replayed: false };
    // An identical repeat (02 §2): one card; ids delivered again in this run are acked by the stored operation.
    const open = new Set(unackedIds(db, run.dispatchId));
    const again = args.event_ids.filter((id) => open.has(id));
    const unacked =
      again.length === 0
        ? [...open]
        : ackEvents(ctx, { dispatchId: run.dispatchId, tool: "decision_request", eventIds: again, opId: out.opId })
            .unacked;
    return { ...out.result, unacked, replayed: true };
  });
}

/** 01 §1.5: the message exists, is the operator's, arrived after the card and closed no other card. */
function checkClose(db: Db, args: ToolArgs<"decision_close">): void {
  const card = getCard(db, args.decision_id);
  if (card === undefined) throw new PpError("E_NOT_FOUND", `no card ${args.decision_id}`);
  if (card.origin !== "coordinator") {
    throw new PpError("E_NOT_ALLOWED", `card ${card.id} is projectd's; only the operator answers it (pp decide)`);
  }
  if (card.status !== "open")
    throw new PpError("E_STATE", `card ${card.id} is ${card.status}`, { status: card.status });
  const m = db
    .prepare("SELECT id, dir, author, created_at FROM messages WHERE id = ?")
    .get(args.operator_message_id) as { id: string; dir: string; author: string; created_at: number } | undefined;
  if (m === undefined || m.dir !== "in" || m.author !== "operator") {
    throw new PpError("E_INVALID_SOURCE", `${args.operator_message_id} is not an operator message`);
  }
  // Ids are monotonic in commit order (D90), so a later id is a later message even within one millisecond.
  if (m.id < card.id) {
    throw new PpError("E_INVALID_SOURCE", `message ${m.id} arrived before card ${card.id}`);
  }
  const used = db.prepare("SELECT id FROM decisions WHERE answered_by_message_id = ?").get(m.id) as
    { id: string } | undefined;
  if (used !== undefined) throw new PpError("E_INVALID_SOURCE", `message ${m.id} already closed card ${used.id}`);
}

export function decisionClose(env: CardEnv, args: ToolArgs<"decision_close">, run: ToolRun): unknown {
  return env.txns.tx("decision", (db) => {
    const out = env.ops.runDb(db, opCall("decision_close", args, run), () => {
      checkClose(db, args);
      const r = answerCard(env, db, {
        decisionId: args.decision_id,
        option: args.option,
        resolvedBy: "operator",
        messageId: args.operator_message_id,
      });
      if (r.status !== "resolved") throw new PpError("E_STATE", `card ${args.decision_id}: ${r.note}`);
      return { decision_id: args.decision_id, status: "resolved" as const };
    });
    return { ...out.result, replayed: out.replayed };
  });
}

export function cardCoordinatorHandlers(env: CardEnv): [ToolName, CoordinatorToolHandler][] {
  return [
    ["decision_request", (args, run) => decisionRequest(env, args as ToolArgs<"decision_request">, run)],
    ["decision_close", (args, run) => decisionClose(env, args as ToolArgs<"decision_close">, run)],
  ];
}
