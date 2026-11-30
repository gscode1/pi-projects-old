import Database from "better-sqlite3";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { writeAudit } from "../src/audit/audit.ts";
import { BACKUPS_KEPT, openIndexDb, openProjectDb, StoreOpenError } from "../src/store/db.ts";
import { type Migration, PROJECT_MIGRATIONS } from "../src/store/migrations.ts";
import { classifyStoreError, StoreWriteError, Txns } from "../src/store/txn.ts";
import { FakeClock } from "../src/testing/clock.ts";
import { tempDir } from "./helpers.ts";

const root = new URL("../../../", import.meta.url);

/** The ```sql block of 02 §7, split into the project.db part and the index.db part. */
function docDdl(): { project: string; index: string } {
  const doc = readFileSync(new URL("docs/design/02-store.md", root), "utf8");
  const section = doc.slice(doc.indexOf("## 7. DDL"));
  const sql = section.slice(section.indexOf("```sql\n") + 7, section.indexOf("\n```", section.indexOf("```sql")));
  const cut = sql.indexOf("-- index.db");
  return { project: sql.slice(0, cut).trimEnd(), index: sql.slice(cut).trimEnd() };
}

/** The newest real migration; the synthetic ones below come after it, so a new real migration breaks nothing. */
const LATEST = PROJECT_MIGRATIONS.length;

const v4: Migration = {
  version: LATEST + 1,
  name: "test",
  sql: "CREATE TABLE extra (x INTEGER) STRICT;",
  up: (db) => db.prepare("INSERT INTO meta (k, v) VALUES ('migrated', 'yes')").run(),
};

function fresh() {
  const dir = tempDir();
  return { dir, path: join(dir, "project.db"), backups: join(dir, "backups"), clock: new FakeClock() };
}

describe("store DDL v1 (02 §7)", () => {
  it("migration files are the 02 §7 DDL verbatim", () => {
    const ddl = docDdl();
    const read = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8").trimEnd();
    expect(read("../migrations/0001-init.sql")).toBe(ddl.project);
    expect(read("../migrations/index/0001-init.sql")).toBe(ddl.index);
    expect(PROJECT_MIGRATIONS[0]?.sql.trimEnd()).toBe(ddl.project);
  });

  it("empty → v1, reopen, quick_check, pragmas", () => {
    const s = fresh();
    const first = openProjectDb(s.path, s.backups, s.clock);
    expect([first.fromVersion, first.toVersion, first.backup]).toEqual([0, LATEST, undefined]);
    const tables = first.db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table'").get() as {
      n: number;
    };
    expect(tables.n).toBe(31);
    first.db.close();

    const again = openProjectDb(s.path, s.backups, s.clock);
    expect([again.fromVersion, again.toVersion]).toEqual([LATEST, LATEST]);
    const db = again.db;
    expect(db.pragma("quick_check", { simple: true })).toBe("ok");
    expect(db.pragma("journal_mode", { simple: true })).toBe("wal");
    expect(db.pragma("synchronous", { simple: true })).toBe(2); // FULL
    expect(db.pragma("foreign_keys", { simple: true })).toBe(1);
    expect(db.pragma("busy_timeout", { simple: true })).toBe(5000);
    expect(db.pragma("trusted_schema", { simple: true })).toBe(0);
    expect(db.pragma("foreign_key_check")).toEqual([]);
    db.close();
    expect(existsSync(s.backups) ? readdirSync(s.backups) : []).toEqual([]);
  });

  it("refuses a newer user_version (downgrade → exit 78)", () => {
    const s = fresh();
    openProjectDb(s.path, s.backups, s.clock).db.close();
    const raw = new Database(s.path);
    raw.pragma("user_version = 9");
    raw.close();
    let err: unknown;
    try {
      openProjectDb(s.path, s.backups, s.clock);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(StoreOpenError);
    expect((err as StoreOpenError).kind).toBe("downgrade");
  });

  it("backs up by VACUUM INTO before a migration, in one transaction with user_version; keeps the last 3", () => {
    const s = fresh();
    const v1 = openProjectDb(s.path, s.backups, s.clock, PROJECT_MIGRATIONS.slice(0, 2)).db;
    v1.prepare("INSERT INTO meta (k, v) VALUES ('before', '1')").run();
    v1.close();

    const r = openProjectDb(s.path, s.backups, s.clock, [...PROJECT_MIGRATIONS, v4]);
    expect([r.fromVersion, r.toVersion]).toEqual([2, LATEST + 1]);
    expect(r.backup).toBe(join(s.backups, `project-v2-${s.clock.wallMs()}.db`));
    expect(r.db.prepare("SELECT v FROM meta WHERE k = 'migrated'").get()).toEqual({ v: "yes" });
    r.db.close();

    const backup = new Database(r.backup ?? "", { readonly: true });
    expect(backup.pragma("user_version", { simple: true })).toBe(2);
    expect(backup.prepare("SELECT v FROM meta WHERE k = 'before'").get()).toEqual({ v: "1" });
    backup.close();

    // A failing migration rolls back entirely, user_version included.
    const broken: Migration = {
      version: LATEST + 2,
      name: "broken",
      sql: "CREATE TABLE ok4 (x INTEGER); SELECT nope();",
    };
    for (let i = 0; i < BACKUPS_KEPT + 1; i++) {
      s.clock.advance(1000);
      expect(() => openProjectDb(s.path, s.backups, s.clock, [...PROJECT_MIGRATIONS, v4, broken])).toThrow();
    }
    const after = new Database(s.path, { readonly: true });
    expect(after.pragma("user_version", { simple: true })).toBe(LATEST + 1);
    expect(after.prepare("SELECT name FROM sqlite_master WHERE name = 'ok4'").get()).toBeUndefined();
    after.close();
    expect(readdirSync(s.backups)).toHaveLength(BACKUPS_KEPT);
  });

  it("audit is append-only: UPDATE and DELETE are rejected by trigger", () => {
    const s = fresh();
    const { db } = openProjectDb(s.path, s.backups, s.clock);
    const id = writeAudit(db, s.clock, { actor: "projectd", action: "test", detail: { n: 1 } });
    expect(db.prepare("SELECT actor, action, detail, at FROM audit WHERE id = ?").get(id)).toEqual({
      actor: "projectd",
      action: "test",
      detail: '{"n":1}',
      at: s.clock.wallMs(),
    });
    expect(() => db.prepare("UPDATE audit SET action = 'x' WHERE id = ?").run(id)).toThrow(/append-only/);
    expect(() => db.prepare("DELETE FROM audit WHERE id = ?").run(id)).toThrow(/append-only/);
    db.close();
  });

  it("index.db holds the registry tables", () => {
    const dir = tempDir();
    const db = openIndexDb(join(dir, "index.db"), new FakeClock());
    db.prepare("INSERT INTO projects (id, root, state_dir, vcs, created_at) VALUES ('p', '/r', '/s', 'git', 1)").run();
    db.prepare("INSERT INTO paths (path, project_id, kind) VALUES ('/r', 'p', 'root')").run();
    expect(() => db.prepare("INSERT INTO paths (path, project_id, kind) VALUES ('/x', 'nope', 'root')").run()).toThrow(
      /FOREIGN KEY/,
    );
    db.close();
  });
});

describe("transaction helpers (02 §7.1)", () => {
  it("brackets an external effect with the four fault boundaries in order", async () => {
    const s = fresh();
    const { db } = openProjectDb(s.path, s.backups, s.clock);
    const seen: string[] = [];
    const txns = new Txns(db, (op, b) => seen.push(`${op}:${b}`));
    const out = await txns.external("files_put", {
      txn1: (d) => writeAudit(d, s.clock, { actor: "projectd", action: "intent" }),
      effect: (intent) => {
        seen.push(`effect:${intent}`);
        return Promise.resolve("sha");
      },
      txn2: (d, effect) => {
        writeAudit(d, s.clock, { actor: "projectd", action: "done", detail: { effect } });
        return effect;
      },
    });
    expect(out).toBe("sha");
    expect(seen).toEqual([
      "files_put:before_txn1",
      "files_put:after_txn1",
      "effect:1",
      "files_put:after_effect",
      "files_put:after_txn2",
    ]);
    db.close();
  });

  it("rolls back a failed transaction and classifies store errors", () => {
    const s = fresh();
    const { db } = openProjectDb(s.path, s.backups, s.clock);
    const txns = new Txns(db);
    expect(() =>
      txns.tx("reply", (d) => {
        d.prepare("INSERT INTO meta (k, v) VALUES ('a', '1')").run();
        d.prepare("INSERT INTO meta (k, v) VALUES ('a', '2')").run();
      }),
    ).toThrow(/UNIQUE/);
    expect(db.prepare("SELECT count(*) AS n FROM meta").get()).toEqual({ n: 0 });
    expect(classifyStoreError({ code: "SQLITE_CONSTRAINT_UNIQUE" })).toBe("constraint");
    expect(classifyStoreError({ code: "SQLITE_FULL" })).toBe("write_failed");
    expect(classifyStoreError({ code: "SQLITE_IOERR_WRITE" })).toBe("write_failed");
    expect(classifyStoreError({ code: "SQLITE_BUSY" })).toBe("write_failed");
    expect(classifyStoreError(new Error("x"))).toBe("other");
    expect(() =>
      txns.tx("reply", () => {
        throw Object.assign(new Error("disk full"), { code: "SQLITE_FULL" });
      }),
    ).toThrow(StoreWriteError);
    db.close();
  });
});
