// M4-1 (T1): the thread transition table (01 §1.3). Table-driven over every row and every state: a row applies only
// to its `from` states and leads only to its `to` states; anything else is `E_STATE` and changes nothing. The code
// table is also checked against the doc's table, so the two cannot drift.

import { readFileSync } from "node:fs";
import { PpError } from "@pp/protocol";
import { describe, expect, it } from "vitest";
import {
  THREAD_STATES,
  type ThreadState,
  TRANSITION_IDS,
  TRANSITIONS,
  type TransitionId,
} from "../src/thread/machine.ts";
import { transitionThread } from "../src/thread/state.ts";
import { threadStore } from "./thread-fixture.ts";

function codeOf(fn: () => unknown): string | null {
  try {
    fn();
    return null;
  } catch (err) {
    if (err instanceof PpError) return err.code;
    throw err;
  }
}

describe("thread transition table (01 §1.3)", () => {
  it("every row × every state: legal moves commit and audit, illegal ones are E_STATE", () => {
    const s = threadStore();
    let seq = 0;
    let checked = 0;
    for (const id of TRANSITION_IDS) {
      const row = TRANSITIONS[id];
      for (const from of THREAD_STATES) {
        for (const to of THREAD_STATES) {
          const tid = s.thread(++seq, { state: from });
          const legal = row.from.includes(from) && row.to.includes(to);
          const before = s.audit("state.thread").length;
          const code = codeOf(() =>
            s.txns.tx("run_end", (db) => transitionThread(db, s.clock, { threadId: tid, row: id, to, cause: "x" })),
          );
          checked++;
          if (!legal) {
            expect(code, `${id} ${from}→${to}`).toBe("E_STATE");
            expect(s.state(tid).state).toBe(from);
            continue;
          }
          expect(code, `${id} ${from}→${to}`).toBeNull();
          expect(s.state(tid)).toMatchObject({ state: to, state_cause: "x" });
          const audits = s.audit("state.thread").slice(before);
          if (from === to) expect(audits).toEqual([]);
          else expect(audits).toEqual([{ subject: tid, detail: { from, to, cause: `${id}:x` } }]);
        }
      }
    }
    expect(checked).toBe(TRANSITION_IDS.length * THREAD_STATES.length ** 2);
  });

  it("T1 creates a thread: it applies to no existing state", () => {
    expect(TRANSITIONS.T1.from).toEqual([]);
    expect(TRANSITIONS.T1.to).toEqual(["queued"]);
  });

  it("an unknown thread is E_NOT_FOUND", () => {
    const s = threadStore();
    expect(
      codeOf(() =>
        s.txns.tx("admit", (db) => transitionThread(db, s.clock, { threadId: "t9", row: "T2", to: "running" })),
      ),
    ).toBe("E_NOT_FOUND");
  });

  it("terminal states keep their time; `ready` takes the given ready_at", () => {
    const s = threadStore();
    const a = s.thread(1, { state: "running" });
    s.txns.tx("run_end", (db) => transitionThread(db, s.clock, { threadId: a, row: "T9", to: "done" }));
    expect(s.db.prepare("SELECT terminal_at, closed_at FROM threads WHERE id = ?").get(a)).toEqual({
      terminal_at: s.clock.wallMs(),
      closed_at: null,
    });
    const b = s.thread(2, { state: "stalled" });
    s.txns.tx("run_end", (db) =>
      transitionThread(db, s.clock, { threadId: b, row: "T13", to: "ready", readyAt: s.clock.wallMs() + 5000 }),
    );
    expect(s.state(b).ready_at).toBe(s.clock.wallMs() + 5000);
  });
});

describe("waiting_coordinator entry (D108, D72)", () => {
  const enter = (s: ReturnType<typeof threadStore>, tid: string) =>
    s.txns.tx("run_end", (db) =>
      transitionThread(db, s.clock, {
        threadId: tid,
        row: "T9",
        to: "waiting_coordinator",
        coordinatorExpiryMs: 60_000,
      }),
    );
  const expiry = (s: ReturnType<typeof threadStore>, tid: string) =>
    (s.db.prepare("SELECT wait_expires_at AS w FROM threads WHERE id = ?").get(tid) as { w: number | null }).w;

  it("clears wait_expires_at, so the digest delivery starts the clock", () => {
    const s = threadStore();
    const t = s.thread(1, { state: "running" });
    s.db.prepare("UPDATE threads SET wait_expires_at = 1 WHERE id = ?").run(t);
    enter(s, t);
    expect(expiry(s, t)).toBeNull();
  });

  it("fault: the expiry starts at entry", () => {
    const s = threadStore();
    const t = s.thread(1, { state: "running" });
    s.db.prepare("UPDATE project SET fault_class = 'auth'").run();
    enter(s, t);
    expect(expiry(s, t)).toBe(s.clock.wallMs() + 60_000);
  });

  it("capped: no expiry, the wait lasts until the cap no longer applies (D294)", () => {
    const s = threadStore();
    const t = s.thread(1, { state: "running" });
    s.db.prepare("UPDATE project SET capped = 1").run();
    enter(s, t);
    expect(expiry(s, t)).toBeNull();
  });
});

/** The 01 §1.3 table rows: id, the From and To cells. */
function docRows(): Map<string, { from: Set<ThreadState>; to: Set<ThreadState>; owner: string }> {
  const text = readFileSync(new URL("../../../docs/design/01-runtime.md", import.meta.url), "utf8");
  const section = text.slice(text.indexOf("### 1.3 Transition table"), text.indexOf("### 1.4"));
  const out = new Map<string, { from: Set<ThreadState>; to: Set<ThreadState>; owner: string }>();
  const states = (cell: string) => {
    const found = new Set<ThreadState>();
    for (const m of cell.matchAll(/`([a-z_]+)(?:[/(][^`]*)?`/g)) {
      const s = m[1] as ThreadState;
      if ((THREAD_STATES as readonly string[]).includes(s)) found.add(s);
    }
    return found;
  };
  for (const line of section.split("\n")) {
    const cells = line.split("|").map((c) => c.trim());
    const id = cells[1];
    if (id === undefined || !/^T\d+b?$/.test(id)) continue;
    const fromCell = cells[2] ?? "";
    const from =
      fromCell === "—"
        ? new Set<ThreadState>()
        : fromCell === "any non-terminal"
          ? new Set(THREAD_STATES.filter((s) => !["done", "failed", "cancelled", "closed"].includes(s)))
          : states(fromCell);
    const toCell = cells[6] ?? "";
    const to = toCell.includes("unchanged") ? from : states(toCell);
    out.set(id, { from, to, owner: cells[7] ?? "" });
  }
  return out;
}

describe("the code table is the doc table", () => {
  const doc = docRows();

  it("has the same rows", () => {
    expect([...doc.keys()]).toEqual([...TRANSITION_IDS]);
  });

  it.each(TRANSITION_IDS.map((id) => [id]))("%s: same From states, doc To states covered, same owner", (id) => {
    const d = doc.get(id);
    const row = TRANSITIONS[id as TransitionId];
    if (d === undefined) throw new Error(`${id} is not in 01 §1.3`);
    expect([...row.from].sort()).toEqual([...d.from].sort());
    for (const s of d.to) expect(row.to, `${id} → ${s}`).toContain(s);
    expect([...row.owner].sort().join("/")).toBe(d.owner.split("/").sort().join("/"));
  });
});
