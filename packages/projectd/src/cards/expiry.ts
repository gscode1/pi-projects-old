// T18 (01 §1.3, D65, D76): `tm.wait_expiry`. A `waiting_coordinator` thread whose `wait_expires_at` passed gets a
// projectd card and goes to `waiting_operator`, unless an open card is linked to one of its open tickets: then the
// operator already has the question and the expiry holds (D65). Runs on the tick; each thread is one transaction.

import type { Db } from "../store/db.ts";
import { getThread, transitionThread } from "../thread/state.ts";
import { createProjectdCard } from "./create.ts";
import type { CardEnv } from "./env.ts";
import type { AskTicket } from "./options.ts";
import { hasLinkedOpenCard } from "./rows.ts";

interface Due {
  id: string;
}

/** Threads whose wait expired by `now`. */
function dueThreads(db: Db, now: number): string[] {
  return (
    db
      .prepare(
        `SELECT id FROM threads WHERE state = 'waiting_coordinator' AND wait_expires_at IS NOT NULL
           AND wait_expires_at <= ? ORDER BY wait_expires_at, seq`,
      )
      .all(now) as Due[]
  ).map((r) => r.id);
}

export type ExpiryOutcome = "card" | "held_by_card" | "not_due";

/** Transaction body of T18 for one thread. */
export function fireWaitExpiry(env: CardEnv, db: Db, threadId: string): ExpiryOutcome {
  const now = env.clock.wallMs();
  const row = db
    .prepare("SELECT state, state_cause, state_since, wait_expires_at FROM threads WHERE id = ?")
    .get(threadId) as
    { state: string; state_cause: string | null; state_since: number; wait_expires_at: number | null } | undefined;
  if (row?.state !== "waiting_coordinator" || row.wait_expires_at === null || row.wait_expires_at > now) {
    return "not_due";
  }
  if (hasLinkedOpenCard(db, threadId)) return "held_by_card";
  const cause = row.state_cause ?? "no_report";
  const tickets = db
    .prepare(
      "SELECT id, question, options FROM tickets WHERE thread_id = ? AND status = 'open' ORDER BY created_at, id",
    )
    .all(threadId) as { id: string; question: string; options: string | null }[];
  const first = tickets[0];
  const ticket: AskTicket | undefined =
    cause === "ask" && first !== undefined
      ? { question: first.question, options: first.options === null ? null : (JSON.parse(first.options) as string[]) }
      : undefined;
  createProjectdCard(env, db, {
    threadId,
    cause,
    since: row.state_since,
    ...(ticket === undefined ? {} : { ticket }),
    ticketIds: tickets.map((t) => t.id),
  });
  transitionThread(db, env.clock, { threadId, row: "T18", to: "waiting_operator", cause });
  return "card";
}

/** The tick's T18 pass. */
export function expireWaits(env: CardEnv): void {
  for (const threadId of dueThreads(env.db, env.clock.wallMs())) {
    if (getThread(env.db, threadId) === undefined) continue;
    env.txns.tx("decision", (db) => fireWaitExpiry(env, db, threadId));
  }
}
