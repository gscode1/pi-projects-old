// `pp stats` (R-E12, 06 §3.1, 04 §8.5): the code metrics of the catalogue over a window of one project store, read-only.
// Every metric is SQL over the store; none needs a model or a daemon. Judged metrics (M-BR, M-RQ, ...), the labelled
// ones (M-DD, M-TASK) and M-INV (a test-time hook, D165) are not in a production store and are not computed here.
// Window: `events`, `messages`, `decisions` and `usage` rows by their creation time, runs by `started_at`, audit by `at`,
// each in `[since, until)` (wall ms).

import Database from "better-sqlite3";

export interface Ratio {
  n: number;
  of: number;
  /** `n / of` as a percentage with one decimal; null when `of` is 0. */
  pct: number | null;
}

export interface RoleRates {
  runs: number;
  /** Runs where the in-child nudge fired (`run_label` `nudge_fired`). */
  nudged: number;
  /** Runs that needed projectd's re-prompt (K4b, thread O7 miss 1): a `nudge`-mode dispatch. */
  reprompted: number;
  /** Runs whose re-prompt dispatch also missed (K6, O7 miss 2). */
  failed_after_reprompt: number;
  nudged_per_100: number | null;
  reprompted_per_100: number | null;
  failed_after_reprompt_per_100: number | null;
}

export interface StatsView {
  window: { since: number; until: number };
  runs: { coordinator: number; thread: number };
  "M-G4a": Ratio;
  "M-G4a1": Ratio;
  "M-G4b": { n: number; p50_ms: number | null; p95_ms: number | null };
  "M-G4c": { duplicate_cards: number };
  "M-G4d": Ratio;
  "M-G3a": Ratio;
  "M-G3b": {
    rungs: Record<string, number>;
    stalls_per_run: number | null;
    restarts: number;
    restarts_exhausted: number;
  };
  "M-RC1": { coordinator: RoleRates; thread: RoleRates };
  "M-DEAD": { dead: number; per_100_runs: number | null };
  "M-RC2": {
    terminal_reject: number;
    e_stale_run: number;
    e_not_delivered: number;
    e_needs_reply: number;
    per_100_runs: number | null;
  };
  "M-COST": {
    usd: number;
    input_tokens: number;
    output_tokens: number;
    usd_per_operator_message: number | null;
    usd_per_run: number | null;
    cap_hits: number;
  };
  "M-TURN": { thread_turns_per_run: number | null; thread_done_wall_ms_p50: number | null };
}

const ratio = (n: number, of: number): Ratio => ({ n, of, pct: of === 0 ? null : Math.round((n / of) * 1000) / 10 });
const per100 = (n: number, runs: number): number | null => (runs === 0 ? null : Math.round((n / runs) * 1000) / 10);
const round = (x: number, d = 6): number => Math.round(x * 10 ** d) / 10 ** d;

/** Nearest-rank percentile of an unsorted list; null for an empty one. */
export function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))] ?? null;
}

/** Faults and modes that must end in an operator-visible post (01 §5.1); the post follows in the same moment. */
const FAULT_ACTIONS = ["fault_set", "degraded_enter", "capped_set", "event_dead"] as const;
export const G3A_WINDOW_MS = 60_000;

function roleRates(db: Database.Database, role: "coordinator" | "thread", w: [number, number]): RoleRates {
  const n = (sql: string): number =>
    (db
      .prepare(sql)
      .pluck()
      .get(role, ...w) as number | undefined) ?? 0;
  const runs = n("SELECT count(*) FROM thread_runs WHERE role = ? AND started_at >= ? AND started_at < ?");
  const nudged = n(
    `SELECT count(DISTINCT r.id) FROM thread_runs r JOIN audit a ON a.subject = r.id AND a.action = 'nudge_fired'
     WHERE r.role = ? AND r.started_at >= ? AND r.started_at < ?`,
  );
  const reprompted = n(
    `SELECT count(DISTINCT r.id) FROM thread_runs r JOIN dispatches d ON d.thread_run_id = r.id AND d.mode = 'nudge'
     WHERE r.role = ? AND r.started_at >= ? AND r.started_at < ?`,
  );
  const failed = n(
    `SELECT count(DISTINCT r.id) FROM thread_runs r
     JOIN dispatches d ON d.thread_run_id = r.id AND d.mode = 'nudge' AND d.outcome = 'missed'
     WHERE r.role = ? AND r.started_at >= ? AND r.started_at < ?`,
  );
  return {
    runs,
    nudged,
    reprompted,
    failed_after_reprompt: failed,
    nudged_per_100: per100(nudged, runs),
    reprompted_per_100: per100(reprompted, runs),
    failed_after_reprompt_per_100: per100(failed, runs),
  };
}

export function computeStats(db: Database.Database, since: number, until: number): StatsView {
  const w: [number, number] = [since, until];
  const get = <T>(sql: string, ...args: unknown[]): T => db.prepare(sql).get(...args) as T;
  const num = (sql: string, ...args: unknown[]): number =>
    (db
      .prepare(sql)
      .pluck()
      .get(...args) as number | null) ?? 0;

  const coord = roleRates(db, "coordinator", w);
  const thread = roleRates(db, "thread", w);
  const runs = coord.runs + thread.runs;

  const opEvents = `FROM events e WHERE e.origin = 'operator' AND e.created_at >= ? AND e.created_at < ?`;
  const answered = num(
    `SELECT count(*) ${opEvents} AND (e.status = 'acked'
       OR EXISTS (SELECT 1 FROM messages m WHERE m.event_id = e.id AND m.dir = 'out'))`,
    ...w,
  );
  const total = num(`SELECT count(*) ${opEvents}`, ...w);
  // First attempt: acked by the one delivery it ever had, which was not a nudge (so no re-prompt, failure or rotation).
  const first = num(
    `SELECT count(*) ${opEvents} AND e.status = 'acked'
       AND (SELECT count(*) FROM deliveries d WHERE d.event_id = e.id) = 1
       AND EXISTS (SELECT 1 FROM deliveries d WHERE d.event_id = e.id AND d.outcome = 'acked' AND d.mode <> 'nudge')`,
    ...w,
  );
  const latencies = (
    db
      .prepare(
        `SELECT coalesce((SELECT min(m.created_at) FROM messages m WHERE m.event_id = e.id AND m.dir = 'out'), e.acked_at)
                  - e.created_at AS ms ${opEvents}`,
      )
      .all(...w) as { ms: number | null }[]
  )
    .map((r) => r.ms)
    .filter((x): x is number => x !== null && x >= 0);

  const answers = num(
    `SELECT count(*) FROM events WHERE kind = 'decision_answer' AND created_at >= ? AND created_at < ?`,
    ...w,
  );
  const acted = num(
    `SELECT count(*) FROM events WHERE kind = 'decision_answer' AND status = 'acked' AND created_at >= ? AND created_at < ?`,
    ...w,
  );

  const marks = FAULT_ACTIONS.map(() => "?").join(", ");
  const faults = num(
    `SELECT count(*) FROM audit WHERE action IN (${marks}) AND at >= ? AND at < ?`,
    ...FAULT_ACTIONS,
    ...w,
  );
  const posted = num(
    `SELECT count(*) FROM audit a WHERE a.action IN (${marks}) AND a.at >= ? AND a.at < ?
       AND EXISTS (SELECT 1 FROM messages m WHERE m.dir = 'out' AND m.created_at >= a.at AND m.created_at <= a.at + ?)`,
    ...FAULT_ACTIONS,
    ...w,
    G3A_WINDOW_MS,
  );

  const rungs: Record<string, number> = {};
  for (const r of db
    .prepare(
      `SELECT substr(action, 4) AS rung, count(*) AS n FROM audit WHERE action LIKE 'wd.%' AND action <> 'wd.shell_stuck' AND at >= ? AND at < ? GROUP BY action ORDER BY action`,
    )
    .all(...w) as { rung: string; n: number }[]) {
    rungs[r.rung] = r.n;
  }
  const stalls = Object.values(rungs).reduce((a, b) => a + b, 0);
  // T11 = a resume after a stall (counted or free); T12 = the restart budget ran out (01 §3.5).
  const transitions = (row: string): number =>
    num(
      `SELECT count(*) FROM audit WHERE action = 'state.thread' AND json_extract(detail, '$.cause') LIKE ? || '%' AND at >= ? AND at < ?`,
      row,
      ...w,
    );

  const rejects = num(`SELECT count(*) FROM audit WHERE action = 'terminal_reject' AND at >= ? AND at < ?`, ...w);
  const failedOps = (code: string): number =>
    num(
      `SELECT count(*) FROM operations WHERE status = 'failed' AND instr(error, ?) > 0 AND created_at >= ? AND created_at < ?`,
      code,
      ...w,
    );
  const stale = failedOps("E_STALE_RUN");
  const notDelivered = failedOps("E_NOT_DELIVERED");
  const needsReply = failedOps("E_NEEDS_REPLY");

  const dead = num(`SELECT count(*) FROM events WHERE status = 'dead' AND created_at >= ? AND created_at < ?`, ...w);
  const usage = get<{ micros: number | null; i: number | null; o: number | null }>(
    `SELECT sum(cost_micros) AS micros, sum(input_tokens) AS i, sum(output_tokens) AS o FROM usage WHERE at >= ? AND at < ?`,
    ...w,
  );
  const usd = (usage.micros ?? 0) / 1e6;
  const threadTurns = num(
    `SELECT count(*) FROM usage u JOIN dispatches d ON d.id = u.dispatch_id JOIN thread_runs r ON r.id = d.thread_run_id
     WHERE r.role = 'thread' AND u.at >= ? AND u.at < ?`,
    ...w,
  );
  const doneMs = (
    db
      .prepare(
        `SELECT terminal_at - created_at AS ms FROM threads WHERE state = 'done' AND terminal_at >= ? AND terminal_at < ?`,
      )
      .all(...w) as { ms: number }[]
  ).map((r) => r.ms);

  return {
    window: { since, until },
    runs: { coordinator: coord.runs, thread: thread.runs },
    "M-G4a": ratio(answered, total),
    "M-G4a1": ratio(first, total),
    "M-G4b": { n: latencies.length, p50_ms: percentile(latencies, 50), p95_ms: percentile(latencies, 95) },
    "M-G4c": {
      duplicate_cards: num(
        `SELECT count(*) FROM (SELECT 1 FROM decisions WHERE created_at >= ? AND created_at < ?
           GROUP BY coalesce(thread_id, ''), question HAVING count(*) > 1)`,
        ...w,
      ),
    },
    "M-G4d": ratio(acted, answers),
    "M-G3a": ratio(posted, faults),
    "M-G3b": {
      rungs,
      stalls_per_run: runs === 0 ? null : round(stalls / runs, 3),
      restarts: transitions("T11"),
      restarts_exhausted: transitions("T12"),
    },
    "M-RC1": { coordinator: coord, thread },
    "M-DEAD": { dead, per_100_runs: per100(dead, runs) },
    "M-RC2": {
      terminal_reject: rejects,
      e_stale_run: stale,
      e_not_delivered: notDelivered,
      e_needs_reply: needsReply,
      per_100_runs: per100(rejects + stale + notDelivered + needsReply, runs),
    },
    "M-COST": {
      usd: round(usd),
      input_tokens: usage.i ?? 0,
      output_tokens: usage.o ?? 0,
      usd_per_operator_message: total === 0 ? null : round(usd / total),
      usd_per_run: runs === 0 ? null : round(usd / runs),
      cap_hits: num(`SELECT count(*) FROM audit WHERE action = 'capped_set' AND at >= ? AND at < ?`, ...w),
    },
    "M-TURN": {
      thread_turns_per_run: thread.runs === 0 ? null : round(threadTurns / thread.runs, 2),
      thread_done_wall_ms_p50: percentile(doneMs, 50),
    },
  };
}

/** `pp stats` over `project.db` opened read-only; undefined when there is no store yet. */
export function readStatsReadOnly(projectDb: string, since: number, until: number): StatsView | undefined {
  let db: Database.Database;
  try {
    db = new Database(projectDb, { readonly: true, fileMustExist: true, timeout: 1000 });
  } catch {
    return undefined;
  }
  try {
    return computeStats(db, since, until);
  } finally {
    db.close();
  }
}
