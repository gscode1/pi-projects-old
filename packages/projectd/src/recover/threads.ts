// Startup recovery for thread runs (02 §4 steps 4, 5 and 9; D152). The coordinator's part is `coord/recover.ts`. A thread
// run the previous projectd left open still holds its slot, so nothing is admitted until each one is reaped and ended
// here. Per run: reap by identity (`reapRun`), then one transaction closes it: the open dispatch is `interrupted` and
// its unacked events are `queued` again with no `attempts + 1` (D61), the shell rows get their outcome, the run
// `ended` (slot freed) and the thread goes back to `ready` for a respawn with `--session` (never counted, P10). An
// unconfirmed reap keeps the run `ending` and `unkillable` (slot held, one notice, D40).

import { writeAudit } from "../audit/audit.ts";
import type { Clock } from "../clock/index.ts";
import type { ChildHost, OrphanChild } from "../host/types.ts";
import type { IdGen } from "../ids.ts";
import { settleDispatch } from "../inbox/settle.ts";
import { postOperator } from "../inbox/posts.ts";
import type { Db } from "../store/db.ts";
import type { Txns } from "../store/txn.ts";
import { getThread, setRunState, transitionThread } from "../thread/state.ts";
import { loadGroups, type ReapVerdict, reapRun, type RunRecord, type ShellVerdict } from "./reap.ts";

export interface RecoverThreadsDeps {
  db: Db;
  txns: Txns;
  clock: Clock;
  ids: IdGen;
  host: ChildHost;
  /** `stop.term_grace`, `stop.unkillable_after`. */
  graceMs: number;
  confirmMs: number;
  /** `events.dead_after_attempts`; a restart never counts an attempt, so it only parameterises the settle. */
  deadAfterAttempts: number;
  /** `<state dir>/agents`, for the best-effort orphan scan of a `spawning` row (Linux). */
  agentsDir: string;
  push?: () => boolean;
  onOutbound?: () => void;
  /** Called with each run id once its recovery transaction has committed (tests, the log). */
  onRun?: (runId: string, outcome: RunOutcome) => void;
}

export interface RunOutcome {
  threadId: string;
  verdict: ReapVerdict;
  /** The thread went back to `ready` for a resume (false: a terminal or waiting state kept its decision). */
  resumed: boolean;
}

export interface ThreadRecovery {
  /** Runs ended and their thread resumed. */
  resumed: number;
  /** Runs that stay `ending` with their slot held. */
  unkillable: number;
  /** Rows that could not be verified: the run ended, nothing was signalled, one notice. */
  stale: number;
  /** Shell groups left alone because their identity could not be proven. */
  staleGroups: number;
}

interface OpenRun extends RunRecord {
  thread_id: string;
  run_state: string;
  proc_status: string;
  pending_action: string | null;
}

const SHELL_PROC: Record<ShellVerdict, string> = {
  reaped: "reaped",
  exited: "exited",
  stale: "stale",
  unkillable: "unkillable",
};

function procStatus(v: ReapVerdict): string {
  return v === "reaped" ? "reaped" : v === "never_started" ? "never_started" : v;
}

/** Thread runs with `run_state <> 'ended'`, oldest first. A run already `unkillable` is retried like any other. */
export async function recoverThreadRuns(d: RecoverThreadsDeps): Promise<ThreadRecovery> {
  const open = d.db
    .prepare(
      `SELECT id, thread_id, run_state, proc_status, pending_action, pid, pgid, pid_start, os_boot_id, containment
       FROM thread_runs WHERE role = 'thread' AND run_state <> 'ended' ORDER BY started_at, id`,
    )
    .all() as OpenRun[];
  const summary: ThreadRecovery = { resumed: 0, unkillable: 0, stale: 0, staleGroups: 0 };
  if (open.length === 0) return summary;
  const orphans = open.some((r) => r.pid === null) ? await scanOrphans(d) : new Map<string, OrphanChild>();
  for (const r of open) {
    const { shells, scope } = loadGroups(d.db, r.id);
    const reap = await reapRun(d.host, r, shells, scope, {
      graceMs: d.graceMs,
      confirmMs: d.confirmMs,
      orphan: orphans.get(r.id),
      wasUnkillable: r.proc_status === "unkillable",
    });
    const outcome = d.txns.tx("reap", (db) => closeRun(d, db, r, reap.verdict, reap.shells, reap.survivors));
    if (reap.verdict === "unkillable") summary.unkillable++;
    else {
      summary.stale += reap.verdict === "stale" ? 1 : 0;
      summary.resumed += outcome.resumed ? 1 : 0;
    }
    summary.staleGroups += [...reap.shells.values()].filter((v) => v === "stale").length;
    d.onRun?.(r.id, outcome);
  }
  return summary;
}

async function scanOrphans(d: RecoverThreadsDeps): Promise<Map<string, OrphanChild>> {
  const found = await d.host.scanOrphans(d.agentsDir);
  return new Map(found.map((o) => [o.runId, o]));
}

/** One transaction per run (02 §3 "Each confirmation is its own transaction"). */
function closeRun(
  d: RecoverThreadsDeps,
  db: Db,
  r: OpenRun,
  verdict: ReapVerdict,
  shells: Map<number, ShellVerdict>,
  survivors: number[],
): RunOutcome {
  const { clock } = d;
  const now = clock.wallMs();
  const thread = getThread(db, r.thread_id);
  const ctx = { db, clock, ids: d.ids, ...(d.push === undefined ? {} : { push: d.push() }) };
  const post = { ...ctx, ...(d.onOutbound === undefined ? {} : { onOutbound: d.onOutbound }) };

  for (const [rowId, v] of shells) {
    db.prepare("UPDATE child_pgids SET status = ?, ended_at = ? WHERE id = ? AND status = 'alive'").run(
      SHELL_PROC[v],
      v === "unkillable" ? null : now,
      rowId,
    );
    if (v === "stale") {
      writeAudit(db, clock, { actor: "projectd", action: "stale_pgid", subject: r.id, detail: { row: rowId } });
    }
  }
  if (verdict === "unkillable") {
    // D40: the run stays `ending`, so the slot is held, until `pp run forget` (M6) or a later startup reaps it.
    db.prepare("UPDATE thread_runs SET proc_status = 'unkillable', end_cause = 'projectd_restart' WHERE id = ?").run(
      r.id,
    );
    setRunState(db, clock, r.id, null, "ending", "unkillable");
    db.prepare(
      "UPDATE child_pgids SET status = 'unkillable' WHERE thread_run_id = ? AND kind = 'cgroup' AND status = 'alive'",
    ).run(r.id);
    writeAudit(db, clock, {
      actor: "projectd",
      action: "unkillable",
      subject: r.id,
      detail: { thread: r.thread_id, survivors },
    });
    // One notice per run (D40): a later startup that finds it still `unkillable` stays quiet.
    if (r.proc_status !== "unkillable") {
      postOperator(post, {
        kind: "notice",
        text:
          `t${thread?.seq ?? "?"}'s process (pgid ${r.pgid ?? "?"}) survived SIGKILL; its slot stays held. ` +
          `See \`pp doctor\`; \`pp run forget ${r.id}\` releases the slot once you have checked.`,
      });
    }
    return { threadId: r.thread_id, verdict, resumed: false };
  }

  // 02 §4 step 5: open dispatches and deliveries `interrupted`, their events `queued` without `attempts + 1` (D61).
  const dispatches = db
    .prepare("SELECT id FROM dispatches WHERE thread_run_id = ? AND settled_at IS NULL ORDER BY started_at, id")
    .all(r.id) as { id: string }[];
  for (const x of dispatches)
    settleDispatch(ctx, { dispatchId: x.id, cause: "restart", deadAfterAttempts: d.deadAfterAttempts });
  db.prepare(
    "UPDATE thread_runs SET proc_status = ?, pending_action = NULL, end_cause = 'projectd_restart', ended_at = ? WHERE id = ?",
  ).run(procStatus(verdict), now, r.id);
  if (r.pending_action !== null) {
    writeAudit(db, clock, {
      actor: "projectd",
      action: "action_done",
      subject: r.thread_id,
      detail: { action: r.pending_action, recovered: true },
    });
  }
  setRunState(db, clock, r.id, null, "ended", `projectd_restart:${verdict}`);
  db.prepare(
    "UPDATE child_pgids SET status = 'reaped', ended_at = ? WHERE thread_run_id = ? AND kind = 'cgroup' AND status = 'alive'",
  ).run(now, r.id);

  let resumed = false;
  if (thread !== undefined && (thread.state === "running" || thread.state === "stalled")) {
    // Step 9: an interrupted run resumes ahead of new starts (`ready` is admitted before `queued`, T2). A `stop_run`
    // that was waiting for its successor is applied as a plain resume (D152): the stop already settled its dispatch.
    if (thread.state === "running") {
      transitionThread(db, clock, { threadId: thread.id, row: "T10", to: "stalled", cause: "projectd_restart" });
    }
    transitionThread(db, clock, { threadId: thread.id, row: "T13", to: "ready", cause: "projectd_restart" });
    resumed = true;
  }
  return { threadId: r.thread_id, verdict, resumed };
}

/** After a failed admission the thread waits this long before the next try. */
export const STRANDED_RETRY_MS = 5_000;
/** The operator hears of a thread that cannot start once per this window, not on every retry. */
export const STRANDED_NOTICE_MS = 10 * 60_000;

/**
 * An admission whose transaction committed but whose caller then failed (a full disk while the agent or session dir was
 * made, FS-16) leaves a `launching` run with no process and no actor: it would hold its slot until the next restart.
 * This ends it as `never_started`, puts the thread back to `ready` a little later and says so once. A run that an
 * actor already owns, or that has moved on, is left alone.
 */
export function releaseStrandedLaunch(
  d: Pick<RecoverThreadsDeps, "db" | "txns" | "clock" | "ids" | "push" | "onOutbound">,
  runId: string,
  why: string,
): boolean {
  return d.txns.tx("admit", (db) => {
    const r = db
      .prepare(
        "SELECT thread_id FROM thread_runs WHERE id = ? AND run_state = 'launching' AND proc_status = 'spawning'",
      )
      .get(runId) as { thread_id: string } | undefined;
    if (r === undefined) return false;
    const { clock } = d;
    db.prepare(
      `UPDATE thread_runs SET run_state = 'ended', proc_status = 'never_started', end_cause = 'spawn_failed', ended_at = ?
       WHERE id = ?`,
    ).run(clock.wallMs(), runId);
    setRunState(db, clock, runId, null, "ended", "spawn_failed");
    const t = getThread(db, r.thread_id);
    if (t?.state === "running") {
      transitionThread(db, clock, {
        threadId: r.thread_id,
        row: "T4",
        to: "ready",
        cause: "spawn_failed",
        readyAt: clock.wallMs() + STRANDED_RETRY_MS,
      });
    }
    const recent = db
      .prepare("SELECT 1 FROM audit WHERE action = 'launch_stranded' AND subject = ? AND at > ?")
      .get(r.thread_id, clock.wallMs() - STRANDED_NOTICE_MS);
    writeAudit(db, clock, {
      actor: "projectd",
      action: "launch_stranded",
      subject: r.thread_id,
      detail: { why: why.slice(0, 200) },
    });
    if (recent === undefined) {
      postOperator(
        {
          db,
          clock,
          ids: d.ids,
          ...(d.push === undefined ? {} : { push: d.push() }),
          ...(d.onOutbound === undefined ? {} : { onOutbound: d.onOutbound }),
        },
        {
          kind: "notice",
          text: `t${t?.seq ?? "?"} could not start (${why.slice(0, 200)}); projectd tries again shortly.`,
        },
      );
    }
    return true;
  });
}
