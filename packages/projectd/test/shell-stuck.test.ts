// T1 (D278, 01 §3.3): the bash stuck detector. The pure detector first, with scripted samples and a monotonic `now`;
// then the whole path on a live thread actor: fake ChildHost samples, the injectable clock, the `shell_stop` frame, the
// `wd.shell_stuck` audit and R2's `due_at` guard.

import { type Frame, FrameDecoder } from "@pp/protocol";
import { describe, expect, it } from "vitest";
import type { GroupSample } from "../src/host/types.ts";
import { BASH_DUE_MARGIN_MS, StuckDetector, type StuckLimits } from "../src/watchdog/shell-stuck.ts";
import { selectRung } from "../src/watchdog/rungs.ts";
import { type Rig, rig } from "./thread-rig.ts";

const SEC = 1000;
const MIN = 60 * SEC;
const TICK = 30 * SEC;
const L: StuckLimits = { afterMs: 10 * MIN, cpuMs: 3 * SEC };

const sample = (pids: number[], cpuMs: number): ReadonlyMap<number, GroupSample> => new Map([[10, { pids, cpuMs }]]);

/** Ticks from `from` (exclusive) to `to` (inclusive); returns the time of the first stuck shell, or undefined. */
function run(
  d: StuckDetector,
  from: number,
  to: number,
  at: (t: number) => ReadonlyMap<number, GroupSample> | undefined,
): number | undefined {
  for (let t = from + TICK; t <= to; t += TICK) {
    if (d.observe(t, at(t), L).length > 0) return t;
  }
  return undefined;
}

describe("StuckDetector (D278)", () => {
  it("a shell with no output, one pid set and almost no CPU is stuck after the window, on the second quiet tick", () => {
    const d = new StuckDetector();
    d.register("r1", 10, "c1", undefined, 0);
    // The first sample is at 30 s, so the window is first full at 630 s; the second quiet tick confirms at 660 s.
    expect(run(d, 0, 650 * SEC, () => sample([10], 100))).toBeUndefined();
    const d2 = new StuckDetector();
    d2.register("r1", 10, "c1", undefined, 0);
    const stuck = d2.observe(TICK, sample([10], 100), L);
    expect(stuck).toEqual([]);
    expect(run(d2, TICK, 20 * MIN, () => sample([10], 100))).toBe(660 * SEC);
  });

  it("reports which shell and how long it was quiet, once", () => {
    const d = new StuckDetector();
    d.register("r1", 10, "c1", undefined, 0);
    let found: ReturnType<StuckDetector["observe"]> = [];
    let t = 0;
    while (found.length === 0 && t < 30 * MIN) {
      t += TICK;
      found = d.observe(t, sample([10], 5), L);
    }
    expect(found).toEqual([{ runId: "r1", pgid: 10, quietS: 600 }]);
    expect(d.observe(t + TICK, sample([10], 5), L)).toEqual([]);
  });

  it("output restarts the window", () => {
    const d = new StuckDetector();
    d.register("r1", 10, "c1", undefined, 0);
    const outputAt = 500 * SEC;
    let stuckAt: number | undefined;
    for (let t = TICK; t <= 30 * MIN && stuckAt === undefined; t += TICK) {
      if (t === 510 * SEC) d.output("r1", 10, 42, outputAt);
      if (d.observe(t, sample([10], 5), L).length > 0) stuckAt = t;
    }
    // The first sample that carries the bytes is at 510 s; the window is full 10 min later, confirmed one tick after.
    expect(stuckAt).toBe(1140 * SEC);
  });

  it("a changed process set restarts the window", () => {
    const d = new StuckDetector();
    d.register("r1", 10, "c1", undefined, 0);
    const at = (t: number) => sample(t < 400 * SEC ? [10] : [10, 11], 5);
    expect(run(d, 0, 30 * MIN, at)).toBe(1050 * SEC);
  });

  it("CPU above the quiet rate keeps the shell alive; a trickle below it does not", () => {
    // 3 s over 10 min is 150 ms per 30 s tick.
    const busy = new StuckDetector();
    busy.register("r1", 10, "c1", undefined, 0);
    expect(run(busy, 0, 60 * MIN, (t) => sample([10], (t / TICK) * 200))).toBeUndefined();
    const idle = new StuckDetector();
    idle.register("r1", 10, "c1", undefined, 0);
    // An idle dev server: 100 ms per tick is 2 s per 10 min.
    expect(run(idle, 0, 60 * MIN, (t) => sample([10], (t / TICK) * 100))).toBe(660 * SEC);
  });

  it("a failed sample is never quiet and restarts the window", () => {
    const d = new StuckDetector();
    d.register("r1", 10, "c1", undefined, 0);
    expect(run(d, 0, 30 * MIN, () => undefined)).toBeUndefined();
    // After 30 min of failures the window starts again at the first good sample.
    expect(run(d, 30 * MIN, 60 * MIN, () => sample([10], 5))).toBe(30 * MIN + 660 * SEC);
  });

  it("an explicit timeout is a declared wait: the detector is off and due_at is start + timeout", () => {
    const d = new StuckDetector();
    d.register("r1", 10, "c1", 3600, 5 * SEC);
    expect(d.armed()).toEqual([]);
    expect(run(d, 0, 2 * 3600 * SEC, () => sample([10], 5))).toBeUndefined();
    expect(d.dueAt("r1", L).get("c1")).toBe(5 * SEC + 3600 * SEC);
  });

  it("due_at is the last activity plus stuck_after, and the stop time once stuck", () => {
    const d = new StuckDetector();
    d.register("r1", 10, "c1", undefined, 0);
    expect(d.dueAt("r1", L).get("c1")).toBe(10 * MIN);
    d.output("r1", 10, 1, 100 * SEC);
    expect(d.dueAt("r1", L).get("c1")).toBe(100 * SEC + 10 * MIN);
    const stuckAt = run(d, 0, 40 * MIN, () => sample([10], 5));
    expect(stuckAt).toBeDefined();
    expect(d.dueAt("r1", L).get("c1")).toBe(stuckAt);
    expect(d.dueAt("other", L).size).toBe(0);
  });

  it("a gap restarts every window; removal and keepOnly forget a shell", () => {
    const d = new StuckDetector();
    d.register("r1", 10, "c1", undefined, 0);
    run(d, 0, 9 * MIN, () => sample([10], 5));
    d.rebase(9 * MIN);
    expect(run(d, 9 * MIN, 9 * MIN + 650 * SEC, () => sample([10], 5))).toBeUndefined();
    d.keepOnly(new Set());
    expect(d.armed()).toEqual([]);
    d.register("r1", 10, "c1", undefined, 0);
    d.remove("r1", 10);
    expect(d.armed()).toEqual([]);
  });

  it("only cumulative bytes count: a late or repeated report changes nothing", () => {
    const d = new StuckDetector();
    d.register("r1", 10, "c1", undefined, 0);
    d.output("r1", 10, 50, 100 * SEC);
    d.output("r1", 10, 50, 900 * SEC);
    d.output("r1", 10, 20, 900 * SEC);
    expect(d.dueAt("r1", L).get("c1")).toBe(100 * SEC + 10 * MIN);
  });
});

describe("selectRung: R2 for bash (D278)", () => {
  const limits = {
    startWindowMs: 2 * MIN,
    idleMs: 10 * MIN,
    perToolMs: 20 * MIN,
    spanMs: 10 * MIN,
    checkpointLeadMs: 15 * MIN,
  };
  const base = {
    now: 100 * MIN,
    limits,
    runState: "streaming" as const,
    pgidAlive: true,
    windowStartedAt: 90 * MIN,
    graceUntil: 0,
    elapsedMs: 0,
    deadlineMs: 8 * 60 * MIN,
    steer: { extensions: 0, sentPeriod: null },
    cap: null,
    oldestToolAt: 50 * MIN,
    spanAt: null,
    lastEventAt: 99 * MIN,
  };

  it("a registered bash call is not on the wall clock, however long it has been open", () => {
    expect(selectRung({ ...base, perToolAt: null, bashDueAt: 150 * MIN })).toBeNull();
    // And it is an open tool, so idle cannot fire under it either.
    expect(selectRung({ ...base, lastEventAt: 0, perToolAt: null, bashDueAt: 150 * MIN })).toBeNull();
  });

  it("fires only a minute past its due_at, when the package did not act", () => {
    expect(selectRung({ ...base, perToolAt: null, bashDueAt: base.now - BASH_DUE_MARGIN_MS })).toBeNull();
    expect(selectRung({ ...base, perToolAt: null, bashDueAt: base.now - BASH_DUE_MARGIN_MS - 1 })).toBe("R2");
  });

  it("any other tool, and a bash call with no shell, keep the plain wall clock", () => {
    expect(selectRung({ ...base, perToolAt: 70 * MIN, bashDueAt: null })).toBe("R2");
    expect(selectRung({ ...base, perToolAt: 90 * MIN, bashDueAt: null })).toBeNull();
    expect(selectRung(base)).toBe("R2");
  });
});

/** The frames projectd wrote to the child's agent stream. */
function agentFrames(r: Rig, runId: string): Frame[] {
  const frames: Frame[] = [];
  const dec = new FrameDecoder();
  r.host.child(runId).agentIn.on("data", (b: Buffer) => frames.push(...dec.push(b)));
  return frames;
}

async function liveBash(r: Rig, o: { timeoutS?: number; toolName?: string } = {}) {
  r.s.thread(1, { type: "code", workspace: { kind: "none", status: "active" } });
  r.brief("t1");
  r.sched.kick();
  await r.settle();
  const b = r.backend("t1");
  b.emit({ type: "agent_start" });
  await r.settle();
  r.sched.tick();
  await r.settle();
  const actor = r.sched.actor("t1");
  if (actor === undefined) throw new Error("no actor");
  const frames = agentFrames(r, actor.runId);
  b.emit({ type: "tool_start", toolCallId: "c1", toolName: o.toolName ?? "bash" });
  await r.settle();
  const g = r.host.addShell();
  const reg = await r.shells.shellStart(actor.runId, {
    tool_call_id: "c1",
    pgid: g.pgid,
    ...(o.timeoutS === undefined ? {} : { timeout_s: o.timeoutS }),
  });
  expect(reg).toEqual({ ok: true, r: {} });
  return { b, actor, g, frames };
}

async function tick(r: Rig, ms = TICK): Promise<void> {
  r.s.clock.advance(ms);
  r.sched.tick();
  await r.settle();
}

const stopsOf = (frames: Frame[]) => frames.filter((f) => f.t === "evt" && f.m === "shell_stop");

describe("the stuck detector on a live thread (fake ChildHost, injectable clock)", () => {
  it("sends shell_stop and audits wd.shell_stuck once the shell has been quiet for the window; the run goes on", async () => {
    const r = rig();
    const { frames, g } = await liveBash(r);
    for (let i = 0; i < 20; i++) await tick(r);
    expect(stopsOf(frames)).toEqual([]);
    await tick(r, TICK);
    await tick(r, TICK);
    const stops = stopsOf(frames);
    expect(stops).toHaveLength(1);
    expect(stops[0]).toMatchObject({ p: { pgid: g.pgid, reason: "stuck", quiet_s: 600 } });
    expect(r.s.audit("wd.shell_stuck")).toHaveLength(1);
    expect(r.s.audit("wd.shell_stuck")[0]?.detail).toMatchObject({ pgid: g.pgid, quiet_s: 600 });
    // Not a rung of the ladder: no restart, no stop, the thread is still running.
    expect(r.s.db.prepare("SELECT state, restarts_used FROM threads WHERE id = 't1'").get()).toEqual({
      state: "running",
      restarts_used: 0,
    });
    await tick(r);
    await tick(r);
    expect(stopsOf(frames)).toHaveLength(1);
  });

  it("output reported by the package keeps the shell alive", async () => {
    const r = rig();
    const { actor, frames, g } = await liveBash(r);
    let bytes = 0;
    for (let i = 0; i < 60; i++) {
      if (i % 10 === 0) r.shells.shellOutput(actor.runId, { pgid: g.pgid, bytes: (bytes += 10) });
      await tick(r);
    }
    expect(stopsOf(frames)).toEqual([]);
  });

  it("CPU use, or a process joining the group, keeps the shell alive", async () => {
    const r = rig();
    const { frames, g } = await liveBash(r);
    for (let i = 0; i < 60; i++) {
      r.host.burn(g.pgid, 200);
      await tick(r);
    }
    expect(stopsOf(frames)).toEqual([]);
    for (let i = 0; i < 60; i++) {
      if (i % 15 === 0) r.host.fork(g.pgid);
      await tick(r);
    }
    expect(stopsOf(frames)).toEqual([]);
  });

  it("an explicit timeout disarms the detector, and a failing sample never reads as quiet", async () => {
    const declared = rig();
    const a = await liveBash(declared, { timeoutS: 3600 });
    for (let i = 0; i < 40; i++) await tick(declared);
    expect(stopsOf(a.frames)).toEqual([]);
    const failing = rig();
    const b = await liveBash(failing);
    failing.host.failSample = true;
    for (let i = 0; i < 60; i++) await tick(failing);
    expect(stopsOf(b.frames)).toEqual([]);
  });

  it("R2 does not judge a registered bash call by the per-tool wall clock, nor does idle", async () => {
    const r = rig();
    const { b, g } = await liveBash(r);
    // 30 min of ticks with the shell busy: past `per_tool` (20 min for code), but no rung fires.
    for (let i = 0; i < 60; i++) {
      r.host.burn(g.pgid, 200);
      await tick(r);
    }
    expect(r.s.audit("wd.R2")).toEqual([]);
    expect(r.s.audit("wd.R4")).toEqual([]);
    expect(b.trace.filter((t) => t.kind === "call" && t.method === "abort")).toHaveLength(0);
  });

  it("R2 fires a minute past due_at when the package did not act on shell_stop", async () => {
    const r = rig();
    const { frames } = await liveBash(r);
    let fired = false;
    for (let i = 0; i < 40 && !fired; i++) {
      await tick(r);
      fired = r.s.audit("wd.R2").length > 0;
    }
    expect(fired).toBe(true);
    expect(stopsOf(frames)).toHaveLength(1);
    // Stuck at 660 s, due_at = then, R2 on the first tick more than 60 s later (690 s is not, 720 s is).
    expect(r.s.audit("wd.shell_stuck")[0]?.detail).toMatchObject({ quiet_s: 600 });
    expect(r.s.audit("wd.R2")).toHaveLength(1);
  });

  it("a bash call with no registered shell, and any other tool, keep the per-tool wall clock", async () => {
    const r = rig();
    r.s.thread(1, { type: "code", workspace: { kind: "none", status: "active" } });
    r.brief("t1");
    r.sched.kick();
    await r.settle();
    const b = r.backend("t1");
    b.emit({ type: "agent_start" });
    await r.settle();
    r.sched.tick();
    await r.settle();
    b.emit({ type: "tool_start", toolCallId: "c9", toolName: "bash" });
    await r.settle();
    for (let i = 0; i < 50; i++) await tick(r);
    expect(r.s.audit("wd.R2")).toHaveLength(1);
  });
});
