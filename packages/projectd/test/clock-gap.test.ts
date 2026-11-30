// M5-7 (T1, 01 §6, D73, D160-D163): what `int.gap` does to the watchdog. One grace window per child that holds R0, R2,
// R4 and R6 (and nothing else), baselines that restart at the gap, wait expiries that move out by 5 min, wall timers
// that fire once per owner, and the part of a monotonic jump that is not run time. The rungs run over the thread rig
// and a fake clock; the scheduler's `gap()` is what `main.ts` calls on `int.gap`.

import { describe, expect, it } from "vitest";
import { fireDueTimers } from "../src/timers/fire.ts";
import { deferWaitExpiries, GAP_DEFER_MS, GapGrace, gapExcessMs } from "../src/watchdog/gap.ts";
import type { BackendEvent } from "../src/backend/types.ts";
import { type Rig, rig } from "./thread-rig.ts";

const MIN = 60_000;

async function launching(r: Rig) {
  r.s.thread(1);
  r.brief("t1");
  r.sched.kick();
  await r.settle();
}

async function live(r: Rig) {
  await launching(r);
  const b = r.backend("t1");
  b.emit({ type: "agent_start" });
  await r.settle();
  r.sched.tick();
  await r.settle();
  return b;
}

async function tick(r: Rig, ms: number): Promise<void> {
  r.s.clock.advance(ms);
  r.sched.tick();
  await r.settle();
}

/** What `main.ts` does when `detectGap` flags a tick: the gap first, then the tick that saw it. */
async function gap(r: Rig, ms: number): Promise<void> {
  r.s.clock.advance(ms);
  r.sched.gap();
  r.sched.tick();
  await r.settle();
}

const rungs = (r: Rig) =>
  r.s.db
    .prepare("SELECT action FROM audit WHERE action LIKE 'wd.%' ORDER BY id")
    .all()
    .map((a) => (a as { action: string }).action);

const send = async (r: Rig, e: BackendEvent) => {
  r.backend("t1").emit(e);
  await r.settle();
};

describe("one grace window after int.gap (01 §6)", () => {
  it("control: without a gap the same silence is R4", async () => {
    const r = rig();
    await live(r);
    await tick(r, 9 * MIN);
    await tick(r, 2 * MIN);
    expect(rungs(r)).toEqual(["wd.R4"]);
  });

  it("R4: idle time before the gap does not count, and the window ends one idle base after it", async () => {
    const r = rig();
    await live(r);
    await tick(r, 9 * MIN);
    await gap(r, 30_000);
    await tick(r, 9 * MIN);
    expect(rungs(r)).toEqual([]);
    await tick(r, 2 * MIN);
    expect(rungs(r)).toEqual(["wd.R4"]);
  });

  it("R2: an open tool's age restarts at the gap; R2 fires only after the window", async () => {
    const r = rig();
    await live(r);
    await send(r, { type: "tool_start", toolCallId: "c1", toolName: "bash" });
    await tick(r, 4 * MIN);
    await gap(r, 30_000);
    await tick(r, 9 * MIN);
    expect(rungs(r)).toEqual([]);
    await tick(r, 2 * MIN);
    expect(rungs(r)).toEqual(["wd.R2"]);
  });

  it("R6: an open span restarts at the gap", async () => {
    const r = rig();
    await live(r);
    await send(r, { type: "span_start", span: "retry" });
    await tick(r, 9 * MIN);
    await gap(r, 30_000);
    await tick(r, 9 * MIN);
    expect(rungs(r)).toEqual([]);
    await tick(r, 2 * MIN);
    expect(rungs(r)).toEqual(["wd.R6"]);
  });

  it("R0: a gap while launching restarts the start window instead of ending it at once", async () => {
    const r = rig();
    await launching(r);
    await tick(r, 100_000);
    await gap(r, 30_000);
    await tick(r, 9 * MIN);
    expect(rungs(r)).toEqual([]);
    await tick(r, 2 * MIN);
    expect(rungs(r)).toEqual(["wd.R0"]);
  });

  it("windows do not add up: a second gap restarts the window, it does not extend it by another one", async () => {
    const r = rig();
    await live(r);
    await gap(r, 30_000);
    await tick(r, 9 * MIN);
    await gap(r, 30_000);
    await tick(r, 9 * MIN);
    expect(rungs(r)).toEqual([]);
    await tick(r, 2 * MIN);
    expect(rungs(r)).toEqual(["wd.R4"]);
  });

  it("R8 is not held by the window, and active time adds only the monotonic delta", async () => {
    const r = rig();
    await live(r);
    r.s.db.prepare("UPDATE threads SET deadline_ms = 5 * 60000 WHERE id = 't1'").run();
    // A suspend: 30 s of monotonic time, an hour of wall time.
    r.s.clock.advanceWall(60 * MIN);
    await gap(r, 30_000);
    const t = r.s.db.prepare("SELECT active_ms FROM threads WHERE id = 't1'").get() as { active_ms: number };
    expect(t.active_ms).toBe(30_000);
    await tick(r, 5 * MIN);
    expect(rungs(r)).toEqual(["wd.R8c", "wd.R8"]);
  });
});

describe("a tick is evaluated at the time it stood for", () => {
  it("a tick the mailbox runs late does not fire R4 early", async () => {
    const r = rig();
    await live(r);
    r.s.clock.advance(9 * MIN);
    r.sched.tick();
    // The clock moves on before the actor's mailbox gets to the tick (a loaded host).
    r.s.clock.advance(2 * MIN);
    await r.settle();
    expect(rungs(r)).toEqual([]);
    await tick(r, 1);
    expect(rungs(r)).toEqual(["wd.R4"]);
  });
});

describe("the gap's own arithmetic (D162)", () => {
  it("only the monotonic delta beyond one tick is not run time", () => {
    expect(gapExcessMs(30_000, 30_000)).toBe(0);
    expect(gapExcessMs(10_000, 30_000)).toBe(0);
    expect(gapExcessMs(15 * MIN, 30_000)).toBe(15 * MIN - 30_000);
  });

  it("GapGrace: a window from the latest gap, and the start window counts from it", () => {
    const g = new GapGrace();
    expect(g.windowStart(5)).toBe(5);
    g.open(100, 50, undefined);
    expect(g).toMatchObject({ until: 150, windowFrom: 100 });
    expect(g.windowStart(5)).toBe(100);
    expect(g.windowStart(200)).toBe(200);
    g.open(120, 50, undefined);
    expect(g.until).toBe(170);
  });
});

describe("wall-clock work after a gap (01 §6, D163)", () => {
  it("wait expiries due at the gap move to now + 5 min; later ones and other states stay", async () => {
    const r = rig();
    r.s.thread(1);
    r.s.thread(2);
    r.s.thread(3);
    const now = r.s.clock.wallMs();
    const set = r.s.db.prepare("UPDATE threads SET state = ?, wait_expires_at = ? WHERE id = ?");
    set.run("waiting_coordinator", now - 10 * MIN, "t1");
    set.run("waiting_coordinator", now + 10 * MIN, "t2");
    set.run("waiting_operator", now - 10 * MIN, "t3");
    expect(deferWaitExpiries(r.s.db, now)).toBe(1);
    const at = (id: string) =>
      (r.s.db.prepare("SELECT wait_expires_at AS w FROM threads WHERE id = ?").get(id) as { w: number }).w;
    expect([at("t1"), at("t2"), at("t3")]).toEqual([now + GAP_DEFER_MS, now + 10 * MIN, now - 10 * MIN]);
  });

  it("several wake_me timers due during a suspend fire once per owner, in one transaction", () => {
    const r = rig();
    r.s.thread(1);
    r.s.thread(2);
    const now = r.s.clock.wallMs();
    const ins = r.s.db.prepare(
      "INSERT INTO timers (id, owner, target_key, fire_at, status, created_at) VALUES (?, ?, ?, ?, 'open', ?)",
    );
    ins.run("m1", "t1", "none", now + MIN, now);
    ins.run("m2", "t1", "a", now + 2 * MIN, now);
    ins.run("m3", "t1", "b", now + 3 * MIN, now);
    ins.run("m4", "t2", "none", now + MIN, now);
    r.s.db.prepare("UPDATE threads SET state = 'waiting_timer' WHERE id IN ('t1', 't2')").run();
    r.s.clock.advanceWall(60 * MIN);
    const woke: string[] = [];
    const out = fireDueTimers({
      db: r.s.db,
      txns: r.s.txns,
      clock: r.s.clock,
      ids: r.s.ids,
      config: r.s.config,
      onReady: () => woke.push("ready"),
    });
    expect(out.fired).toEqual(["m1", "m2", "m3", "m4"]);
    expect(out.woke.sort()).toEqual(["t1", "t2"]);
    expect(woke).toEqual(["ready"]);
    expect(
      r.s.db.prepare("SELECT count(*) AS n FROM audit WHERE action = 'state.thread' AND detail LIKE '%T15%'").get(),
    ).toMatchObject({ n: 2 });
  });
});
