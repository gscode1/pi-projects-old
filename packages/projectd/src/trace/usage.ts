// Usage rows (01 §7, R-E5): one `usage` row per `rpc.turn_end`, coordinator included. Per S14 (ADR 0001) the
// `turn_end` usage is the cap source: Σ rows equals `get_session_stats` at settle (compaction usage, which has no
// `turn_end`, is the known gap). The model of a row comes from its run's `run_stamp` (04 §7.3).

import type { TurnUsage } from "../backend/types.ts";
import type { Clock } from "../clock/index.ts";
import type { Db } from "../store/db.ts";

export type UsagePool = "normal" | "operator_reserve";

export interface UsageRow extends TurnUsage {
  id: number;
  dispatch_id: string;
  thread_id: string | null;
  turn: number;
  at: number;
  pool: UsagePool;
}

/**
 * Inserts the row for the dispatch's next turn and bumps `dispatches.turns`. Call it inside the `turn_end`
 * transaction, before the cost-guard read (02 §7.1), so the guard sees this turn.
 */
export function recordTurnUsage(
  db: Db,
  clock: Clock,
  t: { dispatchId: string; usage: TurnUsage; pool?: UsagePool },
): UsageRow {
  return db.transaction((): UsageRow => {
    const d = db
      .prepare("UPDATE dispatches SET turns = turns + 1 WHERE id = ? RETURNING turns, owner")
      .get(t.dispatchId) as { turns: number; owner: string } | undefined;
    if (d === undefined) throw new Error(`usage for unknown dispatch ${t.dispatchId}`);
    const row = {
      dispatch_id: t.dispatchId,
      thread_id: d.owner === "coordinator" ? null : d.owner,
      turn: d.turns,
      input_tokens: t.usage.input_tokens,
      output_tokens: t.usage.output_tokens,
      cache_tokens: t.usage.cache_tokens,
      cost_micros: t.usage.cost_micros,
      at: clock.wallMs(),
      pool: t.pool ?? "normal",
    };
    const info = db
      .prepare(
        `INSERT INTO usage (dispatch_id, thread_id, turn, input_tokens, output_tokens, cache_tokens, cost_micros, at,
           pool)
         VALUES (@dispatch_id, @thread_id, @turn, @input_tokens, @output_tokens, @cache_tokens, @cost_micros, @at,
           @pool)`,
      )
      .run(row);
    return { id: Number(info.lastInsertRowid), ...row };
  })();
}

export interface UsageTotals extends TurnUsage {
  turns: number;
}

/**
 * Cost attribution (R-E5). `messageId`: the dispatches that delivered the message's event; when K3 coalesced several
 * operator messages into one dispatch (D62), each of them is charged that dispatch in full, so per-message totals
 * may add up to more than the project total.
 */
export type UsageScope =
  { runId: string } | { threadId: string } | { messageId: string } | { sinceMs: number; pool?: UsagePool };

export function usageTotals(db: Db, scope: UsageScope): UsageTotals {
  let where: string;
  let args: (string | number)[];
  if ("runId" in scope) {
    where = "u.dispatch_id IN (SELECT id FROM dispatches WHERE thread_run_id = ?)";
    args = [scope.runId];
  } else if ("threadId" in scope) {
    where = "u.thread_id = ?";
    args = [scope.threadId];
  } else if ("messageId" in scope) {
    where = `u.dispatch_id IN (SELECT dl.dispatch_id FROM deliveries dl JOIN events e ON e.id = dl.event_id
                               WHERE e.message_id = ?)`;
    args = [scope.messageId];
  } else {
    where = scope.pool === undefined ? "u.at > ?" : "u.at > ? AND u.pool = ?";
    args = scope.pool === undefined ? [scope.sinceMs] : [scope.sinceMs, scope.pool];
  }
  return db
    .prepare(
      `SELECT count(*) AS turns, ifnull(sum(input_tokens), 0) AS input_tokens,
         ifnull(sum(output_tokens), 0) AS output_tokens, ifnull(sum(cache_tokens), 0) AS cache_tokens,
         ifnull(sum(cost_micros), 0) AS cost_micros
       FROM usage u WHERE ${where}`,
    )
    .get(...args) as UsageTotals;
}
