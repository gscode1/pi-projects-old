// `trace.export` (04 §3, §8.3): the merged trace as `evt trace` frames, one record each; the result counts them.

import { TraceExportParams, type TraceExportResult } from "@pp/protocol";
import { exportTrace, type TraceFilter } from "../trace/export.ts";
import { defineMethod, type MethodTable } from "../opsock/methods.ts";
import { type EnvSource, envOf } from "./env.ts";

export function traceFilter(p: {
  run_id?: string | undefined;
  thread_id?: string | undefined;
  since?: number | undefined;
}): TraceFilter {
  return {
    ...(p.run_id === undefined ? {} : { runId: p.run_id }),
    ...(p.thread_id === undefined ? {} : { threadId: p.thread_id }),
    ...(p.since === undefined ? {} : { sinceMs: p.since }),
  };
}

export function addTraceMethod(table: MethodTable, source: EnvSource): MethodTable {
  table.set(
    "trace.export",
    defineMethod({
      gate: "none",
      params: TraceExportParams,
      handle: (ctx, p): TraceExportResult => {
        const env = envOf(source);
        const records = exportTrace(ctx.deps.db, { logsDir: env.paths.logs, filter: traceFilter(p) });
        for (const r of records) ctx.emit("trace", { record: r as unknown as Record<string, never> });
        return { records: records.length };
      },
    }),
  );
  return table;
}
