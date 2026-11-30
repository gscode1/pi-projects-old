// M5-8 (T1): the PP_FAULT parser, and each action at each boundary of a real `Txns` over a temp project.db (04 §8.2).

import { afterEach, describe, expect, it } from "vitest";
import { FaultDriver } from "../src/fault/driver.ts";
import { fault, installFaultDriver } from "../src/fault/index.ts";
import { FAULT_ACTIONS, FAULT_SITES, FaultSpecError, parseFaultSpec } from "../src/fault/spec.ts";
import { openProjectDb } from "../src/store/db.ts";
import { BOUNDARIES, classifyStoreError, StoreWriteError, TXN_OPS, Txns } from "../src/store/txn.ts";
import { FakeClock } from "../src/testing/clock.ts";
import { readTestHooks } from "../src/testing/hooks.ts";
import { tempDir } from "./helpers.ts";
import { join } from "node:path";

afterEach(() => installFaultDriver(undefined));

function setup(spec: string) {
  const dir = tempDir();
  const { db } = openProjectDb(join(dir, "project.db"), join(dir, "backups"), new FakeClock());
  const kills: string[] = [];
  const driver = new FaultDriver(parseFaultSpec(spec), { kill: () => void kills.push("SIGKILL") });
  installFaultDriver(driver);
  const txns = new Txns(db);
  const marks = () =>
    (db.prepare("SELECT k FROM meta WHERE k LIKE 'm:%' ORDER BY k").all() as { k: string }[]).map((r) => r.k);
  const mark = (k: string) => (d: typeof db) =>
    void d.prepare("INSERT OR IGNORE INTO meta (k, v) VALUES (?, '1')").run(`m:${k}`);
  return { db, txns, kills, driver, marks, mark };
}

describe("PP_FAULT parser (04 §8.2)", () => {
  it("parses op:boundary with defaults, @n and actions, comma separated", () => {
    expect(parseFaultSpec("")).toEqual([]);
    expect(parseFaultSpec("reply:after_txn1")).toEqual([{ op: "reply", boundary: "after_txn1", n: 1, action: "kill" }]);
    expect(
      parseFaultSpec("files_put:after_effect@3:enospc, admit:before_txn1:sqlite_full,snapshot:after_txn2@2"),
    ).toEqual([
      { op: "files_put", boundary: "after_effect", n: 3, action: "enospc" },
      { op: "admit", boundary: "before_txn1", n: 1, action: "sqlite_full" },
      { op: "snapshot", boundary: "after_txn2", n: 2, action: "kill" },
    ]);
  });

  it("accepts every op, boundary and action", () => {
    for (const op of TXN_OPS)
      for (const b of BOUNDARIES)
        for (const a of FAULT_ACTIONS) {
          expect(parseFaultSpec(`${op}:${b}@2:${a}`)).toEqual([{ op, boundary: b, n: 2, action: a }]);
        }
  });

  it.each([
    ["nope:after_txn1", /unknown op/],
    ["reply:later", /unknown boundary/],
    ["reply:after_txn1:explode", /unknown action/],
    ["reply:after_txn1@0", /positive integer/],
    ["reply:after_txn1@x", /positive integer/],
    ["reply:after_txn1@-1", /positive integer/],
    ["reply:after_txn1@", /positive integer/],
    ["reply", /want <op>:<boundary>/],
    ["reply:after_txn1,,admit:before_txn1", /want <op>:<boundary>/],
    ["reply:after_txn1,reply:after_txn1", /twice/],
    ["reply:after_txn1:kill:kill", /want <op>:<boundary>/],
  ])("rejects %s", (spec, why) => {
    expect(() => parseFaultSpec(spec)).toThrow(FaultSpecError);
    expect(() => parseFaultSpec(spec)).toThrow(why);
  });

  it("readTestHooks turns a bad PP_FAULT into a hook error (exit 78) and passes PP_BOOT_ID through", () => {
    expect(() => readTestHooks({ PP_FAULT: "reply:never" })).toThrow(/PP_FAULT/);
    const h = readTestHooks({ PP_FAULT: "reply:after_txn1:eio", PP_BOOT_ID: "boot-2" });
    expect(h.faultRules).toHaveLength(1);
    expect(h.bootId).toBe("boot-2");
    expect(readTestHooks({}).faultRules).toEqual([]);
  });

  it("PP_TEST_FETCH_LOOPBACK is 1 or unset (D207)", () => {
    expect(readTestHooks({}).fetchLoopback).toBe(false);
    expect(readTestHooks({ PP_TEST_FETCH_LOOPBACK: "1" }).fetchLoopback).toBe(true);
    expect(() => readTestHooks({ PP_TEST_FETCH_LOOPBACK: "yes" })).toThrow(/PP_TEST_FETCH_LOOPBACK/);
  });

  it("every 02 §7.1 op has a documented site", () => {
    expect(Object.keys(FAULT_SITES).sort()).toEqual([...TXN_OPS].sort());
    for (const [op, s] of Object.entries(FAULT_SITES))
      if (s.wired === "todo") expect(s.note, op).toMatch(/^TODO\(M\d+-\d+\)/);
  });
});

describe("fault actions at each boundary of Txns.external (T1)", () => {
  const run = async (t: ReturnType<typeof setup>, effects: string[]) =>
    t.txns.external("files_put", {
      txn1: t.mark("txn1"),
      effect: () => {
        effects.push("effect");
        return Promise.resolve("e");
      },
      txn2: t.mark("txn2"),
    });

  // Where the process stops, per boundary: what has run when the fault fires.
  const progress = {
    before_txn1: { marks: [], effects: 0 },
    after_txn1: { marks: ["m:txn1"], effects: 0 },
    after_effect: { marks: ["m:txn1"], effects: 1 },
    after_txn2: { marks: ["m:txn1", "m:txn2"], effects: 1 },
  } as const;

  for (const b of BOUNDARIES) {
    it(`kill at ${b} calls kill once, at the n-th occurrence only`, async () => {
      const t = setup(`files_put:${b}@2`);
      const effects: string[] = [];
      await run(t, effects);
      expect(t.kills).toEqual([]);
      await run(t, effects);
      expect(t.kills).toEqual(["SIGKILL"]);
      await run(t, effects);
      expect(t.kills).toEqual(["SIGKILL"]);
      expect(t.driver.fired).toEqual([`files_put:${b}@2:kill`]);
    });

    for (const [action, code] of [
      ["enospc", "ENOSPC"],
      ["eio", "EIO"],
    ] as const) {
      it(`${action} at ${b} throws ${code} exactly where the boundary is`, async () => {
        const t = setup(`files_put:${b}:${action}`);
        const effects: string[] = [];
        await expect(run(t, effects)).rejects.toMatchObject({ code });
        expect(t.marks()).toEqual(progress[b].marks);
        expect(effects).toHaveLength(progress[b].effects);
        // Second occurrence passes: the rule fires once.
        await run(t, effects);
      });
    }

    it(`sqlite_full at ${b} fails the next store write with SQLITE_FULL and rolls it back`, async () => {
      const t = setup(`files_put:${b}:sqlite_full`);
      const effects: string[] = [];
      let thrown: unknown;
      try {
        await run(t, effects);
        // after_txn2 has no later write in this operation: the next write is the next transaction.
        t.txns.tx("reply", t.mark("next"));
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toBeInstanceOf(StoreWriteError);
      expect((thrown as StoreWriteError).sqliteCode).toBe("SQLITE_FULL");
      const failedAt = {
        before_txn1: [],
        after_txn1: ["m:txn1"],
        after_effect: ["m:txn1"],
        after_txn2: ["m:txn1", "m:txn2"],
      }[b];
      expect(t.marks()).toEqual(failedAt);
      // One shot: the following write succeeds.
      t.txns.tx("reply", t.mark("after"));
      expect(t.marks()).toContain("m:after");
    });
  }
});

describe("fault actions at the DB-only boundaries and other sites", () => {
  for (const b of ["before_txn1", "after_txn1"] as const) {
    it(`tx fires ${b}; the other boundaries never fire for a DB-only op`, () => {
      const t = setup(`reply:${b}:enospc,reply:after_effect:eio,reply:after_txn2:eio`);
      expect(() => t.txns.tx("reply", t.mark("a"))).toThrow(/ENOSPC/);
      expect(t.marks()).toEqual(b === "before_txn1" ? [] : ["m:a"]);
    });
  }

  it("counts per point, so a second op does not advance another op's @n", () => {
    const t = setup("reply:after_txn1@2");
    t.txns.tx("admit", t.mark("a"));
    t.txns.tx("reply", t.mark("b"));
    expect(t.kills).toEqual([]);
    t.txns.tx("admit", t.mark("c"));
    t.txns.tx("reply", t.mark("d"));
    expect(t.kills).toEqual(["SIGKILL"]);
  });

  it("afterEffect and txn2 fire the effect and Txn 2 boundaries of a split operation (runExternal)", () => {
    const t = setup("files_put:after_effect:eio,snapshot:after_txn2:enospc");
    expect(() => t.txns.afterEffect("files_put")).toThrow(/EIO/);
    expect(() => t.txns.txn2("snapshot", t.mark("x"))).toThrow(/ENOSPC/);
    expect(t.marks()).toEqual(["m:x"]);
  });

  it("fault.at with no driver installed is a no-op, and a sqlite_full rule alone does not throw at the point", () => {
    expect(() => fault.at("reply:after_txn1")).not.toThrow();
    const t = setup("reply:before_txn1:sqlite_full");
    expect(() => fault.at("reply:before_txn1")).not.toThrow();
    expect(() => t.driver.beforeStoreWrite()).toThrow(/SQLITE_FULL/);
    expect(classifyStoreError({ code: "SQLITE_FULL" })).toBe("write_failed");
  });

  it("the default kill action SIGKILLs projectd itself", () => {
    const sent: [number, string | number | undefined][] = [];
    const orig = process.kill;
    process.kill = (pid: number, sig?: string | number) => {
      sent.push([pid, sig]);
      return true;
    };
    try {
      new FaultDriver(parseFaultSpec("reply:after_txn1")).at("reply:after_txn1");
    } finally {
      process.kill = orig;
    }
    expect(sent).toEqual([[process.pid, "SIGKILL"]]);
  });
});
