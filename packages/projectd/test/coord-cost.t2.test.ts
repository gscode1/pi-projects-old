// M8-2 (T2, fake clock, faux usage): the coordinator under the cost cap (01 §7, D294) with a real pi 1.7.0 coordinator
// over pp-faux. While `capped` nothing is dispatched to the coordinator, an operator message included: it waits, with
// no template, until the cap is raised or the window empties. A coordinator run stops after the turn that crosses the
// cap (K9, never a failure). FS-18's coordinator half repeats that last case `PP_FS_TRIALS` times (10 in the
// `fault-suite` job).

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

/** The seed's own dispatch is not a coordinator run. */
const ds = (h: CoordHarness) => h.dispatches().filter((d) => d.id !== "seed-dispatch");
const failures = (h: CoordHarness) => h.db.prepare("SELECT count(*) AS n FROM coord_failures").get();

describe("coordinator under capped mode (D294)", () => {
  it(
    "an operator message waits, with no run and no template, and is answered once the cap no longer applies",
    { timeout: 60_000 },
    async () => {
      const h = await start([reply("r", 0.01)], { project_cap: 1.0, thread_cap: 1.0 });
      usageSeed({ db: h.db, clock: h.clock, ids: h.ids, bootId: 1 })(1_200_000, 0, h.clock.wallMs() - HOUR);
      tick(h);
      expect(h.db.prepare("SELECT capped FROM project").get()).toEqual({ capped: 1 });
      const capPosts = h.posts().filter((p) => p.author === "projectd");
      expect(capPosts).toHaveLength(1);
      expect(capPosts[0]?.text).toMatch(/^The project hit its cost cap/);

      const ev = h.send("status?");
      h.actor.tick();
      await h.actor.drain();
      expect(ds(h)).toEqual([]);
      expect(h.event(ev)).toMatchObject({ status: "queued", attempts: 0 });
      expect(h.posts().filter((p) => p.event_id === ev)).toEqual([]);
      expect(h.posts().filter((p) => p.author === "projectd")).toHaveLength(1);

      // The window empties: `capped` ends and the coordinator answers the message normally.
      h.clock.advance(25 * HOUR);
      tick(h);
      h.actor.kick();
      await h.until(() => h.event(ev).status === "acked" && h.state() === "idle", "the real reply");
      expect(ds(h).map((d) => d.outcome)).toEqual(["passed"]);
      expect(failures(h)).toEqual({ n: 0 });
    },
  );

  it(
    "an operator run that crosses the cap stops after that turn: overshoot of one turn, no failure (K9)",
    { timeout: 60_000 },
    async () => {
      const turns = Array.from({ length: 8 }, (_, i) => turn(`t${i}`, 0.1));
      const h = await start(turns, { project_cap: 1.0, thread_cap: 1.0 });
      usageSeed({ db: h.db, clock: h.clock, ids: h.ids, bootId: 1 })(750_000, 0, h.clock.wallMs() - HOUR);
      const ev = h.send("do a lot");
      await h.until(() => ds(h).some((d) => d.outcome === "aborted"), "the cap stop");
      await h.actor.drain();
      const rows = h.db.prepare("SELECT 1 FROM usage WHERE dispatch_id <> 'seed-dispatch'").all();
      // $0.75 + $0.10 a turn: the third turn crosses $1.00; at most one more finishes before the abort lands.
      expect(rows.length).toBeGreaterThanOrEqual(3);
      expect(rows.length).toBeLessThanOrEqual(4);
      expect(ds(h).map((d) => d.outcome)).toEqual(["aborted"]);
      expect(h.event(ev)).toMatchObject({ status: "queued", attempts: 0 });
      expect(failures(h)).toEqual({ n: 0 });
      expect(h.state()).toBe("idle");
      expect(h.db.prepare("SELECT capped FROM project").get()).toEqual({ capped: 1 });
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
      seed(micros, tokens, h.clock.wallMs() - HOUR); // 70 %
      // A timer event: a coordinator run with no operator event in its delivered set.
      const ev = h.db
        .transaction(() =>
          enqueueEvent({ db: h.db, clock: h.clock, ids: h.ids }, { kind: "timer", target: "coordinator", payload: {} }),
        )
        .immediate();
      h.actor.kick();
      await h.until(() => ds(h).some((d) => d.outcome === "aborted"), "the cap stop");
      await h.actor.drain();
      const normal = h.db.prepare("SELECT 1 FROM usage WHERE dispatch_id <> 'seed-dispatch'").all();
      // 70 % + one turn is under the cap; the second turn crosses it; at most one more may finish before the abort lands.
      expect(normal.length).toBeGreaterThanOrEqual(2);
      expect(normal.length).toBeLessThanOrEqual(3);
      expect(h.db.prepare("SELECT capped FROM project").get()).toEqual({ capped: 1 });
      expect(h.event(ev)).toMatchObject({ status: "queued", attempts: 0 });
      expect(failures(h)).toEqual({ n: 0 });
      expect(h.state()).toBe("idle");
      // Capped: nothing is dispatched to the coordinator (D294), so nothing re-runs.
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
