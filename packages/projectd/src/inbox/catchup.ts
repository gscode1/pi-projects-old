// The catch-up summary (01 §5.1, PRD §3.6, D214): the operator-facing batch of what waits on the operator. It is a
// `messages(dir='out', kind='catch_up')` post, never an event: the coordinator does not see it and it needs no ack.
// This module builds the text from the store and posts it on the first operator message after `catch_up.silence`
// of silence. M8's daily summary reuses `catchUpSummary` and `lastCatchUpAt`, so the two share one definition of
// "what is new since the last summary" (D215).

import { unconfirmedInstructions } from "../instructions/pin.ts";
import type { Db } from "../store/db.ts";
import { openRequests, requestLines } from "../requests/store.ts";
import { RUNG_PREFIX } from "../trace/schema.ts";
import { promptTime } from "../prompts/render.ts";
import { type PostContext, postOperator } from "./posts.ts";

/** `queued`/`ready` longer than this for a slot is listed (01 §1.1, PRD §3.6). */
export const SLOT_WAIT_MS = 3_600_000;
const TITLE_MAX = 80;

const oneLine = (s: string, max = TITLE_MAX): string => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

const ago = (ms: number): string => {
  const h = Math.floor(ms / 3_600_000);
  return h >= 1 ? `${h} h` : `${Math.max(1, Math.round(ms / 60_000))} min`;
};

/** When the last catch-up summary was posted; 0 before the first. */
export function lastCatchUpAt(db: Db): number {
  const r = db.prepare("SELECT max(created_at) AS t FROM messages WHERE dir = 'out' AND kind = 'catch_up'").get() as {
    t: number | null;
  };
  return r.t ?? 0;
}

/**
 * The summary text, or null when nothing needs the operator (an empty summary is noise). Sections: open cards, threads
 * waiting for the operator, threads waiting over an hour for a slot, deadline extensions granted since the last
 * summary, and an unconfirmed `instructions.md` change.
 */
export function catchUpSummary(db: Db, nowMs: number): string | null {
  const since = lastCatchUpAt(db);
  const out: string[] = [];

  const cards = db
    .prepare(
      `SELECT d.id, d.question, d.created_at, t.seq FROM decisions d LEFT JOIN threads t ON t.id = d.thread_id
       WHERE d.status = 'open' ORDER BY d.created_at, d.id`,
    )
    .all() as { id: string; question: string; created_at: number; seq: number | null }[];
  if (cards.length > 0) {
    out.push("Open decisions:");
    const perThread = new Map<number, number>();
    for (const c of cards) if (c.seq !== null) perThread.set(c.seq, (perThread.get(c.seq) ?? 0) + 1);
    for (const c of cards) {
      const who = c.seq === null ? "blocks nothing" : `t${c.seq} waits`;
      // D288: the thread names its card unless it has several open; then the id does.
      const ref = c.seq !== null && perThread.get(c.seq) === 1 ? `t${c.seq}` : c.id;
      out.push(`- ${c.id} (${who}, ${ago(nowMs - c.created_at)}): ${oneLine(c.question)}  [pp decide ${ref} <option>]`);
    }
  }

  const requests = openRequests(db);
  if (requests.length > 0) {
    out.push("Open requests:");
    for (const r of requests) out.push(requestLines(db, r, nowMs));
  }

  const waiting = db
    .prepare("SELECT seq, title, state_since FROM threads WHERE state = 'waiting_operator' ORDER BY seq")
    .all() as { seq: number; title: string; state_since: number }[];
  if (waiting.length > 0) {
    out.push("Waiting for you:");
    for (const t of waiting)
      out.push(`- t${t.seq} ${JSON.stringify(oneLine(t.title))} (${ago(nowMs - t.state_since)})`);
  }

  const slow = db
    .prepare(
      `SELECT seq, title, state, state_since FROM threads WHERE state IN ('queued', 'ready') AND state_since <= ?
       ORDER BY seq`,
    )
    .all(nowMs - SLOT_WAIT_MS) as { seq: number; title: string; state: string; state_since: number }[];
  if (slow.length > 0) {
    out.push("Waiting for a slot:");
    for (const t of slow) {
      out.push(`- t${t.seq} ${JSON.stringify(oneLine(t.title))} (${t.state} for ${ago(nowMs - t.state_since)})`);
    }
  }

  const extended = db
    .prepare(
      `SELECT DISTINCT t.seq FROM audit a JOIN threads t ON t.id = a.subject
       WHERE a.action = ? AND a.at > ? AND json_extract(a.detail, '$.successor') = 'extend' ORDER BY t.seq`,
    )
    .all(`${RUNG_PREFIX}R8`, since) as { seq: number }[];
  if (extended.length > 0) {
    out.push(`Deadline extended automatically since the last summary: ${extended.map((e) => `t${e.seq}`).join(", ")}.`);
  }

  const pending = unconfirmedInstructions(db);
  if (pending !== null) {
    out.push(
      `instructions.md changed on disk (${pending.slice(0, 12)}) and is unused until \`pp instructions confirm\`.`,
    );
  }

  return out.length === 0 ? null : [`Catch-up (${promptTime(nowMs)}):`, ...out].join("\n");
}

/**
 * Transaction body, called before the operator message is stored: if the last inbound message is `silenceMs` or more
 * old, posts the summary (so it sorts before the message it greets). The very first message has no silence to report.
 * Returns the post id, or null.
 */
export function maybeCatchUp(ctx: PostContext, silenceMs: number): string | null {
  const now = ctx.clock.wallMs();
  const prev = (
    ctx.db.prepare("SELECT max(created_at) AS t FROM messages WHERE dir = 'in'").get() as { t: number | null }
  ).t;
  if (prev === null || now - prev < silenceMs) return null;
  const text = catchUpSummary(ctx.db, now);
  return text === null ? null : postOperator(ctx, { kind: "catch_up", text });
}
