// The read-only fallbacks of `pp threads` and `pp trace export` when projectd is not running (04 §5 "(ro)"): the same
// views from `project.db` opened read-only. They never write, migrate or take the instance lock.

import Database from "better-sqlite3";
import type { ThreadsListParams, ThreadsListResult } from "@pp/protocol";
import { exportTrace } from "../trace/export.ts";
import type { TraceRecord } from "../trace/schema.ts";
import { threadsList } from "./threads.ts";
import { traceFilter } from "./trace.ts";

/** `fn` on a read-only handle; `undefined` when there is no store yet. */
function withReadOnly<T>(projectDb: string, fn: (db: Database.Database) => T): T | undefined {
  let db: Database.Database;
  try {
    db = new Database(projectDb, { readonly: true, fileMustExist: true, timeout: 1000 });
  } catch {
    return undefined;
  }
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

export function threadsListReadOnly(projectDb: string, p: ThreadsListParams): ThreadsListResult | undefined {
  return withReadOnly(projectDb, (db) => threadsList(db, p));
}

export function traceExportReadOnly(
  projectDb: string,
  logsDir: string,
  p: { run_id?: string; thread_id?: string; since?: number },
): TraceRecord[] | undefined {
  return withReadOnly(projectDb, (db) => exportTrace(db, { logsDir, filter: traceFilter(p) }));
}

/** The `settings` rows (`pp config validate` builds the effective config with them); none without a store. */
export function settingsReadOnly(projectDb: string): { key: string; value: string }[] {
  return (
    withReadOnly(
      projectDb,
      (db) => db.prepare("SELECT key, value FROM settings").all() as { key: string; value: string }[],
    ) ?? []
  );
}
