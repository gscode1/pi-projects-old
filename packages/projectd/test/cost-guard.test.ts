// M8-2 (T1, fake clock, faux usage): the cost guard of 01 §7 over the thread rig. The 80 % warning once, 100 % → `capped`
// (one post, admission held, a running thread stops at its turn and waits `ready(capped)`), the exit when the rolling
// window empties, the thread cap of $5 across runs → card, and token caps that trip on a $0 model. The coordinator's
// half (reserve, K9) is `coord-cost.t2.test.ts`; FS-18 is `fs18-cap.test.ts` and `fs18-cap.t2.test.ts`.

import { describe, expect, it } from "vitest";
import { cappedUntil, costLimits, costTick, reserveGuard } from "../src/cost/index.ts";
import type { FakeBackend } from "../src/testing/fake-backend.ts";
import { transitionThread } from "../src/thread/state.ts";
import { usageSeed as seedOf } from "./cost-seed.ts";
import { type Rig, rig } from "./thread-rig.ts";

const usageSeed = (r: Rig) => seedOf({ ...r.s });

const HOUR = 3_600_000;

/** A turn's usage: micro-dollars and tokens (all counted as input; only the sum matters to the guards). */
function turn(b: FakeBackend, micros: number, tokens = 0): void {
  b.emit({ type: "turn_end", usage: { input_tokens: tokens, output_tokens: 0, cache_tokens: 0, cost_micros: micros } });
}

/** A child that, once aborted, settles as the real pi does (`agent_settled{aborted}`). */
function settlesOnAbort(b: FakeBackend): void {
  b.onCommand = (m) => {
    if (m === "abort") queueMicrotask(() => b.emit({ type: "agent_settled", aborted: true }));
  };
}

async function live(r: Rig, seq: number) {
  const tid = `t${seq}`;
  r.s.thread(seq, { workspace: { kind: "none", status: "active" } });
  r.brief(tid);
  r.sched.kick();
  await r.settle();
  const b = r.backend(tid);
  settlesOnAbort(b);
  b.emit({ type: "agent_start" });
  await r.settle();
  return { b, tid };
}

const mode = (r: Rig) => r.s.db.prepare("SELECT capped FROM project WHERE id = 1").get() as { capped: number };
const posts = (r: Rig) =>
  (
    r.s.db.prepare("SELECT text FROM messages WHERE dir = 'out' ORDER BY created_at, id").all() as { text: string }[]
  ).map((m) => m.text);
const threadRow = (r: Rig, tid: string) =>
  r.s.db.prepare("SELECT state, state_cause FROM threads WHERE id = ?").get(tid) as {
    state: string;
    state_cause: string | null;
  };
const tick = (r: Rig) =>
  costTick({
    db: r.s.db,
    txns: r.s.txns,
    clock: r.s.clock,
    ids: r.s.ids,
    config: r.s.config,
    onOutbound: () => undefined,
  });

describe("cost guard: no cap (D275)", () => {
  it("never warns, never caps and never stops a thread, however much is spent", async () => {
    const r = rig({ config: { cost: { project_token_cap: "none", thread_token_cap: "none" } } });
    const a = await live(r, 1);
    turn(a.b, 900_000_000_000, 900_000_000);
    await r.settle();
    turn(a.b, 900_000_000_000, 900_000_000);
    await r.settle();
    expect(mode(r).capped).toBe(0);
    expect(posts(r)).toEqual([]);
    expect(threadRow(r, a.tid).state).toBe("running");
    expect(costLimits(r.s.config)).toMatchObject({ projectCapMicros: undefined, reserveTokens: undefined });
  });
});

describe("cost guard: project cap in dollars", () => {
  const config = { cost: { project_cap: 1.5, thread_cap: 1.0 } };

  it("warns once at 80 %, caps at 100 %, stops the running thread, and ends capped when the window empties", async () => {
    const r = rig({ config });
    const a = await live(r, 1);
    const c = await live(r, 2);

    turn(a.b, 900_000); // 60 %
    await r.settle();
    expect(posts(r).filter((p) => p.startsWith("Cost warning"))).toEqual([]);
    turn(c.b, 400_000); // 1.30 of 1.50 = 87 %: the warning
    await r.settle();
    turn(c.b, 10_000); // 88 %: still one warning
    await r.settle();
    expect(posts(r).filter((p) => p.startsWith("Cost warning"))).toHaveLength(1);
    expect(mode(r).capped).toBe(0);

    turn(c.b, 300_000); // 1.61: over the cap at this turn
    await r.settle();
    expect(mode(r).capped).toBe(1);
    expect(posts(r).filter((p) => p.startsWith("The project hit its cost cap"))).toHaveLength(1);
    // R7 (project): the thread that tripped it waits `ready(capped)`, not counted, no card.
    expect(threadRow(r, "t2")).toEqual({ state: "ready", state_cause: "capped" });
    expect(r.s.db.prepare("SELECT count(*) AS n FROM decisions").get()).toEqual({ n: 0 });

    // The other child learns at its own next turn (one turn of overshoot, FS-18), and nothing is admitted meanwhile.
    turn(a.b, 50_000);
    await r.settle();
    expect(threadRow(r, "t1")).toEqual({ state: "ready", state_cause: "capped" });
    r.sched.tick();
    await r.settle();
    expect(r.runs("t1").every((x) => x.run_state === "ended")).toBe(true);
    expect(r.runs("t2").every((x) => x.run_state === "ended")).toBe(true);
    expect(r.runs("t1")).toHaveLength(1);

    // 25 h later the window is empty: `capped` ends with one post and the threads are admitted again.
    r.s.clock.advance(25 * HOUR);
    tick(r);
    expect(mode(r).capped).toBe(0);
    expect(posts(r).filter((p) => p.startsWith("The cost cap no longer applies"))).toHaveLength(1);
    tick(r);
    expect(posts(r).filter((p) => p.startsWith("The cost cap no longer applies"))).toHaveLength(1);
    r.sched.kick();
    await r.settle();
    expect(r.s.state("t1").state).toBe("running");
  });

  it("capped stays until use is under cost.exit_pct (95 %), and `cappedUntil` names the window edge", () => {
    const r = rig({ config: { cost: { project_cap: 1.0, thread_cap: 1.0 } } });
    const l = costLimits(r.s.config);
    const seed = usageSeed(r);
    const t0 = r.s.clock.wallMs();
    const add = (micros: number, at: number) => seed(micros, 0, at, "normal");
    add(100_000, t0 - 2 * HOUR); // the oldest row
    add(960_000, t0 - HOUR);
    tick(r); // 1.06: capped
    expect(mode(r).capped).toBe(1);
    // 1.06: dropping the oldest row leaves 0.96, still over 95 %, so it takes the second one too.
    expect(cappedUntil(r.s.db, t0, l)).toBe(t0 - HOUR + 24 * HOUR);
    // The oldest row leaves the window: 0.96 is under the cap but not under 95 %, so `capped` holds.
    r.s.clock.advance(22 * HOUR + 45 * 60_000);
    tick(r);
    expect(mode(r).capped).toBe(1);
    // The second row leaves it too.
    r.s.clock.advance(HOUR);
    tick(r);
    expect(mode(r).capped).toBe(0);
  });
});

describe("cost guard: reserve guard", () => {
  it("is outside the project cap and trips in dollars", async () => {
    const r = rig({ config: { cost: { project_cap: 1.0, thread_cap: 1.0, operator_reserve: 0.5 } } });
    const a = await live(r, 1);
    const l = costLimits(r.s.config);
    turn(a.b, 100_000);
    await r.settle();
    const seed = usageSeed(r);
    const add = (micros: number, tokens: number) => seed(micros, tokens, r.s.clock.wallMs(), "operator_reserve");
    expect(reserveGuard(r.s.db, r.s.clock.wallMs(), l)).toBe(true);
    add(300_000, 0);
    expect(reserveGuard(r.s.db, r.s.clock.wallMs(), l)).toBe(true);
    add(250_000, 0);
    expect(reserveGuard(r.s.db, r.s.clock.wallMs(), l)).toBe(false);
    // The reserve rows never count against the project cap.
    expect(mode(r).capped).toBe(0);
    // And the rolling window forgets them.
    r.s.clock.advance(25 * HOUR);
    expect(reserveGuard(r.s.db, r.s.clock.wallMs(), l)).toBe(true);
  });

  it("trips in tokens on a $0 model (cost.operator_reserve_tokens, derived 5 % of the project token cap)", () => {
    const r = rig({ config: { cost: { project_token_cap: 100_000, thread_token_cap: 50_000 } } });
    const l = costLimits(r.s.config);
    expect(l.reserveTokens).toBe(5_000);
    const seed = usageSeed(r);
    const add = (tokens: number) => seed(0, tokens, r.s.clock.wallMs(), "operator_reserve");
    expect(reserveGuard(r.s.db, r.s.clock.wallMs(), l)).toBe(true);
    add(4_999);
    expect(reserveGuard(r.s.db, r.s.clock.wallMs(), l)).toBe(true);
    add(1);
    expect(reserveGuard(r.s.db, r.s.clock.wallMs(), l)).toBe(false);
  });
});

describe("cost guard: thread caps", () => {
  it("a thread cap of $5 across runs ends the second run at its turn and raises the thread_cost card", async () => {
    const r = rig({ config: { cost: { project_cap: 20, thread_cap: 5 } } });
    const first = await live(r, 1);
    turn(first.b, 3_000_000);
    await r.settle();
    expect(threadRow(r, "t1").state).toBe("running"); // $3 of $5
    const actor = r.sched.actor("t1");
    if (actor === undefined) throw new Error("no actor");
    await actor.stopRun({ kind: "wait", state: "waiting_coordinator", cause: "x" });
    await r.settle();
    first.b.emit({ type: "agent_settled", aborted: true });
    await r.settle();
    expect(threadRow(r, "t1").state).toBe("waiting_coordinator");

    r.s.txns.tx("tool_call", (db) => transitionThread(db, r.s.clock, { threadId: "t1", row: "T17", to: "ready" }));
    r.sched.kick();
    await r.settle();
    const b2 = r.backend("t1");
    expect(b2).not.toBe(first.b);
    settlesOnAbort(b2);
    b2.emit({ type: "agent_start" });
    turn(b2, 3_000_000); // $6 of $5 over the two runs
    await r.settle();
    expect(threadRow(r, "t1")).toEqual({ state: "waiting_operator", state_cause: "thread_cost" });
    const cards = r.s.db.prepare("SELECT options FROM decisions").all() as { options: string }[];
    expect(cards).toHaveLength(1);
    expect(JSON.parse(cards[0]?.options ?? "[]")).toEqual(expect.arrayContaining([expect.stringMatching(/raise/i)]));
    // The project is not capped by a thread's cap.
    expect(mode(r).capped).toBe(0);
  });

  it("a thread token cap trips on a $0 model", async () => {
    const r = rig({ config: { cost: { project_token_cap: 1_000_000, thread_token_cap: 10_000 } } });
    const a = await live(r, 1);
    turn(a.b, 0, 6_000);
    await r.settle();
    expect(threadRow(r, "t1").state).toBe("running");
    turn(a.b, 0, 5_000);
    await r.settle();
    expect(threadRow(r, "t1")).toEqual({ state: "waiting_operator", state_cause: "thread_cost" });
  });

  it("a project token cap trips on a $0 model and caps the project", async () => {
    const r = rig({ config: { cost: { project_token_cap: 10_000, thread_token_cap: 10_000 } } });
    const a = await live(r, 1);
    const c = await live(r, 2);
    turn(a.b, 0, 4_000);
    turn(c.b, 0, 4_500); // 85 %: the warning
    await r.settle();
    expect(posts(r).filter((p) => p.startsWith("Cost warning"))).toHaveLength(1);
    turn(c.b, 0, 1_600);
    await r.settle();
    expect(mode(r).capped).toBe(1);
    expect(threadRow(r, "t2")).toEqual({ state: "ready", state_cause: "capped" });
  });
});

describe("cost guard: stop ordering (D236)", () => {
  it("requests the stop before processing any later frame of the child, and still records late turns", async () => {
    const r = rig({ config: { cost: { project_cap: 1.0, thread_cap: 1.0 } } });
    const a = await live(r, 1);
    const rows = () => (r.s.db.prepare("SELECT count(*) AS n FROM usage").get() as { n: number }).n;
    let rowsAtStop = -1;
    const settle = a.b.onCommand;
    a.b.onCommand = (m, text) => {
      if (m === "clear_queue" && rowsAtStop < 0) rowsAtStop = rows();
      settle?.(m, text);
    };
    // The tripping turn and two later turns arrive back to back, as unpaced faux turns do.
    turn(a.b, 1_100_000);
    turn(a.b, 50_000);
    turn(a.b, 50_000);
    await r.settle();
    expect(rowsAtStop).toBe(1); // the stop was requested with only the tripping turn recorded
    expect(rows()).toBe(3); // late usage is still recorded and counted
    expect(threadRow(r, "t1").state).not.toBe("running");
  });
});
