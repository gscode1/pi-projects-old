// projectd startup steps 1-3 (02 §4): instance lock, open the store, boot row. Steps 4-11 arrive with the
// milestones that own them.

import Database from "better-sqlite3";
import { writeAudit } from "./audit/audit.ts";
import type { Clock } from "./clock/index.ts";
import type { Db } from "./store/db.ts";

export interface BootInfo {
  pid: number;
  pidStart: number;
  osBootId: string;
  pkgVersion: string;
  piVersion: string;
}

export interface BootResult {
  bootId: number;
  /** The previous boot did not end cleanly (`clean=0`). */
  crashStart: boolean;
  /** Crash starts within `safe.crash_window`, this one included. */
  crashStartsInWindow: number;
  enterSafe: boolean;
}

/** Step 3: one transaction inserts the `daemon_boots` row, records versions in `meta` and audits the start. */
export function recordBoot(
  db: Db,
  clock: Clock,
  info: BootInfo,
  safe: { crashStarts: number; crashWindowMs: number },
): BootResult {
  return db
    .transaction((): BootResult => {
      const now = clock.wallMs();
      const prev = db.prepare("SELECT clean FROM daemon_boots ORDER BY id DESC LIMIT 1").get() as
        { clean: number } | undefined;
      const crashStart = prev !== undefined && prev.clean === 0;
      const bootId = Number(
        db
          .prepare(
            `INSERT INTO daemon_boots (pid, pid_start, os_boot_id, pkg_version, started_at) VALUES (?, ?, ?, ?, ?)`,
          )
          .run(info.pid, info.pidStart, info.osBootId, info.pkgVersion, now).lastInsertRowid,
      );
      // A boot is a crash start when the boot before it has clean=0.
      const crashStartsInWindow = (
        db
          .prepare(
            `SELECT count(*) AS n FROM daemon_boots b
             WHERE b.started_at > ?
               AND (SELECT p.clean FROM daemon_boots p WHERE p.id < b.id ORDER BY p.id DESC LIMIT 1) = 0`,
          )
          .get(now - safe.crashWindowMs) as { n: number }
      ).n;
      for (const [k, v] of [
        ["pkg_version", info.pkgVersion],
        ["pi_version", info.piVersion],
      ] as const) {
        const old = db.prepare("SELECT v FROM meta WHERE k = ?").get(k) as { v: string } | undefined;
        if (old?.v !== v) {
          db.prepare("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v").run(k, v);
          if (old !== undefined) {
            writeAudit(db, clock, {
              actor: "projectd",
              action: "version_change",
              detail: { key: k, from: old.v, to: v },
            });
          }
        }
      }
      const enterSafe = crashStart && crashStartsInWindow >= safe.crashStarts;
      writeAudit(db, clock, {
        actor: "projectd",
        action: "daemon_start",
        subject: String(bootId),
        detail: {
          pid: info.pid,
          crash_start: crashStart,
          crash_starts_in_window: crashStartsInWindow,
          enter_safe: enterSafe,
        },
      });
      return { bootId, crashStart, crashStartsInWindow, enterSafe };
    })
    .immediate();
}

export function recordCleanStop(db: Db, clock: Clock, bootId: number): void {
  db.prepare("UPDATE daemon_boots SET clean = 1, ended_at = ? WHERE id = ?").run(clock.wallMs(), bootId);
}

/** For the exit-75 message: the newest boot row without an end, read without taking any lock. */
export function readLockHolder(projectDb: string): { pid: number; startedAt: number } | undefined {
  try {
    const db = new Database(projectDb, { readonly: true, fileMustExist: true, timeout: 1000 });
    try {
      const row = db
        .prepare("SELECT pid, started_at FROM daemon_boots WHERE ended_at IS NULL ORDER BY id DESC LIMIT 1")
        .get() as { pid: number; started_at: number } | undefined;
      return row === undefined ? undefined : { pid: row.pid, startedAt: row.started_at };
    } finally {
      db.close();
    }
  } catch {
    return undefined;
  }
}

/** The newest boot row, read without any lock: `pp daemon stop` waits for its pid to exit. */
export function readNewestBoot(projectDb: string): { pid: number; endedAt: number | null } | undefined {
  try {
    const db = new Database(projectDb, { readonly: true, fileMustExist: true, timeout: 1000 });
    try {
      const row = db.prepare("SELECT pid, ended_at FROM daemon_boots ORDER BY id DESC LIMIT 1").get() as
        { pid: number; ended_at: number | null } | undefined;
      return row === undefined ? undefined : { pid: row.pid, endedAt: row.ended_at };
    } finally {
      db.close();
    }
  } catch {
    return undefined;
  }
}

export interface WatchdogBoot {
  pid: number;
  pidStart: number;
  startedAt: number;
  endedAt: number | null;
  clean: boolean;
}

/** The newest boot row with what `pp watchdog check` needs to identity-check the pid (04 §7.4); no lock taken. */
export function readWatchdogBoot(projectDb: string): WatchdogBoot | undefined {
  try {
    const db = new Database(projectDb, { readonly: true, fileMustExist: true, timeout: 1000 });
    try {
      const row = db
        .prepare("SELECT pid, pid_start, started_at, ended_at, clean FROM daemon_boots ORDER BY id DESC LIMIT 1")
        .get() as
        { pid: number; pid_start: number; started_at: number; ended_at: number | null; clean: number } | undefined;
      return row === undefined
        ? undefined
        : {
            pid: row.pid,
            pidStart: row.pid_start,
            startedAt: row.started_at,
            endedAt: row.ended_at,
            clean: row.clean === 1,
          };
    } finally {
      db.close();
    }
  } catch {
    return undefined;
  }
}
