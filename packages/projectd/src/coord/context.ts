// Store reads for the coordinator's prompt context: project memory for `welcome.sections` (03 §6.2) and the K1
// handoff (01 §2.1 K1, 02 §1.2: unacked ids only, as "will be delivered next"). The rendering is prompts/render.ts.

import type { Handoff, HandoffMessage } from "../prompts/render.ts";
import type { Db } from "../store/db.ts";

/** Memory rows with provenance resolved from the store (03 §6.2); memory/ owns the table. */
export { loadMemory } from "../memory/store.ts";

/** One handoff message is history, not the thing to act on: a long one is cut so 20 of them cannot fill the context. */
export const HANDOFF_MESSAGE_CHARS = 2000;

/** The K1 handoff of a rotated session: the last `messages` (oldest first), open threads and cards, unacked ids. */
export function loadHandoff(db: Db, messages: number): Handoff {
  const last = (
    db
      .prepare("SELECT author, kind, text, created_at FROM messages ORDER BY created_at DESC, id DESC LIMIT ?")
      .all(messages) as HandoffMessage[]
  )
    .reverse()
    .map((m) =>
      m.text.length <= HANDOFF_MESSAGE_CHARS
        ? m
        : { ...m, text: `${m.text.slice(0, HANDOFF_MESSAGE_CHARS)} […truncated, ${m.text.length} characters]` },
    );
  const threads = db
    .prepare(
      `SELECT id, title, type, state FROM threads WHERE state NOT IN ('done', 'failed', 'cancelled', 'closed')
       ORDER BY seq`,
    )
    .all() as Handoff["threads"][number][];
  const cards = (
    db
      .prepare("SELECT id, question, thread_id, options FROM decisions WHERE status = 'open' ORDER BY created_at, id")
      .all() as { id: string; question: string; thread_id: string | null; options: string }[]
  ).map((c) => ({ id: c.id, question: c.question, thread: c.thread_id, options: JSON.parse(c.options) as string[] }));
  const unacked = (
    db
      .prepare(
        `SELECT id FROM events WHERE target = 'coordinator' AND status IN ('queued', 'delivered') AND kind <> 'hint'
         ORDER BY priority, created_at, id`,
      )
      .all() as { id: string }[]
  ).map((r) => r.id);
  return { messages: last, threads, cards, unacked };
}
