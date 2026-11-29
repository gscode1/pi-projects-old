// The completed-call list of a resume prompt (01 §3.5, ADR 0001 S9): built from projectd's own RPC log, never from the
// session file (pi emits a tool's events before it appends the result, so after a kill the file can lag by one call).
// A resume lists what ran since the last accepted report and names a call killed mid-execution as interrupted.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { completedToolCalls, parseRpcLog, type RpcLogLine } from "../rpc/events.ts";
import type { Db } from "../store/db.ts";

export interface ResumeCall {
  toolCallId: string;
  toolName: string;
  isError: boolean;
}

export interface ResumeCalls {
  completed: ResumeCall[];
  /** Started and never ended: they may or may not have taken effect. */
  interrupted: { toolCallId: string; toolName: string }[];
}

/** The role tool whose successful end is the checkpoint boundary (a rejected report ends with an error result). */
const REPORT_TOOL = "report";

function lastAcceptedReportSeq(log: readonly RpcLogLine[]): number {
  let at = -1;
  const names = new Map<string, string>();
  for (const l of log) {
    if (l.dir !== "in" || l.toolCallId === undefined) continue;
    if (l.type === "tool_execution_start") names.set(l.toolCallId, l.toolName ?? "");
    if (
      l.type === "tool_execution_end" &&
      (l.toolName ?? names.get(l.toolCallId)) === REPORT_TOOL &&
      l.isError !== true
    ) {
      at = l.seq;
    }
  }
  return at;
}

function interruptedOf(log: readonly RpcLogLine[], afterSeq: number): ResumeCalls["interrupted"] {
  const open = new Map<string, string>();
  for (const l of log) {
    if (l.seq <= afterSeq || l.dir !== "in" || l.toolCallId === undefined) continue;
    if (l.type === "tool_execution_start") open.set(l.toolCallId, l.toolName ?? "");
    if (l.type === "tool_execution_end") open.delete(l.toolCallId);
  }
  return [...open].map(([toolCallId, toolName]) => ({ toolCallId, toolName }));
}

/**
 * The calls of the thread since its last accepted report, oldest first. `runIds` are the thread's child runs, newest
 * first; the walk goes back through earlier children until one holds an accepted report (that report is the
 * checkpoint). A missing log (no file) contributes nothing.
 */
export function callsSinceCheckpoint(logsDir: string, runIds: readonly string[]): ResumeCalls {
  const completed: ResumeCall[][] = [];
  const interrupted: ResumeCalls["interrupted"][] = [];
  for (const id of runIds) {
    const path = join(logsDir, `rpc-${id}.jsonl`);
    if (!existsSync(path)) continue;
    const log = parseRpcLog(readFileSync(path, "utf8"));
    const checkpoint = lastAcceptedReportSeq(log);
    completed.unshift(completedToolCalls(log, checkpoint).completed);
    interrupted.unshift(interruptedOf(log, checkpoint));
    if (checkpoint >= 0) break;
  }
  return { completed: completed.flat(), interrupted: interrupted.flat() };
}

/** The thread's child runs, newest first. */
export function threadRunIds(db: Db, threadId: string): string[] {
  return (
    db.prepare("SELECT id FROM thread_runs WHERE thread_id = ? ORDER BY started_at DESC, id DESC").all(threadId) as {
      id: string;
    }[]
  ).map((r) => r.id);
}

/** A resume prompt lists at most this many completed calls (the newest); the rest is a count. */
export const MAX_LISTED_CALLS = 40;

/** The prompt lines of a resume: what is done, what was cut off. Empty when nothing ran. */
export function renderResumeCalls(c: ResumeCalls): string[] {
  const lines: string[] = [];
  if (c.completed.length > 0) {
    const shown = c.completed.slice(-MAX_LISTED_CALLS);
    const more = c.completed.length - shown.length;
    const items = shown.map(
      (x) => `${x.toolName === "" ? "tool" : x.toolName} ${x.toolCallId}${x.isError ? " (failed)" : ""}`,
    );
    lines.push(
      `Completed since your last checkpoint (their effects stand, do not repeat them)${more > 0 ? `, ${more} earlier not listed` : ""}: ${items.join("; ")}.`,
    );
  }
  if (c.interrupted.length > 0) {
    const items = c.interrupted.map((x) => `${x.toolName === "" ? "tool" : x.toolName} ${x.toolCallId}`);
    lines.push(
      `Interrupted mid-call (it may or may not have taken effect; check before you repeat it): ${items.join("; ")}.`,
    );
  }
  return lines;
}
