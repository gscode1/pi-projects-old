// Trace export (04 §8.3, R-E3): one ordered stream that merges the RPC logs, usage, operations, inbox events,
// outgoing messages, outbox sends and audit rows (state transitions, watchdog rungs, everything else). Read-only. The
// record names and attributes are the contract of 02's event-schema appendix (R-E4), so graders never read tables.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseRpcLog } from "../rpc/events.ts";
import type { Db } from "../store/db.ts";
import {
  type AttributeValue,
  OP_REPLAY,
  RUNG_PREFIX,
  STATE_PREFIX,
  TRACE_SCHEMA_VERSION,
  type TraceRecord,
} from "./schema.ts";
import { RUN_STAMP } from "./stamp.ts";

export interface TraceFilter {
  runId?: string;
  threadId?: string;
  /** Wall ms; records at or after it. */
  sinceMs?: number;
}

export interface TraceExportOptions {
  /** `<state>/logs`, where `rpc-<run>.jsonl` live (04 §7.2). */
  logsDir: string;
  /** Defaults to `meta.project_id`. */
  projectId?: string;
  filter?: TraceFilter;
}

type Attrs = { [k: string]: AttributeValue };
type Ids = Partial<Pick<TraceRecord, "thread_id" | "run_id" | "run_gen" | "dispatch_id" | "event_id" | "op_id">>;

/** Same-ms ties: a fixed source order, then the source's own order (log seq, row id). */
const Rank = { Rpc: 0, Usage: 1, Op: 2, Event: 3, Message: 4, Outbox: 5, Audit: 6 } as const;
type Rank = (typeof Rank)[keyof typeof Rank];

interface Draft {
  ms: number;
  rank: Rank;
  key: readonly (string | number)[];
  name: string;
  ids: Ids;
  attributes: Attrs;
}

export function exportTrace(db: Db, o: TraceExportOptions): TraceRecord[] {
  const ctx = new Lookups(db);
  const drafts = [
    ...rpcDrafts(o.logsDir, ctx),
    ...usageDrafts(db, ctx),
    ...opDrafts(db, ctx),
    ...eventDrafts(db, ctx),
    ...messageDrafts(db),
    ...outboxDrafts(db),
    ...auditDrafts(db, ctx),
  ];
  const f = o.filter ?? {};
  const kept = drafts.filter(
    (d) =>
      (f.runId === undefined || d.ids.run_id === f.runId) &&
      (f.threadId === undefined || d.ids.thread_id === f.threadId) &&
      (f.sinceMs === undefined || d.ms >= f.sinceMs),
  );
  kept.sort(compareDrafts);
  const projectId = o.projectId ?? ctx.projectId();
  return kept.map((d, seq) => {
    const ids: Ids = {};
    // Fixed key order, optional ids omitted, so the JSON line of a record is stable.
    for (const k of ["thread_id", "run_id", "run_gen", "dispatch_id", "event_id", "op_id"] as const) {
      const v = d.ids[k];
      if (v !== undefined) Object.assign(ids, { [k]: v });
    }
    const r: TraceRecord = {
      schema_version: TRACE_SCHEMA_VERSION,
      seq,
      time_unix_nano: unixNano(d.ms),
      name: d.name,
      project_id: projectId,
      ...ids,
      attributes: d.attributes,
    };
    return r;
  });
}

/** `--format jsonl`: one record per line, each line ending in LF. */
export function traceJsonl(records: readonly TraceRecord[]): string {
  return records.map((r) => `${JSON.stringify(r)}\n`).join("");
}

export function unixNano(ms: number): string {
  const whole = Math.floor(ms);
  return (BigInt(whole) * 1_000_000n + BigInt(Math.round((ms - whole) * 1_000_000))).toString();
}

function compareDrafts(a: Draft, b: Draft): number {
  if (a.ms !== b.ms) return a.ms - b.ms;
  if (a.rank !== b.rank) return a.rank - b.rank;
  for (let i = 0; i < Math.min(a.key.length, b.key.length); i++) {
    const x = a.key[i] as string | number;
    const y = b.key[i] as string | number;
    if (x !== y) return x < y ? -1 : 1;
  }
  return a.key.length - b.key.length;
}

/** Drops undefined values: attributes carry only what the source row has. */
function attrs(o: Record<string, unknown>): Attrs {
  const out: Attrs = {};
  for (const [k, v] of Object.entries(o)) if (v !== undefined) out[k] = v as AttributeValue;
  return out;
}

class Lookups {
  readonly runs = new Map<string, string | null>();
  readonly threads = new Set<string>();
  readonly dispatches = new Map<string, { run_id: string; run_gen: number; owner: string }>();
  readonly models = new Map<string, string>();

  constructor(private readonly db: Db) {
    for (const r of db.prepare("SELECT id, thread_id FROM thread_runs").all() as {
      id: string;
      thread_id: string | null;
    }[])
      this.runs.set(r.id, r.thread_id);
    for (const t of db.prepare("SELECT id FROM threads").all() as { id: string }[]) this.threads.add(t.id);
    const ds = db.prepare("SELECT id, thread_run_id, run_gen, owner FROM dispatches").all() as {
      id: string;
      thread_run_id: string;
      run_gen: number;
      owner: string;
    }[];
    for (const d of ds) this.dispatches.set(d.id, { run_id: d.thread_run_id, run_gen: d.run_gen, owner: d.owner });
    const stamps = db
      .prepare("SELECT subject, json_extract(detail, '$.model') AS model FROM audit WHERE action = ? ORDER BY id DESC")
      .all(RUN_STAMP) as { subject: string | null; model: string | null }[];
    for (const s of stamps) if (s.subject !== null && s.model !== null) this.models.set(s.subject, s.model);
  }

  projectId(): string {
    const row = this.db.prepare("SELECT v FROM meta WHERE k = 'project_id'").get() as { v: string } | undefined;
    return row?.v ?? "";
  }

  run(runId: string): Ids {
    const thread = this.runs.get(runId);
    return thread === undefined || thread === null ? { run_id: runId } : { run_id: runId, thread_id: thread };
  }

  dispatch(id: string | null): Ids {
    if (id === null) return {};
    const d = this.dispatches.get(id);
    if (d === undefined) return { dispatch_id: id };
    return { ...this.run(d.run_id), run_gen: d.run_gen, dispatch_id: id };
  }

  /** An audit subject or an operation actor: a run id, a thread id, or neither. */
  subject(s: string | null): Ids {
    if (s === null) return {};
    if (this.runs.has(s)) return this.run(s);
    return this.threads.has(s) ? { thread_id: s } : {};
  }
}

function rpcDrafts(logsDir: string, ctx: Lookups): Draft[] {
  let files: string[];
  try {
    files = readdirSync(logsDir);
  } catch {
    return [];
  }
  const out: Draft[] = [];
  for (const f of files) {
    const m = /^rpc-(.+)\.jsonl$/.exec(f);
    if (m === null) continue;
    const runId = m[1] as string;
    for (const l of parseRpcLog(readFileSync(join(logsDir, f), "utf8"))) {
      const { seq, ts_wall, type, ...rest } = l;
      out.push({
        ms: ts_wall,
        rank: Rank.Rpc,
        key: [runId, seq],
        name: `rpc.${type}`,
        ids: ctx.run(runId),
        attributes: attrs({ rpc_seq: seq, ...rest }),
      });
    }
  }
  return out;
}

function usageDrafts(db: Db, ctx: Lookups): Draft[] {
  const rows = db.prepare("SELECT * FROM usage ORDER BY id").all() as {
    id: number;
    dispatch_id: string;
    thread_id: string | null;
    turn: number;
    input_tokens: number;
    output_tokens: number;
    cache_tokens: number;
    cost_micros: number;
    at: number;
    pool: string;
  }[];
  return rows.map((u) => {
    const ids = ctx.dispatch(u.dispatch_id);
    if (u.thread_id !== null) ids.thread_id = u.thread_id;
    const model = ids.run_id === undefined ? undefined : ctx.models.get(ids.run_id);
    return {
      ms: u.at,
      rank: Rank.Usage,
      key: [u.id],
      name: "usage",
      ids,
      attributes: {
        input_tokens: u.input_tokens,
        output_tokens: u.output_tokens,
        cache_tokens: u.cache_tokens,
        cost_micros: u.cost_micros,
        model: model ?? null,
        turn: u.turn,
        pool: u.pool,
      },
    };
  });
}

interface OpRow {
  id: string;
  scope: string;
  dispatch_id: string | null;
  run_gen: number | null;
  actor: string;
  tool: string;
  class: string;
  status: string;
  error: string | null;
  attempt: number;
  created_at: number;
  completed_at: number | null;
}

function opIds(o: OpRow, ctx: Lookups): Ids {
  const ids: Ids = { ...ctx.subject(o.actor), ...ctx.dispatch(o.dispatch_id), op_id: o.id };
  if (o.run_gen !== null) ids.run_gen = o.run_gen;
  if (!o.scope.startsWith("sys:")) ids.event_id = o.scope;
  return ids;
}

/** `E_CODE: message` → `E_CODE`; the message may quote arguments. */
function errorCode(e: string | null): string | undefined {
  return e === null ? undefined : (e.split(":")[0] ?? e).trim();
}

function opDrafts(db: Db, ctx: Lookups): Draft[] {
  const rows = db
    .prepare(
      `SELECT id, scope, dispatch_id, run_gen, actor, tool, class, status, error, attempt, created_at, completed_at
       FROM operations ORDER BY created_at, id`,
    )
    .all() as OpRow[];
  const out: Draft[] = [];
  for (const o of rows) {
    const ids = opIds(o, ctx);
    const base = { class: o.class, replayed: false, actor: o.actor, attempt: o.attempt };
    out.push({
      ms: o.created_at,
      rank: Rank.Op,
      key: [o.id, 0],
      name: `op.${o.tool}`,
      ids,
      attributes: { status: "pending", ...base },
    });
    if (o.status !== "pending") {
      out.push({
        ms: o.completed_at ?? o.created_at,
        rank: Rank.Op,
        key: [o.id, 1],
        name: `op.${o.tool}`,
        ids,
        attributes: attrs({ status: o.status, ...base, error_code: errorCode(o.error) }),
      });
    }
  }
  return out;
}

function eventDrafts(db: Db, ctx: Lookups): Draft[] {
  const rows = db
    .prepare(
      `SELECT id, target, origin, kind, priority, trust, status, thread_id, message_id, attempts, created_at, acked_at,
         ack_op_id
       FROM events ORDER BY created_at, id`,
    )
    .all() as {
    id: string;
    target: string;
    origin: string;
    kind: string;
    priority: number;
    trust: string;
    status: string;
    thread_id: string | null;
    message_id: string | null;
    attempts: number;
    created_at: number;
    acked_at: number | null;
    ack_op_id: string | null;
  }[];
  const deliveries = db
    .prepare("SELECT event_id, dispatch_id, mode, delivered_at, outcome FROM deliveries ORDER BY delivered_at")
    .all() as { event_id: string; dispatch_id: string; mode: string; delivered_at: number; outcome: string | null }[];
  const byEvent = new Map<string, typeof deliveries>();
  for (const d of deliveries) byEvent.set(d.event_id, [...(byEvent.get(d.event_id) ?? []), d]);

  const out: Draft[] = [];
  for (const e of rows) {
    // The thread the event is about: its target, or for a coordinator event the thread it came from.
    const thread = e.target !== "coordinator" ? e.target : e.thread_id;
    const ids: Ids = { event_id: e.id, ...(thread === null ? {} : { thread_id: thread }) };
    const kind = { kind: e.kind, origin: e.origin };
    out.push({
      ms: e.created_at,
      rank: Rank.Event,
      key: [e.id, 0],
      name: "event.queued",
      ids,
      attributes: attrs({
        ...kind,
        target: e.target,
        trust: e.trust,
        priority: e.priority,
        message_id: e.message_id ?? undefined,
      }),
    });
    let last = e.created_at;
    for (const d of byEvent.get(e.id) ?? []) {
      last = Math.max(last, d.delivered_at);
      out.push({
        ms: d.delivered_at,
        rank: Rank.Event,
        key: [e.id, 1, d.dispatch_id],
        name: "event.delivered",
        ids: { ...ids, ...ctx.dispatch(d.dispatch_id), ...(thread === null ? {} : { thread_id: thread }) },
        attributes: { ...kind, mode: d.mode, outcome: d.outcome },
      });
    }
    if (e.acked_at !== null) {
      out.push({
        ms: e.acked_at,
        rank: Rank.Event,
        key: [e.id, 2],
        name: "event.acked",
        ids: { ...ids, ...(e.ack_op_id === null ? {} : { op_id: e.ack_op_id }) },
        attributes: kind,
      });
    } else if (e.status === "superseded" || e.status === "dead") {
      // The store keeps no time for these two; the last known time of the event stands in.
      out.push({
        ms: last,
        rank: Rank.Event,
        key: [e.id, 3],
        name: `event.${e.status}`,
        ids,
        attributes: { ...kind, attempts: e.attempts },
      });
    }
  }
  return out;
}

function messageDrafts(db: Db): Draft[] {
  const rows = db
    .prepare(
      `SELECT id, channel, author, kind, event_id, op_id, created_at FROM messages WHERE dir = 'out'
       ORDER BY created_at, id`,
    )
    .all() as {
    id: string;
    channel: string;
    author: string;
    kind: string;
    event_id: string | null;
    op_id: string | null;
    created_at: number;
  }[];
  return rows.map((m) => ({
    ms: m.created_at,
    rank: Rank.Message,
    key: [m.id],
    name: "message.out",
    ids: { ...(m.event_id === null ? {} : { event_id: m.event_id }), ...(m.op_id === null ? {} : { op_id: m.op_id }) },
    attributes: { kind: m.kind, author: m.author, channel: m.channel, message_id: m.id },
  }));
}

function outboxDrafts(db: Db): Draft[] {
  const rows = db
    .prepare(
      "SELECT id, channel, message_id, status, attempts, created_at, sent_at FROM outbox ORDER BY created_at, id",
    )
    .all() as {
    id: string;
    channel: string;
    message_id: string | null;
    status: string;
    attempts: number;
    created_at: number;
    sent_at: number | null;
  }[];
  const out: Draft[] = [];
  for (const b of rows) {
    const base = attrs({ channel: b.channel, outbox_id: b.id, message_id: b.message_id ?? undefined });
    out.push({
      ms: b.created_at,
      rank: Rank.Outbox,
      key: [b.id, 0],
      name: "outbox.pending",
      ids: {},
      attributes: base,
    });
    if (b.status !== "pending") {
      out.push({
        ms: b.sent_at ?? b.created_at,
        rank: Rank.Outbox,
        key: [b.id, 1],
        name: `outbox.${b.status}`,
        ids: {},
        attributes: { ...base, attempts: b.attempts },
      });
    }
  }
  return out;
}

function auditDrafts(db: Db, ctx: Lookups): Draft[] {
  const rows = db
    .prepare("SELECT id, at, actor, origin, action, subject, run_gen, event_id, op_id, detail FROM audit ORDER BY id")
    .all() as {
    id: number;
    at: number;
    actor: string;
    origin: string | null;
    action: string;
    subject: string | null;
    run_gen: number | null;
    event_id: string | null;
    op_id: string | null;
    detail: string | null;
  }[];
  const opOf = db.prepare(
    `SELECT id, scope, dispatch_id, run_gen, actor, tool, class, status, error, attempt, created_at, completed_at
     FROM operations WHERE id = ?`,
  );
  return rows.map((a): Draft => {
    const ids: Ids = { ...ctx.subject(a.subject) };
    if (a.run_gen !== null) ids.run_gen = a.run_gen;
    if (a.event_id !== null) ids.event_id = a.event_id;
    if (a.op_id !== null) ids.op_id = a.op_id;
    const op = a.action === OP_REPLAY && a.op_id !== null ? (opOf.get(a.op_id) as OpRow | undefined) : undefined;
    if (op !== undefined) {
      return {
        ms: a.at,
        rank: Rank.Audit,
        key: [a.id],
        name: `op.${op.tool}`,
        ids: { ...opIds(op, ctx), ...ids },
        attributes: { status: op.status, class: op.class, replayed: true, actor: a.actor, attempt: op.attempt },
      };
    }
    const parsed: unknown = a.detail === null ? {} : JSON.parse(a.detail);
    const detail =
      typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : { detail: parsed };
    const named = a.action.startsWith(STATE_PREFIX) || a.action.startsWith(RUNG_PREFIX);
    return {
      ms: a.at,
      rank: Rank.Audit,
      key: [a.id],
      name: named ? a.action : `audit.${a.action}`,
      ids,
      attributes: attrs({ ...detail, actor: a.actor, origin: a.origin ?? undefined, subject: a.subject ?? undefined }),
    };
  });
}
