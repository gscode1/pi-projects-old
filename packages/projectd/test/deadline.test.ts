// M5-4 (T1): the deadline path of 01 §1.6 on a live thread actor: the one checkpoint steer per period survives the
// process (a respawn reads the persisted period), the automatic extension is in place and told to the coordinator, and
// the card's `extend` opens a new steer period (D9, D66, D76).

import { describe, expect, it } from "vitest";
import { selectRung } from "../src/watchdog/rungs.ts";
import { watchdogLimits } from "../src/watchdog/limits.ts";
import type { BackendEvent } from "../src/backend/types.ts";
import { type Rig, rig } from "./thread-rig.ts";

const MIN = 60_000;
const LEAD = 10 * MIN;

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
async function send(r: Rig, e: BackendEvent): Promise<void> {
  r.backend("t1").emit(e);
  await r.settle();
}
async function tick(r: Rig, ms: number): Promise<void> {
  r.s.clock.advance(ms);
  r.sched.tick();
  await r.settle();
}
const thread = (r: Rig) =>
  r.s.db
    .prepare("SELECT state, active_ms, deadline_ms, extensions, steer_sent_period FROM threads WHERE id = 't1'")
    .get() as {
    state: string;
    active_ms: number;
    deadline_ms: number;
    extensions: number;
    steer_sent_period: number | null;
  };
const steers = (r: Rig) =>
  [...r.backends.values()].flatMap((b) => b.trace.filter((t) => t.kind === "call" && t.method === "steer")).length;

describe("deadline (01 §1.6)", () => {
  it("one steer per period, and the period is persisted: a respawned process is not steered again", async () => {
    const r = rig();
    await live(r);
    const { deadline_ms } = thread(r);
    r.s.db.prepare("UPDATE threads SET active_ms = ? WHERE id = 't1'").run(deadline_ms - LEAD - 1_000);
    await tick(r, 2_000);
    expect(steers(r)).toBe(1);
    expect(thread(r).steer_sent_period).toBe(0);

    // The process dies (R1, a counted resume): the new actor and child know the steer only from the store.
    const run = r.s.db.prepare("SELECT pid FROM thread_runs WHERE thread_id = 't1'").get() as { pid: number };
    r.host.exit(run.pid);
    await tick(r, 30_000);
    r.sched.kick();
    await r.settle();
    expect(r.runs("t1").length).toBeGreaterThan(1);
    await send(r, { type: "agent_start" });
    for (let i = 0; i < 3; i++) {
      await send(r, { type: "activity", piType: "message_update" });
      await tick(r, 30_000);
    }
    expect(thread(r).steer_sent_period).toBe(0);
    expect(steers(r)).toBe(1);
  });

  it("the automatic extension is in place, audited, persisted, and flushes a hint to the coordinator", async () => {
    const r = rig();
    const b = await live(r);
    const before = thread(r).deadline_ms;
    r.s.db.prepare("UPDATE threads SET steer_sent_period = 0, active_ms = ? WHERE id = 't1'").run(before);
    await send(r, { type: "activity", piType: "message_update" });
    await tick(r, MIN);
    const t = thread(r);
    expect(t).toMatchObject({ state: "running", extensions: 1, deadline_ms: before + 120 * MIN });
    expect(b.trace.filter((x) => x.kind === "call" && ["abort", "clear_queue"].includes(x.method))).toHaveLength(0);
    const audit = r.s.db.prepare("SELECT detail FROM audit WHERE action = 'wd.R8'").all();
    expect(audit).toHaveLength(1);
    const hints = r.s.db.prepare("SELECT payload FROM events WHERE kind = 'hint'").all() as { payload: string }[];
    expect(hints).toHaveLength(1);
    expect(JSON.parse(hints[0]?.payload ?? "{}")).toMatchObject({ thread_id: "t1", flush: "deadline_extended" });
    // A new period starts: the steer is due again at the new deadline minus the lead, not before.
    const limits = watchdogLimits(r.s.config, "readonly");
    const steer = { extensions: t.extensions, sentPeriod: t.steer_sent_period };
    const at = (elapsedMs: number) =>
      selectRung({
        now: 1,
        limits,
        runState: "streaming",
        pgidAlive: true,
        windowStartedAt: 0,
        graceUntil: 0,
        elapsedMs,
        deadlineMs: t.deadline_ms,
        steer,
        cap: null,
        oldestToolAt: null,
        spanAt: null,
        lastEventAt: 1,
      });
    expect(at(t.deadline_ms - LEAD - 1)).toBeNull();
    expect(at(t.deadline_ms - LEAD)).toBe("R8c");
  });
});
