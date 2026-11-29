// Store reads for the coordinator's prompt context: project memory for `welcome.sections` (03 §6.2) and the K1
// handoff (01 §2.1 K1, 02 §1.2: unacked ids only, as "will be delivered next"). The rendering is prompts/render.ts.

import type { Handoff, HandoffMessage, MemoryLine, MemorySource } from "../prompts/render.ts";
import type { Db } from "../store/db.ts";

interface MemoryRow {
  key: string;
  value: string;
  expires_at: number | null;
  source_kind: "operator_message" | "decision" | "proposal" | "operator_cli";
  source_id: string;
}

/** Provenance is resolved from `source_kind`/`source_id`, never from model text (03 §6.2). */
export function loadMemory(db: Db): MemoryLine[] {
  const rows = db.prepare("SELECT key, value, expires_at, source_kind, source_id FROM memory").all() as MemoryRow[];
  const msgAt = db.prepare("SELECT created_at FROM messages WHERE id = ?");
  const proposalThread = db.prepare("SELECT thread_id FROM proposals WHERE id = ?");
  return rows.map((r) => {
    let source: MemorySource;
    switch (r.source_kind) {
      case "operator_message":
        source = {
          kind: "operator_message",
          at: (msgAt.get(r.source_id) as { created_at: number } | undefined)?.created_at ?? 0,
        };
        break;
      case "decision":
        source = { kind: "decision", id: r.source_id };
        break;
      case "proposal":
        source = {
          kind: "proposal",
          thread: (proposalThread.get(r.source_id) as { thread_id: string } | undefined)?.thread_id ?? "?",
        };
        break;
      case "operator_cli":
        source = { kind: "operator_cli" };
        break;
    }
    return { key: r.key, value: r.value, expires_at: r.expires_at, source };
  });
}

/** The K1 handoff of a rotated session: the last `messages` (oldest first), open threads and cards, unacked ids. */
export function loadHandoff(db: Db, messages: number): Handoff {
  const last = (
    db
      .prepare("SELECT author, kind, text, created_at FROM messages ORDER BY created_at DESC, id DESC LIMIT ?")
      .all(messages) as HandoffMessage[]
  ).reverse();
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
