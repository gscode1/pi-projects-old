// Single instance (02 §6.2, D25): an SQLite-held POSIX fcntl lock on `projectd.lock`, released by the kernel when the
// process dies. Two conditions make it valid and are enforced here: the lock connection stays open for the process
// lifetime (module-level handle), and no other code opens the file (grep guard test: this is the only module that
// names it). Do not add another reference to the file name.

import Database from "better-sqlite3";
import { join } from "node:path";

const LOCK_FILE = "projectd.lock";

/** Module-level so it is never closed or garbage-collected before exit. */
let held: Database.Database | undefined;

export type LockResult = { ok: true } | { ok: false; reason: "busy" };

/**
 * Two starts at once can both see BUSY with nobody holding the lock: each holds a SHARED lock while it reads the
 * schema, and neither can upgrade to EXCLUSIVE past the other's SHARED (SQLite reports BUSY at once, a busy timeout
 * does not help in that case). A real holder stays forever, so a few jittered retries with a fresh connection
 * separate "both starting" (one wins within a retry or two, FS-17) from "already running" (D172).
 */
const ATTEMPTS = 20;
const BACKOFF_MS = { min: 20, spread: 60 };

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function acquireInstanceLock(stateDir: string): LockResult {
  if (held !== undefined) return { ok: true };
  for (let attempt = 1; ; attempt++) {
    const db = new Database(join(stateDir, LOCK_FILE), { timeout: 0 });
    try {
      db.pragma("locking_mode = EXCLUSIVE");
      // Never committed: the EXCLUSIVE lock lives as long as this connection.
      db.exec("BEGIN EXCLUSIVE");
      held = db;
      return { ok: true };
    } catch (err) {
      db.close();
      if (!isBusy(err)) throw err;
      if (attempt >= ATTEMPTS) return { ok: false, reason: "busy" };
    }
    sleepSync(BACKOFF_MS.min + Math.random() * BACKOFF_MS.spread);
  }
}

/** Clean shutdown only, as the very last step (04 §7.4). */
export function releaseInstanceLock(): void {
  held?.close();
  held = undefined;
}

function isBusy(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === "SQLITE_BUSY" || code === "SQLITE_LOCKED";
}
