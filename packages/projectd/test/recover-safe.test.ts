// M5-5 (T1): `safe` mode on a store failure (02 §4 "Store failure", P19, D154), with the fault hook's `sqlite_full`
// action (M5-8) standing in for the failing disk.

import { afterEach, describe, expect, it } from "vitest";
import { FaultDriver } from "../src/fault/driver.ts";
import { installFaultDriver } from "../src/fault/index.ts";
import { parseFaultSpec } from "../src/fault/spec.ts";
import { SafeMode } from "../src/recover/safe.ts";
import { StoreWriteError } from "../src/store/txn.ts";
import { inboxStore } from "./inbox-fixture.ts";

afterEach(() => installFaultDriver(undefined));

function setup(spec: string) {
  const s = inboxStore();
  const pushes: string[] = [];
  const stderr: string[] = [];
  const changes: boolean[] = [];
  const safeMode = new SafeMode({
    db: s.db,
    clock: s.clock,
    ids: s.ids,
    notify: async (text) => void pushes.push(text),
    stderr: (l) => void stderr.push(l),
    onChange: (a) => void changes.push(a),
  });
  s.txns.setGuard(safeMode);
  installFaultDriver(new FaultDriver(parseFaultSpec(spec)));
  const flag = () => (s.db.prepare("SELECT safe FROM project").get() as { safe: number }).safe;
  return { s, safeMode, pushes, stderr, changes, flag };
}

describe("safe mode (02 §4 'Store failure')", () => {
  it("SQLITE_FULL → safe mode, E_STORE for every write, one direct post, one stderr line; the retry ends it", () => {
    const { s, safeMode, pushes, stderr, changes, flag } = setup("reply:before_txn1:sqlite_full");
    const write = () => s.txns.tx("reply", (db) => db.prepare("INSERT INTO meta (k, v) VALUES (?, '1')").run(s.ids()));

    expect(write).toThrow(StoreWriteError);
    expect(safeMode.active).toBe(true);
    expect(pushes).toHaveLength(1);
    expect(stderr).toHaveLength(1);
    expect(stderr[0]).toMatch(/safe mode: store write failed: SQLITE_FULL/);
    expect(flag()).toBe(1);
    expect(s.outMessages().map((m) => m.text)).toEqual([expect.stringContaining("entered safe mode")]);

    // The store would take a write again, but the mode holds: nothing reaches it, and nothing is pushed twice.
    for (let i = 0; i < 3; i++) expect(write).toThrow(/SAFE_MODE/);
    expect(s.db.prepare("SELECT count(*) AS n FROM meta").get()).toEqual({
      n: 0,
    });
    expect(pushes).toHaveLength(1);

    // Every 30 s a write is tried; the first that commits ends the mode with an audit row and a chat notice.
    s.clock.advance(29_000);
    expect(safeMode.tick()).toBe(true);
    s.clock.advance(1_000);
    expect(safeMode.tick()).toBe(false);
    expect(flag()).toBe(0);
    expect(changes).toEqual([true, false]);
    expect(s.db.prepare("SELECT action FROM audit WHERE action LIKE 'safe_%' ORDER BY id").all()).toEqual([
      { action: "safe_entered" },
      { action: "safe_exited" },
    ]);
    expect(s.outMessages().map((m) => m.text)).toEqual([
      expect.stringContaining("entered safe mode"),
      expect.stringContaining("left safe mode"),
    ]);
    expect(() => write()).not.toThrow();
  });

  it("a failing retry keeps the mode and tries again 30 s later", () => {
    const { s, safeMode } = setup("reply:before_txn1:sqlite_full");
    expect(() => s.txns.tx("reply", () => undefined)).toThrow(StoreWriteError);
    s.db.exec("CREATE TRIGGER no_audit BEFORE INSERT ON audit BEGIN SELECT RAISE(ABORT, 'nope'); END");
    s.clock.advance(30_000);
    expect(safeMode.tick()).toBe(true); // the attempt failed
    s.db.exec("DROP TRIGGER no_audit");
    s.clock.advance(29_000);
    expect(safeMode.tick()).toBe(true); // not due yet: the interval restarted at the failed attempt
    s.clock.advance(1_000);
    expect(safeMode.tick()).toBe(false);
  });

  it("a constraint violation is a bug (E_INTERNAL), never safe mode (02 §1.4)", () => {
    const { s, safeMode } = setup("");
    s.db.prepare("INSERT INTO meta (k, v) VALUES ('dup', '1')").run();
    expect(() => s.txns.tx("reply", (db) => db.prepare("INSERT INTO meta (k, v) VALUES ('dup', '2')").run())).toThrow(
      /UNIQUE|constraint/i,
    );
    expect(safeMode.active).toBe(false);
  });
});
