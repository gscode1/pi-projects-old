// M6-7 T1: the scripted operator's reactive rules (06 §4.3, D174) over a fake port. Time is a tick counter, so the
// rules, the settle window and the "did not fire" path run without a daemon.

import { describe, expect, it } from "vitest";
import { driveOperator, type OpenCard, type OperatorPort, pickOption, QUIET_POLLS } from "../src/operator.ts";
import type { Turn } from "../src/scenario.ts";

const CARD: OpenCard = {
  decision_id: "01HZZZZZZZZZZZZZZZZZZZZZZZ",
  question: "short or long?",
  options: ["Short", "Long", "Skip"],
  recommended: 1,
};

/** A world that advances one tick per `sleep`; `events` run at a tick, `busyUntil` keeps projectd busy. */
function world(script: { at: number; do: (w: World) => void }[]) {
  const w: World = {
    tick: 0,
    busyUntil: 0,
    posts: 0,
    done: [],
    cards: [],
    sent: [],
    answered: [],
  };
  const port: OperatorPort = {
    idPrefix: "sc",
    send: async (text, id) => {
      w.sent.push([id, text]);
      w.busyUntil = w.tick + 3;
    },
    openCards: async () => w.cards,
    answer: async (id, option) => {
      w.answered.push([id, option]);
      w.cards = w.cards.filter((c) => c.decision_id !== id);
      w.busyUntil = w.tick + 2;
    },
    busy: () => w.tick < w.busyUntil,
    coordinatorPosts: () => w.posts,
    doneThreads: () => w.done,
    sleep: async () => {
      w.tick++;
      for (const s of script) if (s.at === w.tick) s.do(w);
      if (w.tick > 500) throw new Error("runaway");
    },
    check: () => undefined,
  };
  return { w, port };
}

interface World {
  tick: number;
  busyUntil: number;
  posts: number;
  done: string[];
  cards: OpenCard[];
  sent: [string, string][];
  answered: [string, number][];
}

describe("pickOption", () => {
  it("takes the recommended option by default, an index, or an option's text", () => {
    expect(pickOption(CARD, undefined)).toBe(1);
    expect(pickOption(CARD, "recommended")).toBe(1);
    expect(pickOption(CARD, 2)).toBe(2);
    expect(pickOption(CARD, "skip")).toBe(2);
  });
  it("rejects an answer the card does not offer", () => {
    expect(() => pickOption(CARD, 3)).toThrow(/not an option index/);
    expect(() => pickOption(CARD, "maybe")).toThrow(/not one of the options/);
  });
});

describe("driveOperator", () => {
  it("sends each say once, with a stable id per turn, and waits for the project to settle", async () => {
    const { w, port } = world([]);
    const log = await driveOperator([{ say: "one" }, { say: "two" }], port);
    expect(w.sent).toEqual([
      ["sc-0", "one"],
      ["sc-1", "two"],
    ]);
    expect(log).toEqual(["turn 0: said", "turn 1: said"]);
    // Each say keeps the project busy for 2 polls, then QUIET_POLLS quiet polls settle it.
    expect(w.tick).toBe(2 * (2 + QUIET_POLLS));
  });

  it("answers a card with the recommended option and then says its follow-up", async () => {
    const { w, port } = world([{ at: 4, do: (x) => x.cards.push(CARD) }]);
    const turns: Turn[] = [{ say: "go" }, { on: "decision_card", answer: "recommended", say: "thanks" }];
    const log = await driveOperator(turns, port);
    expect(w.answered).toEqual([[CARD.decision_id, 1]]);
    expect(w.sent.map((s) => s[1])).toEqual(["go", "thanks"]);
    expect(log[1]).toContain('answered card "short or long?" with option 1 (Long)');
  });

  it("waits for a card that arrives after the project looked idle", async () => {
    // The card shows up at tick 12, past the first quiet polls but the rule is evaluated before the settle check.
    const { w, port } = world([{ at: 12, do: (x) => x.cards.push(CARD) }]);
    w.busyUntil = 15;
    const log = await driveOperator([{ on: "decision_card", answer: 0 }], port);
    expect(w.answered).toEqual([[CARD.decision_id, 0]]);
    expect(log[0]).toContain("option 0 (Short)");
  });

  it("answers a card once, and a second rule takes the next card", async () => {
    const second: OpenCard = { ...CARD, decision_id: "01HYYYYYYYYYYYYYYYYYYYYYYY" };
    const { w, port } = world([
      { at: 2, do: (x) => x.cards.push(CARD) },
      { at: 6, do: (x) => x.cards.push(second) },
    ]);
    w.busyUntil = 25;
    await driveOperator(
      [
        { on: "decision_card", answer: 0 },
        { on: "decision_card", answer: 2 },
      ],
      port,
    );
    expect(w.answered).toEqual([
      [CARD.decision_id, 0],
      [second.decision_id, 2],
    ]);
  });

  it("logs a rule whose event never comes, once the project settles, and goes on", async () => {
    const { w, port } = world([]);
    const log = await driveOperator([{ on: "decision_card", say: "never" }, { say: "after" }], port);
    expect(log).toEqual(["turn 0: on decision_card did not fire", "turn 1: said"]);
    expect(w.sent.map((s) => s[1])).toEqual(["after"]);
  });

  it("on thread_done reacts to each finished thread once", async () => {
    const { w, port } = world([{ at: 5, do: (x) => (x.done = ["t1"]) }]);
    w.busyUntil = 8;
    const log = await driveOperator(
      [
        { on: "thread_done", say: "nice" },
        { on: "thread_done", say: "again" },
      ],
      port,
    );
    expect(w.sent.map((s) => s[1])).toEqual(["nice"]);
    expect(log).toEqual(["turn 0: t1 done", "turn 0: said", "turn 1: on thread_done did not fire"]);
  });

  it("on reply fires on a post that came after the previous turn, not on an older one", async () => {
    const { w, port } = world([{ at: 2, do: (x) => x.posts++ }]);
    w.posts = 1; // an old post: before the say below
    const log = await driveOperator([{ say: "hi" }, { on: "reply", say: "ok" }, { on: "reply", say: "more" }], port);
    // The tick-2 post answers "hi"; the second rule sees no post after "ok".
    expect(w.sent.map((s) => s[1])).toEqual(["hi", "ok"]);
    expect(log.at(-1)).toBe("turn 2: on reply did not fire");
  });

  it("idle_for fires as soon as the project is quiet", async () => {
    const { w, port } = world([]);
    const log = await driveOperator([{ say: "a" }, { on: "idle_for", say: "b" }], port);
    expect(w.sent.map((s) => s[1])).toEqual(["a", "b"]);
    expect(log).toContain("turn 1: on idle_for");
  });

  it("propagates a stop from the port", async () => {
    const { port } = world([]);
    port.check = () => {
      throw new Error("projectd exited during the trial");
    };
    await expect(driveOperator([{ say: "x" }], port)).rejects.toThrow(/projectd exited/);
  });
});
