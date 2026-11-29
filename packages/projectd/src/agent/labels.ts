// projectd's side of the package hook frames (04 §2, 03 §2.2): `run_label` and `compaction_blocked` become audit rows
// with the run id as subject (02 §12, R-E11). The first `fetch_to_shell` of a thread also posts to the operator
// (D74); later ones are audit only. Labels are child text: only a plain host name reaches the operator post.
// The K5 rotation on `compaction_blocked` is the coordinator lifecycle's (M3-7, `compaction.ts`).

import { CompactionBlockedPayload, type Payload, RunLabelPayload } from "@pp/protocol";
import { Value } from "typebox/value";
import { writeAudit } from "../audit/audit.ts";
import type { Clock } from "../clock/index.ts";
import type { Db } from "../store/db.ts";

export interface LabelRun {
  /** `thread_runs.id`, the audit subject. */
  runId: string;
  runGen: number;
  /** Threads only: the thread id and its `t<n>` sequence number. */
  thread?: { id: string; seq: number };
}

export interface LabelDeps {
  db: Db;
  clock: Clock;
  /**
   * Writes one operator notice (`messages(dir='out')` + push, 01 §5) inside the current transaction; the caller binds
   * it to `postOperator` (inbox/posts.ts) with kind `notice`.
   */
  post(text: string): void;
}

/** RFC 1123 host names and bracketed IPv6 literals; anything else is not shown to the operator. */
const PLAIN_HOST =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*|\[[0-9a-f:.]+\])$/;

export function plainHost(host: string | undefined): string | undefined {
  return host !== undefined && host.length <= 253 && PLAIN_HOST.test(host) ? host : undefined;
}

/**
 * Records one child → projectd label frame in its own transaction. Returns `false` for a frame that is not a label
 * or whose payload is invalid (the caller logs it; labels are never authority, 01 §4).
 */
export function recordLabel(deps: LabelDeps, run: LabelRun, m: string, p: Payload): boolean {
  const { db, clock } = deps;
  // 02 §7 actor: the child's owner.
  const actor = run.thread?.id ?? "coordinator";
  if (m === "compaction_blocked") {
    if (!Value.Check(CompactionBlockedPayload, p)) return false;
    writeAudit(db, clock, {
      actor,
      action: "compaction_blocked",
      subject: run.runId,
      runGen: run.runGen,
      detail: { reason: p.reason.slice(0, 32) },
    });
    return true;
  }
  if (m !== "run_label" || !Value.Check(RunLabelPayload, p)) return false;
  db.transaction(() => {
    if (p.kind !== "fetch_to_shell") {
      writeAudit(db, clock, {
        actor,
        action: p.kind,
        subject: run.runId,
        runGen: run.runGen,
        ...(p.tool_call_id === undefined ? {} : { detail: { tool_call_id: p.tool_call_id } }),
      });
      return;
    }
    const host = plainHost(p.host);
    const first =
      run.thread !== undefined &&
      db
        .prepare(
          `SELECT 1 FROM audit a JOIN thread_runs r ON r.id = a.subject
           WHERE a.action = 'fetch_to_shell' AND r.thread_id = ? LIMIT 1`,
        )
        .get(run.thread.id) === undefined;
    writeAudit(db, clock, {
      actor,
      action: "fetch_to_shell",
      subject: run.runId,
      runGen: run.runGen,
      detail: {
        ...(p.tool_call_id === undefined ? {} : { tool_call_id: p.tool_call_id }),
        command_hash: p.command_hash ?? null,
        host: host ?? null,
      },
    });
    if (first && run.thread !== undefined) {
      deps.post(`t${run.thread.seq} tried to pipe a download into a shell: ${host ?? "an unknown host"}`);
    }
  })();
  return true;
}
