// The cancel option of a projectd card (01 §1.6 "cancel → T24", D66) and the card half of every T24: a cancelled
// thread cancels its open cards and obligations, so a late answer gets "thread cancelled at T" (01 §1.5).

import { PpError } from "@pp/protocol";
import { addHint } from "../inbox/digest.ts";
import type { Db } from "../store/db.ts";
import { LIVE_STATES, TERMINAL_STATES } from "../thread/machine.ts";
import { getThread, transitionThread } from "../thread/state.ts";
import { type CardEnv, digestLimits, inboxCtx } from "./env.ts";

/** Transaction body: open cards of the thread → `cancelled`; returns their ids. Part of every T24. */
export function cancelThreadCards(db: Db, now: number, threadId: string): string[] {
  const ids = (
    db.prepare("SELECT id FROM decisions WHERE thread_id = ? AND status = 'open'").all(threadId) as { id: string }[]
  ).map((r) => r.id);
  db.prepare(
    `UPDATE decisions SET status = 'cancelled', resolved_at = ?, revision = revision + 1
     WHERE thread_id = ? AND status = 'open'`,
  ).run(now, threadId);
  return ids;
}

/**
 * T24 for a thread without a process (a projectd card's thread is `waiting_operator` or `failed`): `cancelled`, its
 * cards, tickets and timers `cancelled`, the workspace's terminal step (D67), a digest hint. A live thread needs
 * `stop_run(cancel)` first, which only the thread tools can start: `E_STATE`.
 */
export function cancelThreadByCard(env: CardEnv, db: Db, threadId: string, decisionId: string): void {
  const t = getThread(db, threadId);
  if (t === undefined || TERMINAL_STATES.includes(t.state)) return;
  if (LIVE_STATES.includes(t.state)) {
    throw new PpError("E_STATE", `${threadId} is ${t.state}; cancel it with pp thread cancel`, { state: t.state });
  }
  const now = env.clock.wallMs();
  transitionThread(db, env.clock, { threadId, row: "T24", to: "cancelled", cause: "operator" });
  cancelThreadCards(db, now, threadId);
  db.prepare("UPDATE tickets SET status = 'cancelled' WHERE thread_id = ? AND status IN ('open', 'satisfied')").run(
    threadId,
  );
  db.prepare("UPDATE timers SET status = 'cancelled' WHERE owner = ? AND status IN ('open', 'satisfied')").run(
    threadId,
  );
  env.onTerminal?.(db, threadId);
  addHint(
    inboxCtx(env, db),
    {
      origin: "projectd",
      threadId,
      text: `t${t.seq} was cancelled by the operator (card ${decisionId}).`,
      data: { decision_id: decisionId },
    },
    digestLimits(env),
  );
}
