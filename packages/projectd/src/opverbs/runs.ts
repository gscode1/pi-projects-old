// `run.forget` (04 §3, §5; D40, D194): releases the slot of a run that survived SIGKILL. Only `run_state=ending` with
// `proc_status=unkillable` qualifies. One transaction: `run_state='ended'` and an audit row. The `child_pgids` rows stay
// `unkillable` for `pp doctor`. The CLI asks for confirmation first (D32 as reversed).

import { PpError, RunForgetParams, type RunForgetResult } from "@pp/protocol";
import { writeAudit } from "../audit/audit.ts";
import { defineMethod, type MethodTable } from "../opsock/methods.ts";
import { type EnvSource, envOf } from "./env.ts";

export function addRunMethods(table: MethodTable, source: EnvSource): MethodTable {
  table.set(
    "run.forget",
    defineMethod({
      gate: "ancestry",
      params: RunForgetParams,
      handle: (_ctx, p): RunForgetResult => {
        const env = envOf(source);
        let threadId: string | undefined;
        env.txns.tx("tool_call", (db) => {
          const run = db
            .prepare("SELECT role, thread_id, run_state, proc_status FROM thread_runs WHERE id = ?")
            .get(p.run_id) as
            { role: string; thread_id: string | null; run_state: string; proc_status: string } | undefined;
          if (run === undefined) throw new PpError("E_NOT_FOUND", `no run ${p.run_id}`);
          if (run.run_state !== "ending" || run.proc_status !== "unkillable") {
            throw new PpError(
              "E_STATE",
              `run ${p.run_id} is ${run.run_state}/${run.proc_status}; only an ending, unkillable run can be forgotten`,
              { run_state: run.run_state, proc_status: run.proc_status },
            );
          }
          threadId = run.thread_id ?? undefined;
          if (p.dry_run === true) return;
          const now = env.clock.wallMs();
          const changed = db
            .prepare(
              `UPDATE thread_runs SET run_state = 'ended', ended_at = coalesce(ended_at, ?)
               WHERE id = ? AND run_state = 'ending' AND proc_status = 'unkillable'`,
            )
            .run(now, p.run_id).changes;
          if (changed !== 1) throw new PpError("E_STATE", `run ${p.run_id} changed while it was forgotten`);
          writeAudit(db, env.clock, {
            actor: "operator",
            origin: "operator",
            action: "run_forget",
            subject: p.run_id,
            detail: { reason: p.reason, role: run.role, thread_id: run.thread_id },
          });
        });
        const who = threadId === undefined ? {} : { thread_id: threadId };
        if (p.dry_run === true) return { run_id: p.run_id, run_state: "ending", ...who, dry_run: true };
        // The slot is free: a queued thread may be admitted now instead of at the next tick.
        env.onReady?.();
        env.threads()?.kick();
        return { run_id: p.run_id, run_state: "ended", ...who };
      },
    }),
  );
  return table;
}
