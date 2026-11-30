// Inbox events (02 §1.1, 01 §5.4): every prompt to any child is built from `events` rows. Transaction-body
// functions: the caller owns the transaction (02 §7.1), so an event commits with the change that caused it.

import { PpError } from "@pp/protocol";
import { writeAudit } from "../audit/audit.ts";
import type { Db } from "../store/db.ts";
import { maybeCatchUp } from "./catchup.ts";
import { EVENT_KINDS, type EventKind, type EventOrigin, type EventTarget, targetRole } from "./kinds.ts";
import type { PostContext } from "./posts.ts";

export type InboxContext = PostContext;

export interface NewEvent {
  kind: EventKind;
  target: EventTarget;
  payload: Readonly<Record<string, unknown>>;
  /** Only for kinds with more than one origin (`hint`: `thread` or `projectd`); else the table's. */
  origin?: EventOrigin;
  /** The thread the event is about; defaults to the target for thread-targeted events. */
  threadId?: string;
  messageId?: string;
  dedupeKey?: string;
  /** Wall ms; default now. A later time holds the event back (K8 free-resume wait, 01 §2.1). */
  availableAt?: number;
}

export interface EventRow {
  id: string;
  target: string;
  origin: EventOrigin;
  kind: EventKind;
  priority: number;
  status: "queued" | "in_digest" | "delivered" | "acked" | "superseded" | "dead";
  trust: string;
  payload: string;
  thread_id: string | null;
  message_id: string | null;
  attempts: number;
  available_at: number;
  created_at: number;
  delivered_dispatch_id: string | null;
}

/** Inserts a `queued` event with kind, origin, trust and priority from 01 §5.4 only (D75). */
export function enqueueEvent(ctx: InboxContext, e: NewEvent): string {
  const spec = EVENT_KINDS[e.kind];
  const role = targetRole(e.target);
  if (!(spec.targets as readonly string[]).includes(role)) {
    throw new RangeError(`event kind ${e.kind} cannot target a ${role}`);
  }
  const origin = e.origin ?? spec.origins[0];
  if (!(spec.origins as readonly string[]).includes(origin)) {
    throw new RangeError(`event kind ${e.kind} cannot have origin ${origin}`);
  }
  const id = ctx.ids();
  const now = ctx.clock.wallMs();
  const threadId = e.threadId ?? (role === "thread" ? e.target : null);
  ctx.db
    .prepare(
      `INSERT INTO events (id, target, origin, kind, priority, dedupe_key, payload, trust, thread_id, message_id,
         available_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      e.target,
      origin,
      e.kind,
      spec.priority,
      e.dedupeKey ?? null,
      JSON.stringify(e.payload),
      spec.trust,
      threadId,
      e.messageId ?? null,
      e.availableAt ?? now,
      now,
    );
  return id;
}

export interface OperatorMessageIn {
  /** `cli` for `pp send` (04 §3 `message.send`). */
  channel: string;
  /** The client's id (`client_msg_id`): `messages(channel, external_id)` is UNIQUE (02 §1.1 inbound dedupe). */
  externalId: string;
  text: string;
  kind?: "chat" | "command";
  /** `catch_up.silence` in ms: when set, a catch-up summary is posted first if the operator was silent that long (D214). */
  catchUpSilenceMs?: number;
}

export interface OperatorMessageAccepted {
  messageId: string;
  eventId: string;
  duplicate: boolean;
}

export const OPERATOR_MESSAGE_MAX = 8000;

/**
 * "Operator message in" (02 §7.1): the `messages` row, its `operator_message` event and the audit row in one
 * transaction; a repeat of the same `(channel, external_id)` returns the stored ids. The channel acknowledges only
 * after the commit.
 */
export function acceptOperatorMessage(ctx: InboxContext, m: OperatorMessageIn): OperatorMessageAccepted {
  if (m.text.trim().length === 0) throw new PpError("E_SCHEMA", "message text is empty");
  if (m.text.length > OPERATOR_MESSAGE_MAX) {
    throw new PpError("E_TOO_LARGE", `message text is over ${OPERATOR_MESSAGE_MAX} characters`);
  }
  const { db, clock, ids } = ctx;
  const seen = db
    .prepare(`SELECT id, event_id FROM messages WHERE channel = ? AND external_id = ?`)
    .get(m.channel, m.externalId) as { id: string; event_id: string | null } | undefined;
  if (seen !== undefined) {
    if (seen.event_id === null) throw new PpError("E_INTERNAL", `message ${seen.id} has no event`);
    return { messageId: seen.id, eventId: seen.event_id, duplicate: true };
  }
  if (m.catchUpSilenceMs !== undefined) maybeCatchUp(ctx, m.catchUpSilenceMs);
  const messageId = ids();
  const now = clock.wallMs();
  db.prepare(
    `INSERT INTO messages (id, dir, channel, external_id, author, kind, text, created_at)
     VALUES (?, 'in', ?, ?, 'operator', ?, ?, ?)`,
  ).run(messageId, m.channel, m.externalId, m.kind ?? "chat", m.text, now);
  const eventId = enqueueEvent(ctx, {
    kind: "operator_message",
    target: "coordinator",
    payload: { message_id: messageId, text: m.text, received_at: now },
    messageId,
  });
  db.prepare(`UPDATE messages SET event_id = ? WHERE id = ?`).run(eventId, messageId);
  writeAudit(db, clock, {
    actor: "operator",
    origin: "operator",
    action: "message_in",
    subject: "coordinator",
    eventId,
    detail: { message_id: messageId, channel: m.channel },
  });
  return { messageId, eventId, duplicate: false };
}

/**
 * Digest membership (02 §1.2): one transaction inserts the digest event, a `digest_members` row per member and sets
 * each member `in_digest`. Members must be queued coordinator hints; a member is in at most one open digest.
 */
export function createDigest(ctx: InboxContext, memberIds: readonly string[]): string {
  if (memberIds.length === 0) throw new RangeError("a digest needs at least one member");
  const { db } = ctx;
  const digestId = enqueueEvent(ctx, {
    kind: "digest",
    target: "coordinator",
    payload: { members: memberIds },
  });
  const member = db.prepare(
    `UPDATE events SET status = 'in_digest' WHERE id = ? AND kind = 'hint' AND target = 'coordinator'
       AND status = 'queued'`,
  );
  const link = db.prepare(`INSERT INTO digest_members (digest_id, event_id) VALUES (?, ?)`);
  for (const id of memberIds) {
    if (member.run(id).changes !== 1) throw new RangeError(`event ${id} is not a queued coordinator hint`);
    link.run(digestId, id);
  }
  return digestId;
}

export function getEvent(db: Db, id: string): EventRow | undefined {
  return db.prepare(`SELECT * FROM events WHERE id = ?`).get(id) as EventRow | undefined;
}
