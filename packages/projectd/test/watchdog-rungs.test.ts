// M5-2 (T1): the tick, signals, limits and rungs R0-R8c of 01 §3.1-§3.3 over FakeBackend and a fake clock. Each rung has
// its own case; first-match order is checked on the pure table and on a real actor with two guards true at once. The
// rungs only REQUEST a stop here: the assertions read `pending_action` (the claim and its successor) and the audit rows,
// not the stop's later steps (M5-3).

import { TOOLS } from "@pp/protocol";
import { describe, expect, it } from "vitest";
import { watchdogLimits } from "../src/watchdog/limits.ts";
import { type RungInput, selectRung } from "../src/watchdog/rungs.ts";
import type { FakeBackend } from "../src/testing/fake-backend.ts";
import type { BackendEvent } from "../src/backend/types.ts";
import { type Rig, rig } from "./thread-rig.ts";

const MIN = 60_000;
const USAGE = (cost_micros: number): BackendEvent => ({
  type: "turn_end",
  usage: { input_tokens: 1, output_tokens: 1, cache_tokens: 0, cost_micros },
});

/** A `readonly` thread with a run streaming; the first tick sets the active-time baseline. */
async function live(r: Rig) {
  r.s.thread(1);
  r.brief("t1");
  r.sched.kick();
  await r.settle();
  const b = r.backend("t1");
  b.emit({ type: "agent_start" });
  await r.settle();
  r.sched.tick();
  await r.settle();
  return b;
}

/** Events are inputs of the actor's mailbox and are stamped when handled: settle before the clock moves. */
async function send(r: Rig, b: FakeBackend, ...events: BackendEvent[]): Promise<void> {
  for (const e of events) b.emit(e);
  await r.settle();
}

/** One tick `ms` after the last, run to quiescence. */
async function tick(r: Rig, ms: number): Promise<void> {
  r.s.clock.advance(ms);
  r.sched.tick();
  await r.settle();
}

const pending = (r: Rig) =>
  (
    r.s.db
      .prepare("SELECT pending_action AS p FROM thread_runs WHERE thread_id = 't1' ORDER BY started_at DESC")
      .get() as { p: string | null }
  ).p;
const row = (r: Rig) =>
  r.s.db
    .prepare(
      "SELECT state, active_ms, deadline_ms, extensions, steer_sent_period, restarts_used FROM threads WHERE id = 't1'",
    )
    .get() as {
    state: string;
    active_ms: number;
    deadline_ms: number;
    extensions: number;
    steer_sent_period: number | null;
    restarts_used: number;
  };
const rungs = (r: Rig) =>
  r.s.db
    .prepare("SELECT action, detail FROM audit WHERE action LIKE 'wd.%' ORDER BY id")
    .all()
    .map((a) => {
      const x = a as { action: string; detail: string };
      return `${x.action}>${(JSON.parse(x.detail) as { successor: string }).successor}`;
    });
const steers = (b: { trace: readonly { kind: string; method?: string }[] }) =>
  b.trace.filter((t) => t.kind === "call" && t.method === "steer").length;

// D275: no cost cap is the default, so the R7 tests set the dollar caps they test (the pre-D275 defaults).
const CAPS = { config: { cost: { project_cap: 20, thread_cap: 5 } } };

describe("selectRung: 01 §3.3 first match wins, in table order", () => {
  // The `readonly` defaults of 01 §3.2 (the config test below pins them against the loader).
  const limits = {
    startWindowMs: 2 * MIN,
    idleMs: 10 * MIN,
    perToolMs: 5 * MIN,
    spanMs: 10 * MIN,
    checkpointLeadMs: 10 * MIN,
  };
  const base: RungInput = {
    now: 100 * MIN,
    limits,
    runState: "streaming",
    pgidAlive: true,
    windowStartedAt: 99 * MIN,
    graceUntil: 0,
    elapsedMs: 0,
    deadlineMs: 60 * MIN,
    steer: { extensions: 0, sentPeriod: null },
    cap: null,
    oldestToolAt: null,
    spanAt: null,
    lastEventAt: 100 * MIN,
  };
  const all: RungInput = {
    ...base,
    runState: "dispatching",
    pgidAlive: false,
    windowStartedAt: 0,
    elapsedMs: 70 * MIN,
    cap: "thread",
    oldestToolAt: 0,
    spanAt: 0,
    lastEventAt: 0,
  };

  it("every guard true: R1 first, and each rung drops out in turn down to R4", () => {
    expect(selectRung(all)).toBe("R1");
    expect(selectRung({ ...all, pgidAlive: true })).toBe("R0");
    expect(selectRung({ ...all, pgidAlive: true, windowStartedAt: 100 * MIN })).toBe("R8");
    const live = { ...all, pgidAlive: true, runState: "streaming" as const };
    expect(selectRung(live)).toBe("R8");
    expect(selectRung({ ...live, elapsedMs: 55 * MIN })).toBe("R8c");
    expect(selectRung({ ...live, elapsedMs: 55 * MIN, steer: { extensions: 0, sentPeriod: 0 } })).toBe("R7");
    expect(selectRung({ ...live, elapsedMs: 0, cap: null })).toBe("R2");
    expect(selectRung({ ...live, elapsedMs: 0, cap: null, oldestToolAt: null })).toBe("R6");
    expect(selectRung({ ...live, elapsedMs: 0, cap: null, oldestToolAt: null, spanAt: null })).toBe("R4");
  });

  it("R4 needs no open tool and no open span; R2 and R6 are the age of the oldest", () => {
    const idle = { ...base, lastEventAt: 100 * MIN - limits.idleMs - 1 };
    expect(selectRung(idle)).toBe("R4");
    expect(selectRung({ ...idle, oldestToolAt: 99 * MIN })).toBeNull();
    expect(selectRung({ ...idle, spanAt: 99 * MIN })).toBeNull();
    expect(selectRung({ ...base, oldestToolAt: 100 * MIN - limits.perToolMs - 1 })).toBe("R2");
    expect(selectRung({ ...base, oldestToolAt: 100 * MIN - limits.perToolMs })).toBeNull();
    expect(selectRung({ ...base, spanAt: 100 * MIN - limits.spanMs - 1 })).toBe("R6");
  });

  it("the grace window holds R0, R2, R4 and R6 but not R1, R8 or R7 (01 §6)", () => {
    const g = { ...all, graceUntil: 1000 * MIN };
    expect(selectRung({ ...g, pgidAlive: false })).toBe("R1");
    expect(selectRung({ ...g, pgidAlive: true })).toBe("R8");
    expect(selectRung({ ...g, pgidAlive: true, elapsedMs: 0 })).toBe("R7");
    expect(selectRung({ ...g, pgidAlive: true, elapsedMs: 0, cap: null })).toBeNull();
  });

  it("R8c needs `streaming`, a lead, and an unsent steer for this period (D76)", () => {
    const near = { ...base, elapsedMs: 55 * MIN };
    expect(selectRung(near)).toBe("R8c");
    expect(selectRung({ ...near, runState: "dispatching" })).toBeNull();
    expect(selectRung({ ...near, steer: { extensions: 1, sentPeriod: 1 } })).toBeNull();
    expect(selectRung({ ...near, steer: { extensions: 1, sentPeriod: 0 } })).toBe("R8c");
    expect(selectRung({ ...near, limits: { ...limits, checkpointLeadMs: null } })).toBeNull();
  });

  it("idle limit = idle base × the thinking factor: ×1 at medium, ×2 at xhigh (D19)", () => {
    const toml = (level: string) =>
      `[models.thinking]\nreadonly = "${level}"\ncode = "${level}"\ncoordinator = "${level}"\n`;
    const at = (level: string) => watchdogLimits(rig({ toml: toml(level) }).s.config, "readonly").idleMs;
    expect(at("medium")).toBe(10 * MIN);
    expect(at("high")).toBe(15 * MIN);
    expect(at("xhigh")).toBe(20 * MIN);
    expect(watchdogLimits(rig().s.config, "coordinator").idleMs).toBe(3 * MIN);
    expect(watchdogLimits(rig().s.config, "code").perToolMs).toBe(20 * MIN);
    expect(watchdogLimits(rig().s.config, "readonly")).toEqual({
      startWindowMs: 2 * MIN,
      idleMs: 10 * MIN,
      perToolMs: 5 * MIN,
      spanMs: 10 * MIN,
      checkpointLeadMs: 10 * MIN,
    });
  });
});

describe("rungs on a live thread actor (fake clock)", () => {
  it("R1: the process is gone and nothing said so: a counted resume, noticed on the tick", async () => {
    const r = rig();
    await live(r);
    const run = r.s.db.prepare("SELECT id, pid FROM thread_runs WHERE thread_id = 't1'").get() as {
      id: string;
      pid: number;
    };
    r.host.exit(run.pid);
    await tick(r, 30_000);
    expect(rungs(r)).toEqual(["wd.R1>resume"]);
    expect(row(r).restarts_used).toBe(1);
    expect(r.runs("t1")[0]).toMatchObject({ run_state: "ended", end_cause: "R1" });
  });

  it("R0: no agent_start inside the start window: a counted resume", async () => {
    const r = rig();
    r.s.thread(1);
    r.brief("t1");
    r.sched.kick();
    await r.settle();
    await tick(r, 119_000);
    expect(rungs(r)).toEqual([]);
    await tick(r, 2_000);
    expect(rungs(r)).toEqual(["wd.R0>resume"]);
    expect(row(r).restarts_used).toBe(1);
    expect(r.runs("t1")[0]).toMatchObject({ run_state: "ended", end_cause: "R0" });
  });

  it("R2: the oldest non-exempt open tool past the per-tool limit requests a counted resume; exempt role tools never", async () => {
    const r = rig();
    const b = await live(r);
    const role = Object.keys(TOOLS)[0] as string;
    await send(r, b, { type: "tool_start", toolCallId: "role", toolName: role });
    await tick(r, 4 * MIN);
    await send(r, b, { type: "tool_start", toolCallId: "c1", toolName: "bash" });
    await tick(r, 4 * MIN);
    expect(pending(r)).toBeNull();
    await tick(r, 2 * MIN);
    expect(pending(r)).toBe("stop_run:resume:R2:counted");
    expect(rungs(r)).toEqual(["wd.R2>resume:R2:counted"]);
  });

  it("R4: idle past base × factor requests a resume, free once the run made progress and free resumes remain", async () => {
    const r = rig();
    const b = await live(r);
    await tick(r, 9 * MIN);
    expect(pending(r)).toBeNull();
    await send(r, b, { type: "tool_start", toolCallId: "c1", toolName: "bash" });
    await send(r, b, { type: "tool_end", toolCallId: "c1", isError: false });
    await tick(r, 9 * MIN);
    expect(pending(r)).toBeNull();
    await tick(r, 2 * MIN);
    expect(pending(r)).toBe("stop_run:resume:R4:free");
  });

  it("R4 without progress is counted", async () => {
    const r = rig();
    await live(r);
    await tick(r, 11 * MIN);
    expect(pending(r)).toBe("stop_run:resume:R4:counted");
  });

  it("R6: an open retry or compaction span past the span limit; free when eligible, else counted", async () => {
    const r = rig();
    const b = await live(r);
    await send(r, b, { type: "span_start", span: "retry" });
    await tick(r, 9 * MIN);
    expect(pending(r)).toBeNull();
    await tick(r, 2 * MIN);
    expect(pending(r)).toBe("stop_run:resume:R6:counted");
    const r2 = rig();
    const b2 = await live(r2);
    await send(r2, b2, { type: "message_end", stopReason: "stop", errorMessage: null });
    await send(r2, b2, { type: "span_start", span: "compaction" });
    await tick(r2, 11 * MIN);
    expect(pending(r2)).toBe("stop_run:resume:R6:free");
  });

  it("R6 and R4 on one tick: R6 wins (table order)", async () => {
    const r = rig();
    const b = await live(r);
    await send(r, b, { type: "span_start", span: "retry" });
    await tick(r, 11 * MIN);
    expect(rungs(r)).toEqual(["wd.R6>resume:R6:counted"]);
  });

  it("R8: the first deadline extends in place (+50 % of the type deadline), no action; the second asks the operator", async () => {
    const r = rig();
    const b = await live(r);
    const deadline = row(r).deadline_ms; // the fixture's 1 h
    // Stay busy so no idle or checkpoint rung is in the way: one event per 5 min, steer already sent.
    r.s.db.prepare("UPDATE threads SET steer_sent_period = 0 WHERE id = 't1'").run();
    for (let t = 0; t < deadline; t += 5 * MIN) {
      await send(r, b, { type: "activity", piType: "message_update" });
      await tick(r, 5 * MIN);
    }
    const extended = row(r);
    expect(extended.extensions).toBe(1);
    expect(extended.deadline_ms).toBe(deadline + 120 * MIN); // 50 % of the readonly type deadline (4 h, D277)
    expect(pending(r)).toBeNull();
    expect(rungs(r)).toEqual(["wd.R8>extend"]);
    expect(b.trace.filter((t) => t.kind === "call" && ["abort", "clear_queue"].includes(t.method)).length).toBe(0);
    r.s.db.prepare("UPDATE threads SET active_ms = deadline_ms, steer_sent_period = 1 WHERE id = 't1'").run();
    await send(r, b, { type: "activity", piType: "message_update" });
    await tick(r, 5 * MIN);
    expect(pending(r)).toBe("stop_run:wait:waiting_operator:deadline");
  });

  it("R8c: one checkpoint_steer per deadline period; it holds nothing; a new period steers again", async () => {
    const r = rig();
    const b = await live(r);
    const lead = 10 * MIN;
    const deadline = row(r).deadline_ms;
    r.s.db.prepare("UPDATE threads SET active_ms = ? WHERE id = 't1'").run(deadline - lead - 1_000);
    await tick(r, 2_000);
    expect(steers(b)).toBe(1);
    expect(row(r).steer_sent_period).toBe(0);
    expect(pending(r)).toBeNull();
    for (let i = 0; i < 3; i++) {
      await send(r, b, { type: "activity", piType: "message_update" });
      await tick(r, 30_000);
    }
    expect(steers(b)).toBe(1);
    expect(rungs(r)).toEqual(["wd.R8c>checkpoint_steer"]);
    // The automatic extension starts a new period: extensions 1 ≠ steer_sent_period 0.
    r.s.db.prepare("UPDATE threads SET extensions = 1, deadline_ms = deadline_ms + ? WHERE id = 't1'").run(MIN * 120);
    r.s.db.prepare("UPDATE threads SET active_ms = ? WHERE id = 't1'").run(deadline + 120 * MIN - lead + 1_000);
    await send(r, b, { type: "activity", piType: "message_update" });
    await tick(r, 1_000);
    expect(steers(b)).toBe(2);
  });

  it("R7: a thread past its cost cap at a turn_end asks the operator, on that turn, not at the next tick", async () => {
    const r = rig(CAPS);
    const b = await live(r);
    await send(r, b, USAGE(1_000_000));
    await r.settle();
    expect(pending(r)).toBeNull();
    await send(r, b, USAGE(5_000_000));
    await r.settle();
    expect(pending(r)).toBe("stop_run:wait:waiting_operator:thread_cost");
  });

  it("R7: a raised thread cap (cap_raises) moves the line; the project cap sends the thread to wait:ready(capped)", async () => {
    const r = rig(CAPS);
    r.s.thread(1, { capRaises: 1 });
    r.s.thread(2);
    r.brief("t1");
    r.sched.kick();
    await r.settle();
    const b = r.backend("t1");
    await send(r, b, { type: "agent_start" });
    await send(r, b, USAGE(6_000_000));
    await r.settle();
    expect(pending(r)).toBeNull(); // 6 < 5 × 2
    // The rest of the project's 24 h spend, from another thread, brings the window to the project cap ($20).
    const dispatch = (r.s.db.prepare("SELECT id FROM dispatches LIMIT 1").get() as { id: string }).id;
    r.s.db
      .prepare(
        `INSERT INTO usage (dispatch_id, thread_id, turn, input_tokens, output_tokens, cost_micros, at)
         VALUES (?, 't2', 99, 1, 1, 14_000_000, ?)`,
      )
      .run(dispatch, r.s.clock.wallMs());
    await send(r, b, USAGE(1));
    await r.settle();
    expect(pending(r)).toBe("stop_run:wait:ready:capped");
  });

  it("threads have no turn cap (D1): 200 turns end no run", async () => {
    const r = rig();
    const b = await live(r);
    for (let i = 0; i < 200; i++) await send(r, b, USAGE(0));
    await tick(r, 30_000);
    expect(pending(r)).toBeNull();
    expect(rungs(r)).toEqual([]);
    expect(row(r).state).toBe("running");
  });

  it("first match on a real actor: R8 beats R2 and R4 when all three hold; R7 beats R2", async () => {
    const r = rig();
    const b = await live(r);
    r.s.db.prepare("UPDATE threads SET steer_sent_period = 1, extensions = 1 WHERE id = 't1'").run();
    await send(r, b, { type: "tool_start", toolCallId: "c1", toolName: "bash" });
    await tick(r, 4 * MIN);
    r.s.db.prepare("UPDATE threads SET active_ms = deadline_ms WHERE id = 't1'").run();
    await tick(r, 3 * MIN);
    expect(pending(r)).toBe("stop_run:wait:waiting_operator:deadline");
    const r2 = rig(CAPS);
    const b2 = await live(r2);
    await send(r2, b2, { type: "tool_start", toolCallId: "c1", toolName: "bash" });
    // No tick while the tool ages past its limit, so R2 and R7 are both true at the turn_end that trips the cap.
    r2.s.clock.advance(6 * MIN);
    await send(r2, b2, USAGE(9_000_000));
    expect(rungs(r2)).toEqual(["wd.R7>wait:waiting_operator:thread_cost"]);
  });

  it("a second tick on the same condition is a no-op (FS-2): one claim, one audit row", async () => {
    const r = rig();
    const b = await live(r);
    await send(r, b, { type: "tool_start", toolCallId: "c1", toolName: "bash" });
    await tick(r, 6 * MIN);
    await tick(r, 30_000);
    await tick(r, 30_000);
    expect(rungs(r)).toEqual(["wd.R2>resume:R2:counted"]);
    expect(b.trace.filter((t) => t.kind === "call" && t.method === "abort")).toHaveLength(1);
  });
});

describe("active time (01 §6)", () => {
  it("accrues the monotonic delta while running or stalled and stops in every other state (P49)", async () => {
    const r = rig();
    const b = await live(r);
    await send(r, b, { type: "activity", piType: "message_update" });
    await tick(r, 30_000);
    await tick(r, 30_000);
    expect(row(r).active_ms).toBe(60_000);
    // Leaves `running`: the interval up to the next tick is the last that counts; later ticks add nothing.
    r.s.db.prepare("UPDATE threads SET state = 'waiting_coordinator' WHERE id = 't1'").run();
    await tick(r, 30_000);
    await tick(r, 30_000);
    expect(row(r).active_ms).toBe(90_000);
  });

  it("a wall-clock step never moves it", async () => {
    const r = rig();
    await live(r);
    r.s.clock.advanceWall(3_600_000);
    await tick(r, 30_000);
    expect(row(r).active_ms).toBe(30_000);
  });
});

describe("D70: alive shell rows are polled on every tick", () => {
  it("each scheduler tick polls every alive row: last_seen_at moves; an empty group's row ends", async () => {
    const r = rig();
    await live(r);
    const runId = (r.s.db.prepare("SELECT id FROM thread_runs WHERE thread_id = 't1'").get() as { id: string }).id;
    const g = r.host.addShell({ members: 2 });
    expect(await r.shells.shellStart(runId, { tool_call_id: "c1", pgid: g.pgid })).toEqual({ ok: true, r: {} });
    const seen = () =>
      r.s.db.prepare("SELECT status, last_seen_at FROM child_pgids WHERE kind = 'shell'").get() as {
        status: string;
        last_seen_at: number;
      };
    const t0 = r.s.clock.wallMs();
    await tick(r, 1_000);
    expect(seen()).toEqual({ status: "alive", last_seen_at: t0 + 1_000 });
    await tick(r, 1_000);
    expect(seen().last_seen_at).toBe(t0 + 2_000);
    for (const pid of [g.pgid, g.pgid + 1]) r.host.exit(pid);
    await tick(r, 1_000);
    expect(seen().status).toBe("exited");
  });
});
