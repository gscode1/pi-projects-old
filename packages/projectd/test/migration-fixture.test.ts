// M9-5 (D258, 02 §6.4, 04 §7.5): the v1 fixture DB (`fixtures/store/v1.db`: schema v1, migration 0001 only, every
// operator-data table filled by `v1-seed.sql`) migrates to the current head with its data intact. Every new migration
// runs against this file in `pnpm check`, so a migration that cannot upgrade a real v1 install fails here, not in the field.
// `PP_WRITE_V1_FIXTURE=1` rebuilds `v1.db` from the seed (only when the seed changes; never to make a migration pass).

import Database from "better-sqlite3";
import { copyFileSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openProjectDb } from "../src/store/db.ts";
import { PROJECT_MIGRATIONS } from "../src/store/migrations.ts";
import { FakeClock } from "../src/testing/clock.ts";
import { tempDir } from "./helpers.ts";

const FIXTURE = new URL("./fixtures/store/v1.db", import.meta.url).pathname;
const SEED = new URL("./fixtures/store/v1-seed.sql", import.meta.url).pathname;
const LATEST = PROJECT_MIGRATIONS.length;

type Row = Record<string, unknown>;

function buildV1(path: string): void {
  const db = new Database(path);
  db.pragma("journal_mode = DELETE");
  db.exec(PROJECT_MIGRATIONS[0]?.sql ?? "");
  db.exec(readFileSync(SEED, "utf8"));
  db.pragma("user_version = 1");
  db.exec("VACUUM");
  db.close();
}

function tables(db: Database.Database): string[] {
  return (
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all() as { name: string }[]
  ).map((r) => r.name);
}

function dump(db: Database.Database, only?: ReadonlyMap<string, string[]>): Map<string, Row[]> {
  const out = new Map<string, Row[]>();
  // With `only`, the v1 tables alone: a later migration may add tables (0005 requests), never touch v1 rows.
  for (const t of only === undefined ? tables(db) : tables(db).filter((x) => only.has(x))) {
    const cols = only?.get(t);
    out.set(t, db.prepare(`SELECT ${cols?.join(", ") ?? "*"} FROM ${t} ORDER BY rowid`).all() as Row[]);
  }
  return out;
}

function columns(db: Database.Database): Map<string, string[]> {
  return new Map(
    tables(db).map((t) => [t, (db.pragma(`table_info(${t})`) as { name: string }[]).map((c) => c.name)] as const),
  );
}

function schema(db: Database.Database): Row[] {
  return db
    .prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name")
    .all() as Row[];
}

function copyFixture(): { path: string; backups: string; clock: FakeClock } {
  const dir = tempDir();
  const path = join(dir, "project.db");
  copyFileSync(FIXTURE, path);
  return { path, backups: join(dir, "backups"), clock: new FakeClock() };
}

if (process.env["PP_WRITE_V1_FIXTURE"] === "1") {
  writeFileSync(FIXTURE, "");
  buildV1(FIXTURE);
}

describe("v1 fixture DB (M9-5)", () => {
  it("is schema v1, holds the seed rows in every data table and is consistent", () => {
    const db = new Database(FIXTURE, { readonly: true });
    expect(db.pragma("user_version", { simple: true })).toBe(1);
    expect(db.pragma("foreign_key_check")).toEqual([]);
    expect(db.pragma("quick_check", { simple: true })).toBe("ok");
    const counts = new Map([...dump(db)].map(([t, rows]) => [t, rows.length]));
    // Nothing is left empty but the tables v1 never fills before a thread exists; a new v1 table must get rows.
    const empty = [...counts].filter(([, n]) => n === 0).map(([t]) => t);
    expect(empty).toEqual([]);
    expect(counts.size).toBe(28);
    db.close();
  });

  it("is what the seed builds (so the binary cannot drift from its source)", () => {
    const built = join(tempDir(), "built.db");
    buildV1(built);
    const a = new Database(FIXTURE, { readonly: true });
    const b = new Database(built, { readonly: true });
    expect(schema(a)).toEqual(schema(b));
    expect(dump(a)).toEqual(dump(b));
    a.close();
    b.close();
  });

  it("migrates to the current head: backed up, data intact, defaults filled, schema equal to a fresh store", () => {
    const s = copyFixture();
    const v1 = new Database(FIXTURE, { readonly: true });
    const v1Columns = columns(v1);
    const before = dump(v1);
    v1.close();

    const r = openProjectDb(s.path, s.backups, s.clock);
    expect([r.fromVersion, r.toVersion]).toEqual([1, LATEST]);
    const db = r.db;
    expect(db.pragma("user_version", { simple: true })).toBe(LATEST);
    expect(db.pragma("quick_check", { simple: true })).toBe("ok");
    expect(db.pragma("foreign_key_check")).toEqual([]);

    // Every v1 column of every v1 row is unchanged (a later migration may add columns, never rewrite these).
    expect(dump(db, v1Columns)).toEqual(before);

    // The backup is the v1 file as it was.
    expect(readdirSync(s.backups)).toHaveLength(1);
    const backup = new Database(r.backup ?? "", { readonly: true });
    expect(backup.pragma("user_version", { simple: true })).toBe(1);
    expect(dump(backup)).toEqual(before);
    backup.close();

    // Defaults of the columns the migrations added (0002, 0003, 0004).
    expect(db.prepare("SELECT DISTINCT action_since FROM thread_runs").all()).toEqual([{ action_since: null }]);
    expect(db.prepare("SELECT DISTINCT text FROM instruction_versions").all()).toEqual([{ text: null }]);
    expect(db.prepare("SELECT DISTINCT wake_streak, wake_streak_since FROM threads").all()).toEqual([
      { wake_streak: 0, wake_streak_since: null },
    ]);

    // Same tables, columns, indexes and triggers as a store created at head.
    const freshPath = join(tempDir(), "fresh.db");
    const fresh = openProjectDb(freshPath, join(tempDir(), "b"), s.clock).db;
    expect(schema(db)).toEqual(schema(fresh));
    fresh.close();

    // The migrated store is usable: the append-only audit and the 0002 triggers survived.
    expect(() => db.prepare("UPDATE audit SET actor = 'x' WHERE id = 1").run()).toThrow(/append-only/);
    expect(() => db.prepare("UPDATE thread_runs SET pending_action = 'x' WHERE id = 'run-t1-1'").run()).toThrow(
      /ended run/,
    );
    db.close();
  });

  it("migrates one version at a time, so a failing step names itself", () => {
    const s = copyFixture();
    const v1 = new Database(FIXTURE, { readonly: true });
    const v1Columns = columns(v1);
    const before = dump(v1);
    v1.close();
    for (let v = 2; v <= LATEST; v++) {
      const r = openProjectDb(s.path, s.backups, s.clock, PROJECT_MIGRATIONS.slice(0, v));
      expect([r.fromVersion, r.toVersion], `migration ${v}`).toEqual([v - 1, v]);
      expect(dump(r.db, v1Columns), `migration ${v} (${PROJECT_MIGRATIONS[v - 1]?.name})`).toEqual(before);
      expect(r.db.pragma("foreign_key_check")).toEqual([]);
      r.db.close();
      s.clock.advance(1000);
    }
  });

  it("migrations are numbered 1..N without gaps and their files exist", () => {
    expect(PROJECT_MIGRATIONS.map((m) => m.version)).toEqual(PROJECT_MIGRATIONS.map((_, i) => i + 1));
    const files = readdirSync(new URL("../migrations/", import.meta.url)).filter((f) => f.endsWith(".sql"));
    expect(files).toHaveLength(LATEST);
  });
});
