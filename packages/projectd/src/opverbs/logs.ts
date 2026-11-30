// `logs.tail` (04 §3, §7.2; D197): projectd's log records, or one child's stderr, as `evt log` frames; with `follow` it
// keeps polling the file until the client goes away.

import { type LogsTailParams, type LogsTailResult } from "@pp/protocol";
import { join } from "node:path";
import { sanitize } from "../attach/sanitize.ts";
import type { Level } from "../log/logger.ts";
import { defineMethod, type MethodContext, type MethodTable } from "../opsock/methods.ts";
import { LogsTailParams as LogsTailSchema } from "@pp/protocol";
import { type EnvSource, envOf } from "./env.ts";
import { type LogQuery, readAppended, readChildLines, readLogRecords, recordsOf, sizeOf } from "./read-log.ts";

const DEFAULT_LIMIT = 100;
const POLL_MS = 200;

const sleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done);
  });

/** Streams the matching records, then (with `follow`) every new one. `emit` gets each as a JSON payload. */
export async function streamLogs(
  paths: { projectdLog: string; logs: string },
  p: LogsTailParams,
  emit: (m: string, payload: Record<string, unknown>) => void,
  signal: AbortSignal,
): Promise<LogsTailResult> {
  const limit = p.limit ?? DEFAULT_LIMIT;
  let records = 0;
  const send = (payload: Record<string, unknown>): void => {
    records++;
    emit("log", payload);
  };

  if (p.child !== undefined) {
    const file = join(paths.logs, `child-${p.child}.stderr`);
    // The offset is taken before the read, so a line written in between is shown twice at worst, never lost.
    let offset = sizeOf(file);
    for (const line of readChildLines(file, limit)) send({ line });
    if (p.follow) {
      let carry = "";
      while (!signal.aborted) {
        await sleep(POLL_MS, signal);
        const r = readAppended(file, offset, carry);
        offset = r.offset;
        carry = r.rest;
        for (const line of r.lines) send({ line: sanitize(line) });
      }
    }
    return { records };
  }

  const q: LogQuery = {
    limit,
    ...(p.since === undefined ? {} : { since: p.since }),
    ...(p.level === undefined ? {} : { level: p.level as Level }),
    ...(p.filter?.thread_id === undefined ? {} : { thread_id: p.filter.thread_id }),
    ...(p.filter?.run_id === undefined ? {} : { run_id: p.filter.run_id }),
  };
  let offset = sizeOf(paths.projectdLog);
  for (const r of readLogRecords(paths.projectdLog, q)) send({ ...r });
  if (p.follow) {
    let carry = "";
    while (!signal.aborted) {
      await sleep(POLL_MS, signal);
      const r = readAppended(paths.projectdLog, offset, carry);
      offset = r.offset;
      carry = r.rest;
      for (const rec of recordsOf(r.lines, q)) send({ ...rec });
    }
  }
  return { records };
}

export function addLogsMethod(table: MethodTable, source: EnvSource): MethodTable {
  table.set(
    "logs.tail",
    defineMethod({
      gate: "none",
      params: LogsTailSchema,
      handle: (ctx: MethodContext, p) => streamLogs(envOf(source).paths, p, ctx.emit, ctx.signal),
    }),
  );
  return table;
}
