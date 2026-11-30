// A coordinator card as a store from before D287 holds it: `decision_request` is gone, but its open rows stay and the
// operator still answers them with `pp decide`. Written through the production insert, then marked as the
// coordinator's, with the creating operation a `decision_request` (plain answers, no option actions).

import { insertCard } from "../src/cards/create.ts";
import type { CardEnv } from "../src/cards/env.ts";
import type { InboxStore } from "./inbox-fixture.ts";

export interface LegacyCard {
  threadId?: string | null;
  question?: string;
  options?: string[];
  ticketIds?: string[];
}

export function legacyCoordinatorCard(s: InboxStore, env: CardEnv, c: LegacyCard = {}): string {
  const opId = s.ids();
  s.db
    .prepare(
      `INSERT INTO operations (id, scope, actor, tool, class, identity_digest, args_digest, args, status, created_at)
       VALUES (?, ?, 'coordinator', 'decision_request', 'db', ?, 'x', '{}', 'done', 0)`,
    )
    .run(opId, `sys:test:${opId}`, opId);
  return s.txns.tx("decision", (db) => {
    const id = insertCard(env, db, {
      opId,
      threadId: c.threadId ?? null,
      question: c.question ?? "ship it?",
      options: c.options ?? ["sqlite", "postgres"],
      recommended: 0,
      reason: "r",
      ticketIds: c.ticketIds ?? [],
    });
    db.prepare("UPDATE decisions SET origin = 'coordinator' WHERE id = ?").run(id);
    return id;
  });
}
