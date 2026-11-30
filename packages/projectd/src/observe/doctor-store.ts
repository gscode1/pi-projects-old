// What `pp doctor` reads from `project.db` (04 §5, ro): one read-only pass that never writes, migrates or takes the
// instance lock. The checks themselves are pure functions over this snapshot in `pp` (`doctor/checks.ts`), so each
// is tested with a fixture, not a daemon.

import Database from "better-sqlite3";
import { PROJECT_MIGRATIONS } from "../store/migrations.ts";

export interface DoctorStore {
  /** `quick_check` verdict: `ok`, else pi's first complaint. */
  integrity: string;
  userVersion: number;
  /** The newest schema this build knows (`PROJECT_MIGRATIONS`). */
  latestVersion: number;
  /** `meta.pkg_version` and the newest boot's, for the version skew check. */
  metaPkgVersion: string | null;
  lastBoot: {
    pid: number;
    pidStart: number;
    pkgVersion: string;
    startedAt: number;
    endedAt: number | null;
    clean: boolean;
  } | null;
  uncertainOps: number;
  outbox: { pending: number; oldestDueAt: number | null; dead: number; uncertain: number };
  /** `thread_runs.proc_status` and `containment` (03 §4). `pgidOnlyRecent`: runs since `now - 7 d`. */
  runs: { stale: number; unkillable: number; pgidOnlyRecent: number };
  /** `child_pgids`: `leaked` = still `alive` for a run that has ended. */
  pgids: { stale: number; unkillable: number; leaked: number };
  workspaces: { orphaned: { threadId: string; path: string }[]; live: { threadId: string; path: string }[] };
  instructions: { pinned: string | null; pending: string | null };
}

const PGID_ONLY_WINDOW_MS = 7 * 24 * 3_600_000;

/** undefined when there is no store file or it cannot be opened read-only (a corrupt file is `integrity`). */
export function readDoctorStore(projectDb: string, now: number): DoctorStore | undefined {
  let db: Database.Database;
  try {
    db = new Database(projectDb, { readonly: true, fileMustExist: true, timeout: 1000 });
  } catch {
    return undefined;
  }
  try {
    const verdict = String(db.pragma("quick_check", { simple: true }));
    const userVersion = Number(db.pragma("user_version", { simple: true }));
    const latestVersion = PROJECT_MIGRATIONS.reduce((v, m) => Math.max(v, m.version), 0);
    const base = { integrity: verdict, userVersion, latestVersion };
    // A store from another schema (or a corrupt one) cannot be queried safely: the integrity checks report it.
    if (verdict !== "ok" || userVersion !== latestVersion) return { ...base, ...empty() };
    const one = <T>(sql: string, ...args: unknown[]): T => db.prepare(sql).get(...args) as T;
    const count = (sql: string, ...args: unknown[]): number => one<{ n: number }>(sql, ...args).n;
    const meta = (k: string): string | null =>
      one<{ v: string } | undefined>("SELECT v FROM meta WHERE k = ?", k)?.v ?? null;
    const boot = one<
      | {
          pid: number;
          pid_start: number;
          pkg_version: string;
          started_at: number;
          ended_at: number | null;
          clean: number;
        }
      | undefined
    >("SELECT pid, pid_start, pkg_version, started_at, ended_at, clean FROM daemon_boots ORDER BY id DESC LIMIT 1");
    const outbox = one<{ pending: number; oldest: number | null; dead: number; uncertain: number }>(
      `SELECT sum(status = 'pending') AS pending, min(CASE WHEN status = 'pending' THEN next_attempt_at END) AS oldest,
              sum(status = 'dead') AS dead, sum(status = 'uncertain') AS uncertain FROM outbox`,
    );
    const ws = db
      .prepare(
        "SELECT thread_id, path, status FROM workspaces WHERE kind = 'worktree' AND status IN ('orphaned','active','kept')",
      )
      .all() as { thread_id: string; path: string; status: string }[];
    return {
      ...base,
      metaPkgVersion: meta("pkg_version"),
      lastBoot:
        boot === undefined
          ? null
          : {
              pid: boot.pid,
              pidStart: boot.pid_start,
              pkgVersion: boot.pkg_version,
              startedAt: boot.started_at,
              endedAt: boot.ended_at,
              clean: boot.clean === 1,
            },
      uncertainOps: count("SELECT count(*) AS n FROM operations WHERE status = 'uncertain'"),
      outbox: {
        pending: outbox.pending ?? 0,
        oldestDueAt: outbox.oldest,
        dead: outbox.dead ?? 0,
        uncertain: outbox.uncertain ?? 0,
      },
      runs: {
        stale: count("SELECT count(*) AS n FROM thread_runs WHERE proc_status = 'stale'"),
        unkillable: count("SELECT count(*) AS n FROM thread_runs WHERE proc_status = 'unkillable'"),
        pgidOnlyRecent: count(
          "SELECT count(*) AS n FROM thread_runs WHERE containment = 'pgid_only' AND started_at >= ?",
          now - PGID_ONLY_WINDOW_MS,
        ),
      },
      pgids: {
        stale: count("SELECT count(*) AS n FROM child_pgids WHERE status = 'stale'"),
        unkillable: count("SELECT count(*) AS n FROM child_pgids WHERE status = 'unkillable'"),
        leaked: count(
          `SELECT count(*) AS n FROM child_pgids g JOIN thread_runs r ON r.id = g.thread_run_id
           WHERE g.status = 'alive' AND r.run_state = 'ended'`,
        ),
      },
      workspaces: {
        orphaned: ws.filter((w) => w.status === "orphaned").map((w) => ({ threadId: w.thread_id, path: w.path })),
        live: ws.filter((w) => w.status !== "orphaned").map((w) => ({ threadId: w.thread_id, path: w.path })),
      },
      instructions: { pinned: meta("instructions:pinned"), pending: meta("instructions:pending") },
    };
  } finally {
    db.close();
  }
}

function empty(): Omit<DoctorStore, "integrity" | "userVersion" | "latestVersion"> {
  return {
    metaPkgVersion: null,
    lastBoot: null,
    uncertainOps: 0,
    outbox: { pending: 0, oldestDueAt: null, dead: 0, uncertain: 0 },
    runs: { stale: 0, unkillable: 0, pgidOnlyRecent: 0 },
    pgids: { stale: 0, unkillable: 0, leaked: 0 },
    workspaces: { orphaned: [], live: [] },
    instructions: { pinned: null, pending: null },
  };
}
