// A thread's report and wait tools (04 §1.2-§1.3, 01 §1.3 T8, §1.5): `report` (terminal; T-report: the operation,
// the `reports` row and `dispatches.report_id`; the outcome follows at T-run-end), `ask_coordinator` (a ticket and a
// flushing digest hint) and `wake_me` (a timer). Each is one transaction; the stream wrapper has already authorized
// the call, checked its schema and fenced it to the run in progress (01 §3.4).

import { PpError, type ToolArgs, type ToolName } from "@pp/protocol";
import { writeAudit } from "../../audit/audit.ts";
import type { Clock } from "../../clock/index.ts";
import type { EffectiveConfig } from "../../config/load.ts";
import type { ToolRun } from "../../coord/tools.ts";
import type { IdGen } from "../../ids.ts";
import { addHint } from "../../inbox/digest.ts";
import type { InboxContext } from "../../inbox/events.ts";
import type { Operations } from "../../ops/operations.ts";
import type { Db } from "../../store/db.ts";
import type { Txns } from "../../store/txn.ts";
import { type TimerOwner, wakeMe } from "../../timers/wake.ts";
import type { ThreadToolCall } from "../tools.ts";
import { hasLiveObligation, obligationCounts } from "./obligations.ts";

export interface ReportToolsDeps {
  txns: Txns;
  clock: Clock;
  ids: IdGen;
  ops: Operations;
  config: EffectiveConfig;
  onOutbound?: () => void;
}

/** `report.summary` ≤ 1024 bytes (04 §1.1: a byte limit the schema cannot express, checked before the transaction). */
export const SUMMARY_MAX_BYTES = 1024;

type Handler = (args: Readonly<Record<string, unknown>>, call: ThreadToolCall) => unknown;

function runOf(call: ThreadToolCall): ToolRun {
  if (call.run === undefined) throw new PpError("E_STALE_RUN", `${call.threadId} has no run in progress`);
  return call.run;
}

function ctxOf(d: ReportToolsDeps, db: Db): InboxContext {
  return {
    db,
    clock: d.clock,
    ids: d.ids,
    push: d.config.boolean("channels.ntfy.enabled"),
    ...(d.onOutbound === undefined ? {} : { onOutbound: d.onOutbound }),
  };
}

function opCall(tool: ToolName, args: Readonly<Record<string, unknown>>, threadId: string, run: ToolRun) {
  return { scope: run.scope, tool, args, actor: threadId, dispatchId: run.dispatchId, runGen: run.runGen };
}

/** T8 / T-report. `report(waiting)` with no open or satisfied obligation is `E_NO_OBLIGATION`, in-run (01 §1.4). */
export function reportTool(d: ReportToolsDeps): Handler {
  return (raw, call) => {
    const args = raw as ToolArgs<"report">;
    const run = runOf(call);
    const bytes = Buffer.byteLength(args.summary, "utf8");
    if (bytes > SUMMARY_MAX_BYTES) {
      throw new PpError("E_TOO_LARGE", `summary is ${bytes} bytes; at most ${SUMMARY_MAX_BYTES}`, {
        max_bytes: SUMMARY_MAX_BYTES,
      });
    }
    return d.txns.tx("report", (db) => {
      const out = d.ops.runDb(db, opCall("report", raw, call.threadId, run), (opId) => {
        if (args.kind === "waiting" && !hasLiveObligation(obligationCounts(db, call.threadId))) {
          throw new PpError(
            "E_NO_OBLIGATION",
            "report(waiting) needs an open ticket (ask_coordinator) or timer (wake_me); report checkpoint to continue",
          );
        }
        const id = d.ids();
        // The checkpoint is the last accepted row (P18). HEAD sha and the session entry id are recorded by the
        // resume path (M5-3); the snapshot records the deliverable's HEAD at a terminal state (D67).
        db.prepare(
          `INSERT INTO reports (id, dispatch_id, thread_id, kind, summary, next, accepted, op_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        ).run(id, run.dispatchId, call.threadId, args.kind, args.summary, args.next ?? null, opId, d.clock.wallMs());
        db.prepare("UPDATE dispatches SET report_id = ? WHERE id = ? AND report_id IS NULL").run(id, run.dispatchId);
        writeAudit(db, d.clock, {
          actor: call.threadId,
          action: "report_accepted",
          subject: call.threadId,
          runGen: run.runGen,
          opId,
          detail: { report_id: id, kind: args.kind, dispatch_id: run.dispatchId },
        });
        return { report_id: id, accepted: true as const };
      });
      if (out.replayed) {
        // One report per scope (02 §2): a redelivery in the same scope (resume, nudge) gets the stored report, and
        // the run in progress ends with it.
        db.prepare("UPDATE dispatches SET report_id = ? WHERE id = ? AND report_id IS NULL").run(
          out.result.report_id,
          run.dispatchId,
        );
      }
      return { ...out.result, replayed: out.replayed };
    });
  };
}

/** `ask_coordinator`: an `open` ticket and a digest hint that flushes at once (01 §5.3). */
export function askCoordinatorTool(d: ReportToolsDeps): Handler {
  return (raw, call) => {
    const args = raw as ToolArgs<"ask_coordinator">;
    const run = runOf(call);
    return d.txns.tx("tool_call", (db) => {
      const out = d.ops.runDb(db, opCall("ask_coordinator", raw, call.threadId, run), (opId) => {
        const id = d.ids();
        const now = d.clock.wallMs();
        db.prepare(
          `INSERT INTO tickets (id, thread_id, question, options, status, op_id, created_at)
           VALUES (?, ?, ?, ?, 'open', ?, ?)`,
        ).run(
          id,
          call.threadId,
          args.question,
          args.options === undefined ? null : JSON.stringify(args.options),
          opId,
          now,
        );
        const options =
          args.options === undefined ? "" : ` Options: ${args.options.map((o) => JSON.stringify(o)).join(", ")}.`;
        addHint(
          ctxOf(d, db),
          {
            origin: "thread",
            threadId: call.threadId,
            text:
              `${call.threadId} asks (ticket ${id}): ${JSON.stringify(args.question)}.${options} ` +
              `Answer with thread_send(thread_id="${call.threadId}", ticket_id="${id}", text=…).`,
            flush: "ask_coordinator",
            data: {
              ticket_id: id,
              question: args.question,
              ...(args.options === undefined ? {} : { options: args.options }),
              ...(args.context === undefined ? {} : { context: args.context }),
            },
          },
          { windowMs: d.config.durationMs("digest.window"), maxHints: d.config.number("digest.max_hints") },
        );
        writeAudit(db, d.clock, {
          actor: call.threadId,
          action: "ticket_opened",
          subject: call.threadId,
          runGen: run.runGen,
          opId,
          detail: { ticket_id: id },
        });
        return { ticket_id: id };
      });
      return { ...out.result, replayed: out.replayed };
    });
  };
}

/** The thread handlers of this module, keyed by tool name (registered by `threadToolHandlers`). */
export function reportThreadHandlers(d: ReportToolsDeps): [ToolName, Handler][] {
  return [
    ["report", reportTool(d)],
    ["ask_coordinator", askCoordinatorTool(d)],
    ["wake_me", (args, call) => wakeMe(d, call.threadId as TimerOwner, runOf(call), args as ToolArgs<"wake_me">)],
  ];
}
