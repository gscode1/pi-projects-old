// Memory and proposal rows (02 `memory`, `memory_history`, `proposals`; 03 §6.2-§6.4). Transaction-body functions:
// the caller owns the transaction, so a write commits with its operation row, history and audit. Provenance is
// resolved from the store by id, never from model text (03 §6.2).

import { PpError } from "@pp/protocol";
import { writeAudit } from "../audit/audit.ts";
import type { Clock } from "../clock/index.ts";
import { type MemoryLine, type MemorySource, provenanceTag } from "../prompts/render.ts";
import type { Db } from "../store/db.ts";
import { checkValue, MEMORY_MAX_ROWS } from "./rules.ts";

export type SourceKind = "operator_message" | "decision" | "proposal" | "operator_cli";

/** A validated source: the kind is projectd's, from the table the id was found in. */
export interface ResolvedSource {
  kind: SourceKind;
  id: string;
}

interface StoredRow {
  key: string;
  value: string;
  expires_at: number | null;
  source_kind: SourceKind;
  source_id: string;
  revision: number;
}

/** Every row with its provenance; expired rows are the caller's to drop (they are left out at render, 03 §6.3). */
function storedRows(db: Db): (StoredRow & { source: MemorySource })[] {
  const rows = db
    .prepare("SELECT key, value, expires_at, source_kind, source_id, revision FROM memory ORDER BY key")
    .all() as StoredRow[];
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
    return { ...r, source };
  });
}

/** The rows for `welcome.sections.project_memory` (prompts/render.ts `renderMemory` drops expired ones). */
export function loadMemory(db: Db): MemoryLine[] {
  return storedRows(db).map((r) => ({ key: r.key, value: r.value, expires_at: r.expires_at, source: r.source }));
}

export interface MemoryView {
  key: string;
  value: string;
  provenance: string;
  revision: number;
  expires_at?: number;
}

/** `memory_get`: live rows by `keys` and/or `prefix` (both given: both must match), sorted by key. */
export function readMemory(db: Db, nowMs: number, q: { keys?: readonly string[]; prefix?: string }): MemoryView[] {
  const keys = q.keys === undefined ? undefined : new Set(q.keys);
  const prefix = q.prefix;
  return storedRows(db)
    .filter((r) => r.expires_at === null || r.expires_at > nowMs)
    .filter((r) => (keys === undefined || keys.has(r.key)) && (prefix === undefined || r.key.startsWith(prefix)))
    .map((r) => ({
      key: r.key,
      value: r.value,
      provenance: provenanceTag(r.source),
      revision: r.revision,
      ...(r.expires_at === null ? {} : { expires_at: r.expires_at }),
    }));
}

const invalid = (message: string, sourceId: string) =>
  new PpError("E_INVALID_SOURCE", message, { source_id: sourceId });

/**
 * Resolves a model-cited `source_id` (03 §6.2, D112). Valid: an operator message that arrived as an
 * `operator_message` event (not `operator_attached`), a card `resolved` with an answer, or a proposal that is `open`
 * and younger than `memory.proposal_ttl`. Store ids are ULIDs, so one id names at most one row.
 */
export function resolveSource(db: Db, sourceId: string, nowMs: number, proposalTtlMs: number): ResolvedSource {
  const msg = db
    .prepare(
      `SELECT m.dir, m.author, e.kind, e.origin FROM messages m LEFT JOIN events e ON e.id = m.event_id
       WHERE m.id = ?`,
    )
    .get(sourceId) as { dir: string; author: string; kind: string | null; origin: string | null } | undefined;
  if (msg !== undefined) {
    if (msg.dir === "in" && msg.author === "operator" && msg.kind === "operator_message" && msg.origin === "operator") {
      return { kind: "operator_message", id: sourceId };
    }
    throw invalid(`message ${sourceId} is not an operator message (an attached-thread line never is)`, sourceId);
  }
  const card = db.prepare("SELECT status, answer FROM decisions WHERE id = ?").get(sourceId) as
    { status: string; answer: number | null } | undefined;
  if (card !== undefined) {
    if (card.status === "resolved" && card.answer !== null) return { kind: "decision", id: sourceId };
    throw invalid(`card ${sourceId} was not resolved by an answer`, sourceId);
  }
  const prop = db.prepare("SELECT status, created_at FROM proposals WHERE id = ?").get(sourceId) as
    { status: string; created_at: number } | undefined;
  if (prop !== undefined) {
    if (prop.status === "open" && prop.created_at + proposalTtlMs > nowMs) return { kind: "proposal", id: sourceId };
    throw invalid(`proposal ${sourceId} is not open (${prop.status === "open" ? "expired" : prop.status})`, sourceId);
  }
  throw invalid(
    `unknown source id ${sourceId}: cite an operator message, a resolved card or an open proposal`,
    sourceId,
  );
}

/** The key a proposal proposed: committing it under another key is not that proposal (D112). */
export function proposalKey(db: Db, proposalId: string): string | undefined {
  return (db.prepare("SELECT key FROM proposals WHERE id = ?").get(proposalId) as { key: string } | undefined)?.key;
}

interface History {
  key: string;
  oldValue: string | null;
  newValue: string | null;
  revision: number;
  source: ResolvedSource;
  opId: string | null;
}

function history(db: Db, clock: Clock, h: History): void {
  db.prepare(
    `INSERT INTO memory_history (key, old_value, new_value, revision, source_kind, source_id, op_id, at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(h.key, h.oldValue, h.newValue, h.revision, h.source.kind, h.source.id, h.opId, clock.wallMs());
}

/**
 * Deletes rows whose `expires_at` has passed, each with a history row, so an expired row neither counts against the
 * 50-row cap nor needs its stale revision to be rewritten (D112). Called inside every memory write.
 */
export function purgeExpired(db: Db, clock: Clock): number {
  const now = clock.wallMs();
  const gone = db
    .prepare("SELECT key, value, source_kind, source_id, revision FROM memory WHERE expires_at <= ?")
    .all(now) as Omit<StoredRow, "expires_at">[];
  for (const r of gone) {
    history(db, clock, {
      key: r.key,
      oldValue: r.value,
      newValue: null,
      revision: r.revision + 1,
      source: { kind: r.source_kind, id: r.source_id },
      opId: null,
    });
    writeAudit(db, clock, { actor: "projectd", action: "memory_expire", subject: r.key });
  }
  if (gone.length > 0) db.prepare("DELETE FROM memory WHERE expires_at <= ?").run(now);
  return gone.length;
}

/** `open` proposals older than `memory.proposal_ttl` → `expired` (03 §6.4); lazily per memory call and by the tick. */
export function expireProposals(db: Db, clock: Clock, ttlMs: number): number {
  const cutoff = clock.wallMs() - ttlMs;
  const ids = db
    .prepare("SELECT id FROM proposals WHERE status = 'open' AND created_at <= ? ORDER BY created_at, id")
    .all(cutoff) as { id: string }[];
  const upd = db.prepare("UPDATE proposals SET status = 'expired' WHERE id = ? AND status = 'open'");
  for (const { id } of ids) {
    upd.run(id);
    writeAudit(db, clock, { actor: "projectd", action: "proposal_expire", subject: id });
  }
  return ids.length;
}

export interface MemoryWrite {
  key: string;
  value: string;
  /** 0 = a new key. */
  expectedRevision: number;
  expiresAt?: number | undefined;
  source: ResolvedSource;
  opId: string | null;
  actor: string;
  runGen?: number | undefined;
}

const stale = (key: string, current: number, expected: number) =>
  new PpError(
    "E_STALE_REVISION",
    `${key} is at revision ${current}, not ${expected}; read it with memory_get and write again`,
    { key, revision: current },
  );

/**
 * Writes one row for any writer (role tool or, from M7, `pp memory set`): value caps and the secret filter, the
 * revision check, the row cap, history and audit, and a cited proposal → `accepted`. Reserved prefixes and source
 * validation belong to the caller, which knows who is writing.
 */
export function writeMemory(db: Db, clock: Clock, w: MemoryWrite): { key: string; revision: number } {
  const now = clock.wallMs();
  if (w.expiresAt !== undefined && w.expiresAt <= now) {
    throw new PpError("E_SCHEMA", "expires_at is not in the future (wall-clock ms)");
  }
  checkValue(w.value);
  purgeExpired(db, clock);
  const row = db.prepare("SELECT value, revision FROM memory WHERE key = ?").get(w.key) as
    { value: string; revision: number } | undefined;
  const current = row?.revision ?? 0;
  if (w.expectedRevision !== current) throw stale(w.key, current, w.expectedRevision);
  if (row === undefined) {
    const n = (db.prepare("SELECT count(*) AS n FROM memory").get() as { n: number }).n;
    if (n >= MEMORY_MAX_ROWS) {
      throw new PpError("E_CAP", `memory holds ${MEMORY_MAX_ROWS} rows; delete one first`, { max: MEMORY_MAX_ROWS });
    }
  }
  const revision = current + 1;
  db.prepare(
    `INSERT INTO memory (key, value, source_kind, source_id, thread_proposed, expires_at, revision, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value, source_kind = excluded.source_kind,
       source_id = excluded.source_id, thread_proposed = excluded.thread_proposed, expires_at = excluded.expires_at,
       revision = excluded.revision, updated_at = excluded.updated_at`,
  ).run(
    w.key,
    w.value,
    w.source.kind,
    w.source.id,
    w.source.kind === "proposal" ? 1 : 0,
    w.expiresAt ?? null,
    revision,
    now,
  );
  history(db, clock, {
    key: w.key,
    oldValue: row?.value ?? null,
    newValue: w.value,
    revision,
    source: w.source,
    opId: w.opId,
  });
  if (w.source.kind === "proposal") {
    db.prepare("UPDATE proposals SET status = 'accepted' WHERE id = ? AND status = 'open'").run(w.source.id);
  }
  // Audit carries ids and the revision, never the value (04 §7.2 content rule).
  writeAudit(db, clock, {
    actor: w.actor,
    action: "memory_set",
    subject: w.key,
    ...(w.runGen === undefined ? {} : { runGen: w.runGen }),
    ...(w.opId === null ? {} : { opId: w.opId }),
    detail: { revision, source_kind: w.source.kind, source_id: w.source.id },
  });
  return { key: w.key, revision };
}

export interface MemoryDelete {
  key: string;
  expectedRevision: number;
  source: ResolvedSource;
  opId: string | null;
  actor: string;
  runGen?: number | undefined;
}

export function deleteMemory(db: Db, clock: Clock, d: MemoryDelete): { key: string; deleted: true } {
  purgeExpired(db, clock);
  const row = db.prepare("SELECT value, revision FROM memory WHERE key = ?").get(d.key) as
    { value: string; revision: number } | undefined;
  if (row === undefined) throw new PpError("E_NOT_FOUND", `no memory row ${d.key}`, { key: d.key });
  if (d.expectedRevision !== row.revision) throw stale(d.key, row.revision, d.expectedRevision);
  db.prepare("DELETE FROM memory WHERE key = ?").run(d.key);
  history(db, clock, {
    key: d.key,
    oldValue: row.value,
    newValue: null,
    revision: row.revision + 1,
    source: d.source,
    opId: d.opId,
  });
  writeAudit(db, clock, {
    actor: d.actor,
    action: "memory_delete",
    subject: d.key,
    ...(d.runGen === undefined ? {} : { runGen: d.runGen }),
    ...(d.opId === null ? {} : { opId: d.opId }),
    detail: { revision: row.revision, source_kind: d.source.kind, source_id: d.source.id },
  });
  return { key: d.key, deleted: true };
}
