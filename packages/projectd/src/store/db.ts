// Opening project.db and index.db: pragmas (02 §7), quick_check, user_version, backup and migration (02 §4 step 2,
// §6.4).

import Database from "better-sqlite3";
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Clock } from "../clock/index.ts";
import { INDEX_MIGRATIONS, type Migration, PROJECT_MIGRATIONS } from "./migrations.ts";

export type Db = Database.Database;

export const BACKUPS_KEPT = 3;

export type StoreOpenErrorKind = "downgrade" | "corrupt";

/** `downgrade` → exit 78, `corrupt` → exit 70 (04 §5). */
export class StoreOpenError extends Error {
  readonly kind: StoreOpenErrorKind;
  constructor(kind: StoreOpenErrorKind, message: string) {
    super(message);
    this.name = "StoreOpenError";
    this.kind = kind;
  }
}

/** Connection pragmas of 02 §7: an intent row must be on disk before its effect (`synchronous=FULL`, D29). */
export function applyPragmas(db: Db): void {
  db.pragma("journal_mode = WAL");
  db.pragma("synchronous = FULL");
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");
  db.pragma("trusted_schema = OFF");
}

export interface OpenResult {
  db: Db;
  fromVersion: number;
  toVersion: number;
  backup: string | undefined;
}

export interface OpenOptions {
  path: string;
  /** Where `VACUUM INTO` writes `project-v<old>-<ts>.db`; omit for index.db (no backups). */
  backupsDir?: string;
  clock: Clock;
  migrations: readonly Migration[];
  backupPrefix?: string;
}

export function openDatabase(opts: OpenOptions): OpenResult {
  const db = new Database(opts.path);
  try {
    applyPragmas(db);
    const check = db.pragma("quick_check", { simple: true });
    if (check !== "ok") throw new StoreOpenError("corrupt", `quick_check failed: ${String(check)}`);
    const current = Number(db.pragma("user_version", { simple: true }));
    const latest = opts.migrations.reduce((v, m) => Math.max(v, m.version), 0);
    if (current > latest) {
      throw new StoreOpenError("downgrade", `store schema v${current} is newer than this projectd (v${latest})`);
    }
    let backup: string | undefined;
    const pending = opts.migrations.filter((m) => m.version > current).sort((a, b) => a.version - b.version);
    if (pending.length > 0 && current > 0 && opts.backupsDir !== undefined) {
      backup = backupInto(db, opts.backupsDir, opts.backupPrefix ?? "project", current, opts.clock);
    }
    for (const m of pending) {
      db.transaction(() => {
        db.exec(m.sql);
        m.up?.(db);
        db.pragma(`user_version = ${m.version}`);
      }).immediate();
    }
    return { db, fromVersion: current, toVersion: Math.max(current, latest), backup };
  } catch (err) {
    db.close();
    throw err;
  }
}

export function openProjectDb(path: string, backupsDir: string, clock: Clock, migrations = PROJECT_MIGRATIONS) {
  return openDatabase({ path, backupsDir, clock, migrations, backupPrefix: "project" });
}

/** index.db is the one multi-writer DB (02 §6.1): small transactions under the busy timeout. */
export function openIndexDb(path: string, clock: Clock): Db {
  return openDatabase({ path, clock, migrations: INDEX_MIGRATIONS }).db;
}

function backupInto(db: Db, dir: string, prefix: string, version: number, clock: Clock): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `${prefix}-v${version}-${clock.wallMs()}.db`);
  db.prepare("VACUUM INTO ?").run(file);
  pruneBackups(dir, prefix);
  return file;
}

function pruneBackups(dir: string, prefix: string): void {
  const re = new RegExp(`^${prefix}-v\\d+-(\\d+)\\.db$`);
  const backups = readdirSync(dir)
    .map((name) => ({ name, ts: Number(re.exec(name)?.[1]) }))
    .filter((b) => Number.isFinite(b.ts))
    .sort((a, b) => b.ts - a.ts);
  for (const old of backups.slice(BACKUPS_KEPT)) rmSync(join(dir, old.name));
}
