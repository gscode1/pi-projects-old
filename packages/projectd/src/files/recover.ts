// Startup recovery for `files_put` (02 §4 steps 6-7, D104): the reconciler decides a `pending` row from the artefacts
// its intent names, and the sweep removes temp files no pending operation owns. Both run before any child exists, so
// nothing writes `files/` meanwhile.

import { readdirSync, renameSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeAudit } from "../audit/audit.ts";
import type { Clock } from "../clock/index.ts";
import type { Operations } from "../ops/operations.ts";
import type { Db } from "../store/db.ts";
import type { Txns } from "../store/txn.ts";
import { type FilesPutIntent, fileSha256, fsyncDir } from "./files.ts";
import { lstatOrUndefined, TMP_PREFIX } from "./paths.ts";

export interface FilesRecoveryDeps {
  db: Db;
  txns: Txns;
  clock: Clock;
  ops: Operations;
  filesDir: string;
}

export type FilesPutOutcome = "done" | "failed" | "uncertain";

/** sha256 of a regular file, null if it does not exist; a read error throws (the probe failed). */
function shaOrNull(abs: string): string | null {
  const st = lstatOrUndefined(abs);
  if (st === undefined || !st.isFile()) return null;
  return fileSha256(abs);
}

/**
 * 02 §4 step 6, `files_put` row, oldest first: final file has the intent sha → `done`; else the temp file has it →
 * rename → `done`; neither → `failed` (the call may run again); a probe that fails → `uncertain` with a notice.
 */
export function reconcileFilesPuts(d: FilesRecoveryDeps): Map<string, FilesPutOutcome> {
  const rows = d.db
    .prepare(
      `SELECT id, actor, run_gen, intent FROM operations
       WHERE tool = 'files_put' AND status = 'pending' ORDER BY created_at, id`,
    )
    .all() as { id: string; actor: string; run_gen: number | null; intent: string | null }[];
  const out = new Map<string, FilesPutOutcome>();
  for (const row of rows) {
    if (row.intent === null) {
      d.txns.tx("files_put", (db) => d.ops.finish(db, row.id, "failed", { error: "reconciled: no intent" }));
      out.set(row.id, "failed");
      continue;
    }
    const intent = JSON.parse(row.intent) as FilesPutIntent;
    const finalAbs = join(d.filesDir, intent.file);
    const tmpAbs = join(d.filesDir, intent.tmp);
    let outcome: FilesPutOutcome;
    let how = "";
    try {
      if (shaOrNull(finalAbs) === intent.sha256) {
        outcome = "done";
        how = "final";
      } else if (shaOrNull(tmpAbs) === intent.sha256) {
        renameSync(tmpAbs, finalAbs);
        fsyncDir(dirname(finalAbs));
        outcome = "done";
        how = "renamed";
      } else {
        outcome = "failed";
      }
    } catch (err) {
      const reason = `files_put probe failed: ${(err as NodeJS.ErrnoException).code ?? String(err)}`;
      d.txns.tx("files_put", (db) => d.ops.markUncertain(db, row.id, reason));
      out.set(row.id, "uncertain");
      continue;
    }
    d.txns.tx("files_put", (db) => {
      if (outcome === "done") {
        d.ops.finish(db, row.id, "done", { result: { path: intent.path, size: intent.size, sha256: intent.sha256 } });
        writeAudit(db, d.clock, {
          actor: "projectd",
          action: "files_put",
          subject: intent.file,
          opId: row.id,
          ...(row.run_gen === null ? {} : { runGen: row.run_gen }),
          detail: { size: intent.size, sha256: intent.sha256, reconciled: how },
        });
      } else {
        d.ops.finish(db, row.id, "failed", { error: "reconciled: neither the file nor its temp file has the content" });
      }
    });
    out.set(row.id, outcome);
  }
  return out;
}

/** 02 §4 step 7: removes `files/**\/.pp-tmp-<op id>` unless that operation is still `pending`. Returns the count. */
export function sweepFilesTmp(d: Pick<FilesRecoveryDeps, "db" | "filesDir">): number {
  const pending = d.db.prepare(`SELECT 1 FROM operations WHERE id = ? AND status = 'pending'`);
  let removed = 0;
  const visit = (dir: string): void => {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      const abs = join(dir, name);
      const st = lstatOrUndefined(abs);
      if (st === undefined) continue;
      if (st.isDirectory()) visit(abs);
      else if (name.startsWith(TMP_PREFIX) && pending.get(name.slice(TMP_PREFIX.length)) === undefined) {
        unlinkSync(abs);
        removed++;
      }
    }
  };
  visit(d.filesDir);
  return removed;
}
