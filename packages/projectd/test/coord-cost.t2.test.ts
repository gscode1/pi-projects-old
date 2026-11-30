// M8-2 (T2, fake clock, faux usage): the coordinator under the cost cap (01 §7, D72) with a real pi 1.7.0 coordinator
// over pp-faux. At `capped` an operator message is answered from the reserve pool (the reserve is outside the cap), a
// template answers it when the reserve is exhausted, a run that exceeds the reserve stops after the turn that did
// (K9, never a failure), and a coordinator run without an operator event stops after the turn that crosses the cap.
// FS-18's coordinator half repeats that last case `PP_FS_TRIALS` times (10 in the `fault-suite` job).

import { type Step, terminal, tool } from "@pp/faux/script";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/load.ts";
import { PI_CATALOG_PRICES } from "../src/config/pi-catalog.ts";
import { costTick } from "../src/cost/index.ts";
import { enqueueEvent } from "../src/inbox/events.ts";
import { Txns } from "../src/store/txn.ts";
import { type CoordHarness, startCoordinator } from "./coord-harness.ts";
import { usageSeed } from "./cost-seed.ts";
import { trials } from "./fs-trials.ts";

const HOUR = 3_600_000;
/** One scripted turn with a non-terminal tool and `cost` dollars of usage. */
const turn = (id: string, cost: number): Step =>
  // Paced, so a turn takes about half a second as a provider call does: projectd's abort lands between two turns.
  tool("thread_list", {}, id, { usage: { input: 10, output: 5, cost }, tps: 20, thinking: "hm ".repeat(12) });
const reply = (id: string, cost: number): Step =>
  terminal("reply", { event_ids: "$delivered", text: `answer ${id}`, kind: "info" }, id, {
    usage: { input: 10, output: 5, cost },
  });

function start(script: Step[], cost: Record<string, unknown>): Promise<CoordHarness> {
  return startCoordinator({ steps: script }, "", { config: { cost } });
}

function tick(h: CoordHarness): void {
  const config = loadConfig({ projectFile: h.project.paths.configToml, prices: PI_CATALOG_PRICES, env: {} });
  costTick({ db: h.db, txns: new Txns(h.db), clock: h.clock, ids: h.ids, config, onOutbound: () => undefined });
}

/** Normal-pool spend already in the window, then the tick that caps the project. */
function capIt(h: CoordHarness, micros: number): ReturnType<typeof usageSeed> {
  const seed = usageSeed({ db: h.db, clock: h.clock, ids: h.ids, bootId: 1 });
  seed(micros, 0, h.clock.wallMs() - HOUR, "normal");
  tick(h);
  expect(h.db.prepare("SELECT capped FROM project").get()).toEqual({ capped: 1 });
  return seed;
}

/** The seed's own dispatch is not a coordinator run. */
const ds = (h: CoordHarness) => h.dispatches().filter((d) => d.id !== "seed-dispatch");
const pool = (h: CoordHarness) =>
  h.db
    .prepare(
      "SELECT pool, count(*) AS n, sum(cost_micros) AS micros FROM usage WHERE dispatch_id <> 'seed-dispatch' GROUP BY pool",
    )
    .all();
const failures = (h: CoordHarness) => h.db.prepare("SELECT count(*) AS n FROM coord_failures").get();

describe("coordinator under capped mode", () => {
  it("answers an operator message from the reserve pool, outside the cap", { timeout: 60_000 }, async () => {
    const h = await start([turn("a", 0.05), reply("r", 0.05)], {
      project_cap: 1.0,
      thread_cap: 1.0,
      operator_reserve: 1.0,
    });
    capIt(h, 1_200_000);
    const ev = h.send("are you there?");
    await h.until(() => h.event(ev).status === "acked" && h.state() === "idle", "reply on the reserve");
    expect(pool(h)).toEqual([{ pool: "operator_reserve", n: 2, micros: 100_000 }]);
    expect(ds(h).map((d) => d.outcome)).toEqual(["passed"]);
    expect(failures(h)).toEqual({ n: 0 });
    expect(h.posts().filter((p) => p.author === "coordinator")).toHaveLength(1);
  });

  it(
    "template-answers an operator message once when the reserve is exhausted, then serves it after the cap ends",
    {
      timeout: 60_000,
    },
    async () => {
      const h = await start([reply("r", 0.01)], { project_cap: 1.0, thread_cap: 1.0, operator_reserve: 0.5 });
      const seed = capIt(h, 1_200_000);
      seed(550_000, 0, h.clock.wallMs(), "operator_reserve"); // the reserve is spent
      const ev = h.send("status?");
      await h.until(() => h.posts().some((p) => p.event_id === ev), "the template");
      const t = h.posts().filter((p) => p.event_id === ev);
      expect(t).toHaveLength(1);
      expect(t[0]).toMatchObject({ author: "projectd", kind: "notice" });
      expect(t[0]?.text).toMatch(/capped until .* and the operator reserve is used up/);
      expect(h.state()).toBe("down");
      expect(ds(h)).toEqual([]);
      expect(h.db.prepare("SELECT status, auto_answered_at FROM events WHERE id = ?").get(ev)).toMatchObject({
        status: "queued",
      });
      // Ticks add no second template.
      h.actor.tick();
      await h.actor.drain();
      expect(h.posts().filter((p) => p.event_id === ev)).toHaveLength(1);

      // The window empties: `capped` ends and the coordinator answers the message normally.
      h.clock.advance(25 * HOUR);
      tick(h);
      h.actor.kick();
      await h.until(() => h.event(ev).status === "acked" && h.state() === "idle", "the real reply");
      expect(pool(h)).toEqual([{ pool: "normal", n: 1, micros: 10_000 }]);
    },
  );

  it(
    "a run that exhausts the reserve stops after the turn that did: overshoot of one turn, no failure (K9, D72)",
    {
      timeout: 60_000,
    },
    async () => {
      const turns = Array.from({ length: 8 }, (_, i) => turn(`t${i}`, 0.1));
      const h = await start(turns, { project_cap: 1.0, thread_cap: 1.0, operator_reserve: 0.25 });
      capIt(h, 1_200_000);
      const ev = h.send("do a lot");
      await h.until(
        () => h.posts().some((p) => p.event_id === ev && p.author === "projectd"),
        "the template after the stop",
      );
      await h.actor.drain();
      const rows = h.db
        .prepare("SELECT cost_micros FROM usage WHERE pool = 'operator_reserve' AND dispatch_id <> 'seed-dispatch'")
        .all() as {
        cost_micros: number;
      }[];
      // $0.25: the third turn ($0.30) crosses it, and the run was aborted right after.
      expect(rows.length).toBeGreaterThanOrEqual(3);
      expect(rows.length).toBeLessThanOrEqual(4); // at most one more turn finishes before the abort lands
      const over = rows.reduce((a, r) => a + r.cost_micros, 0) - 250_000;
      expect(over).toBeLessThanOrEqual(2 * 100_000);
      expect(ds(h).map((d) => d.outcome)).toEqual(["aborted"]);
      expect(h.event(ev)).toMatchObject({ status: "queued", attempts: 0 });
      expect(failures(h)).toEqual({ n: 0 });
      expect(h.state()).toBe("idle");
    },
  );
});

describe("capped mode on a $0 model (tokens)", () => {
  it(
    "the reserve guard in tokens stops an operator run (cost.operator_reserve_tokens, derived 5 %)",
    {
      timeout: 60_000,
    },
    async () => {
      const tokenTurn = (id: string): Step =>
        tool("thread_list", {}, id, {
          usage: { input: 2_000, output: 500, cost: 0 },
          tps: 20,
          thinking: "hm ".repeat(12),
        });
      const h = await start(
        Array.from({ length: 8 }, (_, i) => tokenTurn(`k${i}`)),
        { project_cap: 1.0, thread_cap: 1.0, project_token_cap: 100_000, thread_token_cap: 50_000 },
      );
      const seed = usageSeed({ db: h.db, clock: h.clock, ids: h.ids, bootId: 1 });
      seed(0, 100_000, h.clock.wallMs() - HOUR, "normal"); // the token cap is reached on a $0 model
      tick(h);
      expect(h.db.prepare("SELECT capped FROM project").get()).toEqual({ capped: 1 });
      const ev = h.send("work");
      await h.until(
        () => h.posts().some((p) => p.event_id === ev && p.author === "projectd"),
        "the template after the stop",
      );
      await h.actor.drain();
      const rows = h.db
        .prepare("SELECT input_tokens + output_tokens AS n FROM usage WHERE pool = 'operator_reserve'")
        .all() as {
        n: number;
      }[];
      // 5 000 tokens of reserve, 2 500 a turn: the second turn fills it; one more may finish before the abort lands.
      expect(rows.length).toBeGreaterThanOrEqual(2);
      expect(rows.length).toBeLessThanOrEqual(3);
      expect(ds(h).map((d) => d.outcome)).toEqual(["aborted"]);
      expect(failures(h)).toEqual({ n: 0 });
    },
  );
});

describe.each([
  {
    unit: "dollars",
    cost: { project_cap: 1.0, thread_cap: 1.0 },
    seed: [700_000, 0] as const,
    usage: { input: 10, output: 5, cost: 0.2 },
  },
  {
    unit: "tokens on a $0 model",
    cost: { project_token_cap: 10_000, thread_token_cap: 10_000 },
    seed: [0, 7_000] as const,
    usage: { input: 1_500, output: 500, cost: 0 },
  },
])(
  "FS-18: the coordinator at the cap overshoots by at most one turn, $unit",
  ({ cost, seed: [micros, tokens], usage }) => {
    it.each(trials())("FS-18 coordinator trial %i", { timeout: 60_000 }, async () => {
      const step = (i: number): Step =>
        tool("thread_list", {}, `c${i}`, { usage, tps: 20, thinking: "hm ".repeat(12) });
      const h = await start(
        Array.from({ length: 10 }, (_, i) => step(i)),
        cost,
      );
      const seed = usageSeed({ db: h.db, clock: h.clock, ids: h.ids, bootId: 1 });
      seed(micros, tokens, h.clock.wallMs() - HOUR, "normal"); // 70 %
      // A timer event: a coordinator run with no operator event in its delivered set.
      const ev = h.db
        .transaction(() =>
          enqueueEvent({ db: h.db, clock: h.clock, ids: h.ids }, { kind: "timer", target: "coordinator", payload: {} }),
        )
        .immediate();
      h.actor.kick();
      await h.until(() => ds(h).some((d) => d.outcome === "aborted"), "the cap stop");
      await h.actor.drain();
      const normal = h.db.prepare("SELECT 1 FROM usage WHERE pool = 'normal' AND dispatch_id <> 'seed-dispatch'").all();
      // 70 % + one turn is under the cap; the second turn crosses it; at most one more may finish before the abort lands.
      expect(normal.length).toBeGreaterThanOrEqual(2);
      expect(normal.length).toBeLessThanOrEqual(3);
      expect(h.db.prepare("SELECT capped FROM project").get()).toEqual({ capped: 1 });
      expect(h.event(ev)).toMatchObject({ status: "queued", attempts: 0 });
      expect(failures(h)).toEqual({ n: 0 });
      expect(h.state()).toBe("idle");
      // Capped: the timer event is held (only operator events go to the coordinator), so nothing re-runs.
      expect(ds(h)).toHaveLength(1);
    });
  },
);

describe("late turns while projectd owns the child (D236)", () => {
  it("a turn_end that arrives after the child is owned is still recorded", { timeout: 60_000 }, async () => {
    const h = await start(
      Array.from({ length: 6 }, (_, i) => turn(`l${i}`, 0.01)),
      { project_cap: 10, thread_cap: 5 },
    );
    const ev = h.db
      .transaction(() =>
        enqueueEvent({ db: h.db, clock: h.clock, ids: h.ids }, { kind: "timer", target: "coordinator", payload: {} }),
      )
      .immediate();
    h.actor.kick();
    const rows = () => (h.db.prepare("SELECT count(*) AS n FROM usage").get() as { n: number }).n;
    await h.until(() => rows() >= 1, "the first turn");
    // A stop, K5 or K6 now owns the child: its later frames used to be dropped unread.
    const child = (h.actor as unknown as { child?: { owned: boolean } }).child;
    if (child === undefined) throw new Error("no child");
    child.owned = true;
    const at = rows();
    await h.until(() => rows() >= at + 2, "late turns recorded");
    expect(h.db.prepare("SELECT sum(cost_micros) AS m FROM usage").get()).toMatchObject({ m: rows() * 10_000 });
    expect(h.event(ev).status).not.toBe("acked");
  });
});
