// Hand-made `usage` rows for the cost tests: a coordinator run, dispatch and event to hang them on (the rows are
// real ones, the FKs hold), then `add` inserts a row of either pool at a chosen time.

import type { Clock } from "../src/clock/index.ts";
import type { IdGen } from "../src/ids.ts";
import { enqueueEvent } from "../src/inbox/events.ts";
import type { Db } from "../src/store/db.ts";

export function usageSeed(s: { db: Db; clock: Clock; ids: IdGen; bootId: number }) {
  const { db, clock } = s;
  const ev = enqueueEvent({ db, clock, ids: s.ids }, { kind: "timer", target: "coordinator", payload: {} });
  db.prepare("UPDATE events SET status = 'acked', acked_at = 0 WHERE id = ?").run(ev);
  db.prepare(
    `INSERT INTO thread_runs (id, role, run_state, proc_status, agent_dir, daemon_boot_id, started_at)
     VALUES ('seed-run', 'coordinator', 'ended', 'reaped', '/x', ?, 0)`,
  ).run(s.bootId);
  db.prepare(
    `INSERT INTO dispatches (id, thread_run_id, owner, run_gen, scope_event_id, mode, started_at)
     VALUES ('seed-dispatch', 'seed-run', 'coordinator', 9999, ?, 'initial', 0)`,
  ).run(ev);
  let turn = 0;
  return (micros: number, tokens: number, at: number, pool: "normal" | "operator_reserve"): void => {
    db.prepare(
      `INSERT INTO usage (dispatch_id, thread_id, turn, input_tokens, output_tokens, cache_tokens, cost_micros, at, pool)
       VALUES ('seed-dispatch', NULL, ?, ?, 0, 0, ?, ?, ?)`,
    ).run(++turn, tokens, micros, at, pool);
  };
}
