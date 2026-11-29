// `status` (04 §3): the `StatusView` of 04 §1.3, read in one snapshot. Before `pp init` has written the `project`
// row, the project's defaults are reported (coordinator `down`, normal mode).

import type { StatusView } from "@pp/protocol";
import type { MethodDeps } from "./methods.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

export function readStatus(deps: MethodDeps): StatusView {
  const { db, clock, projectId } = deps;
  return db.transaction((): StatusView => {
    const count = (sql: string, ...args: unknown[]): number => (db.prepare(sql).get(...args) as { n: number }).n;
    const project = db
      .prepare("SELECT coord_mode, coord_state, capped, safe, fault_class FROM project WHERE id = 1")
      .get() as
      | {
          coord_mode: "normal" | "degraded";
          coord_state: StatusView["coordinator"];
          capped: number;
          safe: number;
          fault_class: string | null;
        }
      | undefined;
    const threads: Record<string, number> = {};
    for (const r of db.prepare("SELECT state, count(*) AS n FROM threads GROUP BY state ORDER BY state").all() as {
      state: string;
      n: number;
    }[]) {
      threads[r.state] = r.n;
    }
    const since = clock.wallMs() - DAY_MS;
    const cost = db
      .prepare(
        `SELECT coalesce(sum(cost_micros), 0) AS total,
                coalesce(sum(CASE WHEN pool = 'operator_reserve' THEN cost_micros END), 0) AS reserve
         FROM usage WHERE at > ?`,
      )
      .get(since) as { total: number; reserve: number };
    const mode: StatusView["mode"] = {
      coord_mode: project?.coord_mode ?? "normal",
      capped: project?.capped === 1,
      safe: project?.safe === 1,
    };
    if (project?.fault_class != null) mode.fault_class = project.fault_class;
    return {
      project_id: projectId,
      mode,
      coordinator: project?.coord_state ?? "down",
      threads,
      open_cards: count("SELECT count(*) AS n FROM decisions WHERE status = 'open'"),
      unseen: count("SELECT count(*) AS n FROM messages WHERE dir = 'out' AND seen_at IS NULL"),
      cost_24h_usd: cost.total / 1e6,
      reserve_24h_usd: cost.reserve / 1e6,
      push_failing:
        count(
          `SELECT count(*) AS n FROM outbox
           WHERE status = 'dead' OR (status = 'pending' AND last_error IS NOT NULL)`,
        ) > 0,
      uncertain_ops: count("SELECT count(*) AS n FROM operations WHERE status = 'uncertain'"),
      unkillable_runs: count("SELECT count(*) AS n FROM thread_runs WHERE proc_status = 'unkillable'"),
    };
  })();
}
