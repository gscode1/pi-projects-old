// Rendering of store rows into prompt text: project memory (03 §6.2, PRD §3.4) and the coordinator's K1 handoff
// (01 §2.1 K1, 02 §1.2). Pure functions over plain rows, so the caller (M3-7's K1 spawn) owns the queries and the
// limits (`coordinator.handoff_messages`). Instructions and memory reach the child as `welcome.sections`; the
// handoff is the rest of K1 (last messages, open threads and cards, unacked ids).

import { fence } from "@pp/protocol";

/** Where a memory row came from; projectd resolves it from `source_kind`/`source_id`, never from model text. */
export type MemorySource =
  | { kind: "operator_message"; at: number }
  | { kind: "decision"; id: string }
  | { kind: "proposal"; thread: string }
  | { kind: "operator_cli" };

export interface MemoryLine {
  key: string;
  value: string;
  expires_at: number | null;
  source: MemorySource;
}

/** `2026-11-29 14:03Z`: minute precision is enough for provenance and keeps the prompt stable within a minute. */
export function promptTime(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")}Z`;
}

/** One line per value: a newline in a value could otherwise forge a provenance tag on a line of its own. */
const oneLine = (s: string): string => s.replace(/\s*[\r\n]+\s*/g, " ").trim();

export function provenanceTag(s: MemorySource): string {
  switch (s.kind) {
    case "operator_message":
      return `[operator ${promptTime(s.at)}]`;
    case "decision":
      return `[decision ${s.id}]`;
    case "proposal":
      return `[thread-proposed ${s.thread}]`;
    case "operator_cli":
      return "[operator cli]";
  }
}

/**
 * The body of `<project-memory>`: `<tag> <key>: <value>` per row, sorted by key, expired rows left out (expiry is
 * honoured at render, 03 §6.3). The package adds the label and the fence.
 */
export function renderMemory(rows: readonly MemoryLine[], nowMs: number): string {
  return rows
    .filter((r) => r.expires_at === null || r.expires_at > nowMs)
    .toSorted((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .map((r) => `${provenanceTag(r.source)} ${r.key}: ${oneLine(r.value)}`)
    .join("\n");
}

export interface HandoffMessage {
  author: "operator" | "coordinator" | "projectd";
  kind: string;
  text: string;
  created_at: number;
}

export interface HandoffThread {
  /** `t<seq>`, as the tools name threads. */
  id: string;
  title: string;
  type: "readonly" | "code";
  state: string;
}

export interface HandoffCard {
  id: string;
  question: string;
  /** The thread that waits for the answer, if any. */
  thread: string | null;
  options: readonly string[];
}

export interface Handoff {
  /** The last `coordinator.handoff_messages` (20) messages, oldest first. */
  messages: readonly HandoffMessage[];
  threads: readonly HandoffThread[];
  cards: readonly HandoffCard[];
  /** Ids still unacked; they are delivered in the next run, not here (02 §1.2: ids only). */
  unacked: readonly string[];
}

const indent = (s: string): string => s.replace(/\r?\n/g, "\n  ");

/**
 * The K1 handoff as one fenced `<handoff>` block for the first prompt of a rotated session. Message texts are history
 * (an old operator message is not a new request), so the whole block is fenced and its closing tag escaped.
 */
export function renderHandoff(h: Handoff): string {
  const out: string[] = ["## Last messages (oldest first)"];
  if (h.messages.length === 0) out.push("(none)");
  for (const m of h.messages) {
    out.push(`- [${promptTime(m.created_at)}] ${m.author} (${m.kind}): ${indent(m.text)}`);
  }
  out.push("", "## Open threads");
  if (h.threads.length === 0) out.push("(none)");
  for (const t of h.threads) out.push(`- ${t.id} ${JSON.stringify(t.title)} (${t.type}, ${t.state})`);
  out.push("", "## Open decision cards");
  if (h.cards.length === 0) out.push("(none)");
  for (const c of h.cards) {
    const who = c.thread === null ? "blocks nothing" : `thread ${c.thread} waits`;
    out.push(`- ${c.id} (${who}): ${indent(c.question)}`);
    c.options.forEach((o, i) => out.push(`  ${i}. ${oneLine(o)}`));
  }
  out.push("", "## Unacked events");
  out.push(h.unacked.length === 0 ? "(none)" : `These will be delivered next: ${h.unacked.join(", ")}.`);
  return fence("handoff", out.join("\n"));
}
