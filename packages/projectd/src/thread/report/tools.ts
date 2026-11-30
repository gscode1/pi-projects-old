// A thread's report and wait tools (04 §1.2-§1.3, 01 §1.3 T8, §1.5): `report` (terminal; T-report: the operation,
// the `reports` row and `dispatches.report_id`; the outcome follows at T-run-end), `ask_coordinator` (terminal, D305:
// a `waiting` report whose summary is the question, plus the pending question the T18 card needs) and `wake_me` (a
// timer). Each is one transaction; the stream wrapper has already authorized the call, checked its schema and fenced
// it to the run in progress (01 §3.4).

import { PpError, type ToolArgs, type ToolName } from "@pp/protocol";
import { writeAudit } from "../../audit/audit.ts";
import type { Clock } from "../../clock/index.ts";
import type { EffectiveConfig } from "../../config/load.ts";
import type { ToolRun } from "../../coord/tools.ts";
import type { IdGen } from "../../ids.ts";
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

function opCall(tool: ToolName, args: Readonly<Record<string, unknown>>, threadId: string, run: ToolRun) {
  return { scope: run.scope, tool, args, actor: threadId, dispatchId: run.dispatchId, runGen: run.runGen };
}

/** T-report: the accepted `reports` row, linked as the dispatch's report (P18: the checkpoint is the last one). */
function insertReport(
  d: ReportToolsDeps,
  db: Db,
  call: ThreadToolCall,
  run: ToolRun,
  r: { kind: ToolArgs<"report">["kind"]; summary: string; next: string | null; opId: string; tool: ToolName },
): string {
  const id = d.ids();
  db.prepare(
    `INSERT INTO reports (id, dispatch_id, thread_id, kind, summary, next, accepted, op_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`,
  ).run(id, run.dispatchId, call.threadId, r.kind, r.summary, r.next, r.opId, d.clock.wallMs());
  db.prepare("UPDATE dispatches SET report_id = ? WHERE id = ? AND report_id IS NULL").run(id, run.dispatchId);
  writeAudit(db, d.clock, {
    actor: call.threadId,
    action: "report_accepted",
    subject: call.threadId,
    runGen: run.runGen,
    opId: r.opId,
    detail: { report_id: id, kind: r.kind, dispatch_id: run.dispatchId, tool: r.tool },
  });
  return id;
}

/** One report per scope (02 §2): a redelivery in the same scope (resume, nudge) ends with the stored report. */
function linkReplayed(db: Db, run: ToolRun, reportId: string): void {
  db.prepare("UPDATE dispatches SET report_id = ? WHERE id = ? AND report_id IS NULL").run(reportId, run.dispatchId);
}

/** At most `max` UTF-8 bytes, cut on a character boundary. */
function clipBytes(text: string, max: number): string {
  if (Buffer.byteLength(text, "utf8") <= max) return text;
  let out = "";
  for (const ch of text) {
    if (Buffer.byteLength(out + ch + "…", "utf8") > max) break;
    out += ch;
  }
  return `${out}…`;
}

/** T8 / T-report. `report(waiting)` with no timer or card to wait for is `E_NO_OBLIGATION`, in-run (01 §1.4). */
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
            "report(waiting) needs a timer (wake_me); to wait for the coordinator, ask_coordinator; report " +
              "checkpoint to continue",
          );
        }
        // HEAD sha and the session entry id are recorded by the resume path (M5-3); the snapshot records the
        // deliverable's HEAD at a terminal state (D67).
        const id = insertReport(d, db, call, run, {
          kind: args.kind,
          summary: args.summary,
          next: args.next ?? null,
          opId,
          tool: "report",
        });
        return { report_id: id, accepted: true as const };
      });
      if (out.replayed) linkReplayed(db, run, out.result.report_id);
      return { ...out.result, replayed: out.replayed };
    });
  };
}

/**
 * `ask_coordinator` (D305): ends the run as a `waiting` report whose summary is the question, and records the pending
 * question (an `open` ticket: the T18 card's question and options, D287's once-per-question hold). The run-end outcome
 * (O5) sends the coordinator the question and puts the thread in `waiting_coordinator`; any `thread_send` answers it.
 */
export function askCoordinatorTool(d: ReportToolsDeps): Handler {
  return (raw, call) => {
    const args = raw as ToolArgs<"ask_coordinator">;
    const run = runOf(call);
    return d.txns.tx("report", (db) => {
      const out = d.ops.runDb(db, opCall("ask_coordinator", raw, call.threadId, run), (opId) => {
        const ticket = d.ids();
        db.prepare(
          `INSERT INTO tickets (id, thread_id, question, options, status, op_id, created_at)
           VALUES (?, ?, ?, ?, 'open', ?, ?)`,
        ).run(
          ticket,
          call.threadId,
          args.question,
          args.options === undefined ? null : JSON.stringify(args.options),
          opId,
          d.clock.wallMs(),
        );
        writeAudit(db, d.clock, {
          actor: call.threadId,
          action: "ticket_opened",
          subject: call.threadId,
          runGen: run.runGen,
          opId,
          detail: { ticket_id: ticket },
        });
        const id = insertReport(d, db, call, run, {
          kind: "waiting",
          summary: clipBytes(args.question, SUMMARY_MAX_BYTES),
          next: null,
          opId,
          tool: "ask_coordinator",
        });
        return { report_id: id, accepted: true as const };
      });
      if (out.replayed) linkReplayed(db, run, out.result.report_id);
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
