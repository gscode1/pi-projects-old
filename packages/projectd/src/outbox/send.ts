// The push send loop of the outbox (02 §1.3, §1.4 "External", D237-D240): `pending` → `sending` (attempts + 1,
// committed before the HTTP call) → `sent`, or back to `pending` with the backoff, or `dead` after 24 h.

import { writeAudit } from "../audit/audit.ts";
import type { Clock } from "../clock/index.ts";
import type { Db } from "../store/db.ts";
import type { Txns } from "../store/txn.ts";
import { NtfyError, type NtfyTarget, postNtfy } from "./ntfy.ts";

const MIN_MS = 60_000;
/** 02 §1.3: 30 s, 2, 10 and 30 min, then hourly. Indexed by the attempt that just failed (1-based). */
export const BACKOFF_MS = [30_000, 2 * MIN_MS, 10 * MIN_MS, 30 * MIN_MS] as const;
export const BACKOFF_TAIL_MS = 60 * MIN_MS;
/** A push still failing this long after it was queued is `dead`. */
export const DEAD_AFTER_MS = 24 * 60 * MIN_MS;
/** One tick sends at most this many rows, so a long outage's backlog cannot hold the tick. */
const BATCH = 10;

export function backoffMs(failedAttempts: number): number {
  return BACKOFF_MS[failedAttempts - 1] ?? BACKOFF_TAIL_MS;
}

export interface OutboxSendEnv {
  db: Db;
  txns: Txns;
  clock: Clock;
  target: () => NtfyTarget;
  fetchFn?: typeof fetch;
}

interface Due {
  id: string;
  body: string;
  attempts: number;
  created_at: number;
}

let inFlight = new WeakSet<Db>();

/**
 * Sends every due ntfy row (one at a time, oldest first). One loop per store: a tick that finds the previous one still
 * awaiting an HTTP call returns at once. Never rejects.
 */
export async function sendDueOutbox(env: OutboxSendEnv): Promise<number> {
  if (inFlight.has(env.db)) return 0;
  inFlight.add(env.db);
  let sent = 0;
  try {
    const target = env.target();
    if (!target.enabled) {
      cancelWhenOff(env);
      return 0;
    }
    for (let i = 0; i < BATCH; i++) {
      const row = claim(env);
      if (row === undefined) break;
      if (await attempt(env, row, target)) sent += 1;
    }
  } catch {
    // a store failure is `safe` mode's to handle (txn guard); the next tick retries
  } finally {
    inFlight.delete(env.db);
  }
  return sent;
}

/** Test seam: forget an in-flight marker left by a test that dropped the awaited promise. */
export function resetOutboxLoop(): void {
  inFlight = new WeakSet<Db>();
}

/** Txn 1: picks the oldest due row, marks it `sending` with attempts + 1; a row too old is `dead` instead. */
function claim(env: OutboxSendEnv): Due | undefined {
  return env.txns.tx("push_send", (db) => {
    const now = env.clock.wallMs();
    for (;;) {
      const row = db
        .prepare(
          `SELECT id, body, attempts, created_at FROM outbox
           WHERE channel = 'ntfy' AND status = 'pending' AND next_attempt_at <= ?
           ORDER BY next_attempt_at, id LIMIT 1`,
        )
        .get(now) as Due | undefined;
      if (row === undefined) return undefined;
      // A row that already failed and is past 24 h is not tried again; a never-tried row always gets one attempt.
      if (row.attempts > 0 && now - row.created_at >= DEAD_AFTER_MS) {
        markDead(db, env.clock, row, null);
        continue;
      }
      db.prepare("UPDATE outbox SET status = 'sending', attempts = attempts + 1 WHERE id = ?").run(row.id);
      return { ...row, attempts: row.attempts + 1 };
    }
  });
}

async function attempt(env: OutboxSendEnv, row: Due, target: NtfyTarget): Promise<boolean> {
  let error: NtfyError | undefined;
  try {
    await postNtfy(target, row.body, env.fetchFn);
  } catch (e) {
    error = e instanceof NtfyError ? e : new NtfyError("send failed", true);
  }
  env.txns.afterEffect("push_send");
  env.txns.txn2("push_send", (db) => {
    const now = env.clock.wallMs();
    if (error === undefined) {
      db.prepare("UPDATE outbox SET status = 'sent', sent_at = ?, last_error = NULL WHERE id = ?").run(now, row.id);
    } else if (!error.retryable) {
      db.prepare("UPDATE outbox SET status = 'cancelled', last_error = ? WHERE id = ?").run(error.message, row.id);
    } else if (now - row.created_at >= DEAD_AFTER_MS) {
      markDead(db, env.clock, row, error.message);
    } else {
      db.prepare("UPDATE outbox SET status = 'pending', last_error = ?, next_attempt_at = ? WHERE id = ?").run(
        error.message,
        now + backoffMs(row.attempts),
        row.id,
      );
    }
  });
  return error === undefined;
}

function markDead(db: Db, clock: Clock, row: Due, lastError: string | null): void {
  db.prepare("UPDATE outbox SET status = 'dead', last_error = coalesce(?, last_error) WHERE id = ?").run(
    lastError,
    row.id,
  );
  writeAudit(db, clock, {
    actor: "projectd",
    action: "outbox_dead",
    subject: row.id,
    detail: { outbox_id: row.id, channel: "ntfy", attempts: row.attempts },
  });
}

/** Rows queued while the channel was on are cancelled, not sent, once the operator turns it off (D239). */
function cancelWhenOff(env: OutboxSendEnv): void {
  const waiting = env.db
    .prepare("SELECT count(*) AS n FROM outbox WHERE channel = 'ntfy' AND status = 'pending'")
    .get() as { n: number };
  if (waiting.n === 0) return;
  env.txns.tx("push_send", (db) => {
    const n = db
      .prepare(
        "UPDATE outbox SET status = 'cancelled', last_error = 'channel disabled' WHERE channel = 'ntfy' AND status = 'pending'",
      )
      .run().changes;
    writeAudit(db, env.clock, { actor: "projectd", action: "outbox_cancelled", detail: { channel: "ntfy", rows: n } });
  });
}
