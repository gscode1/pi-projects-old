// The coordinator's stdin prompt for one dispatch (01 §2.1 K3/K4b, 02 §1.1: every prompt is built from inbox events
// with ids). Each delivered event is one `<event>` block whose attributes come from the store (id, kind, origin,
// trust: 01 §5.4), so the model can cite ids (memory sources) and tell authority from data. A K4b re-prompt redelivers
// the events of a run that ended without a visible action; the first prompt of a rotated session starts with the K1
// handoff.

import { escapeFenceBody } from "@pp/protocol";
import type { Db } from "../store/db.ts";
import { promptTime } from "../prompts/render.ts";

export interface PromptEvent {
  id: string;
  kind: string;
  origin: string;
  trust: string;
  payload: string;
  created_at: number;
  /** D63: projectd already answered this operator event with a template (degraded). */
  autoAnswered?: { at: number; text: string };
  /** Set for a digest member: the digest it was delivered in. */
  digest?: string;
}

/** The delivered events of a dispatch in delivery order, digest members right after their digest. */
export function loadPromptEvents(db: Db, dispatchId: string): PromptEvent[] {
  const rows = db
    .prepare(
      `SELECT e.id, e.kind, e.origin, e.trust, e.payload, e.created_at, d.mode, e.auto_answered_at,
         (SELECT m.text FROM messages m WHERE m.event_id = e.id AND m.dir = 'out' AND m.created_at = e.auto_answered_at
          ORDER BY m.rowid LIMIT 1) AS auto_text,
         (SELECT m.digest_id FROM digest_members m JOIN deliveries dd ON dd.event_id = m.digest_id
          WHERE m.event_id = e.id AND dd.dispatch_id = d.dispatch_id) AS digest
       FROM deliveries d JOIN events e ON e.id = d.event_id
       WHERE d.dispatch_id = ? ORDER BY d.rowid`,
    )
    .all(dispatchId) as (Omit<PromptEvent, "digest" | "autoAnswered"> & {
    mode: string;
    digest: string | null;
    auto_answered_at: number | null;
    auto_text: string | null;
  })[];
  return rows.map((r) => {
    const e: PromptEvent = {
      id: r.id,
      kind: r.kind,
      origin: r.origin,
      trust: r.trust,
      payload: r.payload,
      created_at: r.created_at,
    };
    if (r.mode === "member" && r.digest !== null) e.digest = r.digest;
    if (r.auto_answered_at !== null && r.auto_text !== null)
      e.autoAnswered = { at: r.auto_answered_at, text: r.auto_text };
    return e;
  });
}

function body(e: PromptEvent): string {
  let p: unknown;
  try {
    p = JSON.parse(e.payload);
  } catch {
    return e.payload;
  }
  const text = typeof p === "object" && p !== null ? (p as Record<string, unknown>)["text"] : undefined;
  if (typeof text === "string" && (e.kind === "operator_message" || e.kind === "notice")) return text;
  // A brief or a coordinator message reads as its text (D117).
  if (typeof text === "string" && (e.kind === "brief" || e.kind === "thread_message")) return text;
  if (typeof p !== "object" || p === null) return JSON.stringify(p);
  const fields = p as Record<string, unknown>;
  // D306: a hint reads as its text, then one `name: value` line per data field; a digest says how many follow.
  if (typeof text === "string" && e.kind === "hint") {
    const lines = Object.entries(fields)
      .filter(([k]) => k !== "text" && k !== "flush")
      .map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`);
    return [text, ...lines].join("\n");
  }
  const members = fields["members"];
  if (e.kind === "digest" && Array.isArray(members)) {
    return `${members.length} hint${members.length === 1 ? "" : "s"} follow${members.length === 1 ? "s" : ""}.`;
  }
  return JSON.stringify(p);
}

/**
 * The operator message's own id of an `operator_message` event: the `source_id` `memory_set` and `memory_delete` cite
 * (03 §6.2), which the event id is not (D206). Read from the store's payload, never from model text.
 */
function messageId(e: PromptEvent): string | undefined {
  if (e.kind !== "operator_message") return undefined;
  try {
    const id = (JSON.parse(e.payload) as Record<string, unknown> | null)?.["message_id"];
    return typeof id === "string" && /^[A-Za-z0-9_-]+$/.test(id) ? id : undefined;
  } catch {
    return undefined;
  }
}

/** One event block; the body cannot close it early (the closing tag and the other fences are escaped). */
export function renderEvent(e: PromptEvent): string {
  const message = messageId(e);
  const attrs = [
    `id="${e.id}"`,
    `kind="${e.kind}"`,
    `origin="${e.origin}"`,
    `trust="${e.trust}"`,
    `at="${promptTime(e.created_at)}"`,
    ...(message === undefined ? [] : [`message="${message}"`]),
    ...(e.digest === undefined ? [] : [`digest="${e.digest}"`]),
  ];
  // `escapeFenceBody` closes the body's way out (`</event`) and every other fence; a nested opening `<event …>` is the
  // one more way data could pose as another delivered event (D209), so it is escaped here too.
  const safe = escapeFenceBody("event", body(e)).replace(/<(\s*)event(?![a-z0-9_-])/gi, "&lt;$1event");
  const block = `<event ${attrs.join(" ")}>\n${safe}\n</event>`;
  // Projectd's own words, outside the fence: the operator already has an answer, so the real one says so (01 §2.2).
  return e.autoAnswered === undefined
    ? block
    : `${block}\npp: ${e.id} was auto-answered at ${promptTime(e.autoAnswered.at)} with: "${e.autoAnswered.text}" ` +
        "Your reply is the real answer; do not repeat the template.";
}

const END_RULE =
  "End the run with reply or no_reply_needed; either acks every event delivered in it. An operator message needs reply.";

export interface DispatchPrompt {
  mode: "initial" | "nudge";
  runGen: number;
  events: readonly PromptEvent[];
  /** The fenced K1 handoff, for the first prompt of a rotated session only. */
  handoff?: string;
}

export function renderDispatchPrompt(p: DispatchPrompt): string {
  const parts: string[] = [];
  if (p.handoff !== undefined) parts.push(p.handoff);
  const ids = p.events
    .filter((e) => e.digest === undefined)
    .map((e) => (e.origin === "operator" ? `${e.id} (operator)` : e.id));
  parts.push(
    p.mode === "nudge"
      ? `pp: run ${p.runGen} re-delivers events the last run ended without reply or no_reply_needed: ` +
          `${ids.join(", ")}. ${END_RULE}`
      : `pp: run ${p.runGen}, ${ids.length} event${ids.length === 1 ? "" : "s"} delivered. ${END_RULE}`,
  );
  for (const e of p.events) parts.push(renderEvent(e));
  return parts.join("\n\n");
}
