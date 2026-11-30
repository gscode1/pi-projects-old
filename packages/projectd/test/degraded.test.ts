// M8-4 (T1): degraded mode and the wait expiry of the other modes (01 §2.2, §2.3; D22, D63, D72, D229, D231) over a
// store and a fake clock: entry counts failures since the last pass inside the window, one post per entry and exit,
// one template per queued operator event, a thread's done/failed forwarded by template, and `waiting_coordinator`
// entries due at once under `degraded`, at mode start + 30 min under a fault (not under `capped`, D294).

import { describe, expect, it } from "vitest";
import { expireWaits } from "../src/cards/expiry.ts";
import type { CardEnv } from "../src/cards/env.ts";
import { type EffectiveConfig, loadConfig } from "../src/config/load.ts";
import { PI_CATALOG_PRICES } from "../src/config/pi-catalog.ts";
import { evaluateCostMode } from "../src/cost/index.ts";
import { addHint } from "../src/inbox/digest.ts";
import { acceptOperatorMessage } from "../src/inbox/events.ts";
import { enterDegradedIfDue, exitDegraded, templateAnswerDegraded } from "../src/mode/degraded.ts";
import { setProjectFault } from "../src/mode/fault.ts";
import { Operations } from "../src/ops/operations.ts";
import { admissionLimits } from "../src/thread/admission.ts";
import { transitionThread } from "../src/thread/state.ts";
import { inboxStore, type InboxStore } from "./inbox-fixture.ts";
import { usageSeed } from "./cost-seed.ts";
import { tempDir } from "./helpers.ts";
import { createTestProject } from "../src/testing/project.ts";

const MIN = 60_000;
let loaded: EffectiveConfig | undefined;
/** The default config of a test project (a faux model map), loaded once. */
const cfg = (): EffectiveConfig =>
  (loaded ??= loadConfig({
    projectFile: createTestProject(tempDir()).paths.configToml,
    prices: PI_CATALOG_PRICES,
    env: {},
  }));
const LIMITS = { windowMs: 5 * MIN, maxHints: 10 };

const fail = (s: InboxStore) =>
  s.db.prepare("INSERT INTO coord_failures (at, cause) VALUES (?, 'test')").run(s.clock.wallMs());
const mode = (s: InboxStore) => (s.db.prepare("SELECT coord_mode AS m FROM project").get() as { m: string }).m;
const texts = (s: InboxStore, re: RegExp) => s.outMessages().filter((m) => re.test(m.text));
const message = (s: InboxStore, text: string) =>
  s.db.transaction(() => acceptOperatorMessage(s.ctx, { channel: "cli", externalId: s.ids(), text })).immediate()
    .eventId;
const wait = (s: InboxStore, id: string) => {
  transitionThread(s.db, s.clock, {
    threadId: id,
    row: "T9",
    to: "waiting_coordinator",
    cause: "ask",
    coordinatorExpiryMs: 30 * MIN,
  });
  return (s.db.prepare("SELECT wait_expires_at AS w FROM threads WHERE id = ?").get(id) as { w: number | null }).w;
};

describe("degraded entry and exit (01 §2.2)", () => {
  it("one failure is not enough; the second inside the window enters once, with one post", () => {
    const s = inboxStore();
    s.thread(1);
    fail(s);
    expect(enterDegradedIfDue(s.ctx, cfg())).toBe(false);
    s.clock.advance(3 * MIN);
    fail(s);
    expect(enterDegradedIfDue(s.ctx, cfg())).toBe(true);
    expect(mode(s)).toBe("degraded");
    expect(texts(s, /Coordinator down since .*; 1 thread running; `pp status`/)).toHaveLength(1);
    // A third failure adds no second entry.
    fail(s);
    expect(enterDegradedIfDue(s.ctx, cfg())).toBe(false);
    expect(texts(s, /Coordinator down since/)).toHaveLength(1);
  });

  it("failures older than the window do not count", () => {
    const s = inboxStore();
    fail(s);
    s.clock.advance(46 * MIN);
    fail(s);
    expect(enterDegradedIfDue(s.ctx, cfg())).toBe(false);
    expect(mode(s)).toBe("normal");
  });

  it("failures before the last passing run do not count: an exit clears the counter", () => {
    const s = inboxStore();
    fail(s);
    s.clock.advance(1 * MIN);
    fail(s);
    expect(enterDegradedIfDue(s.ctx, cfg())).toBe(true);
    s.clock.advance(1 * MIN);
    s.db
      .prepare(
        `INSERT INTO dispatches (id, thread_run_id, owner, run_gen, scope_event_id, mode, started_at, settled_at, outcome)
         VALUES ('d1', ?, 'coordinator', 1, ?, 'initial', ?, ?, 'passed')`,
      )
      .run(s.coordRun, message(s, "scope"), s.clock.wallMs(), s.clock.wallMs());
    expect(exitDegraded(s.ctx, cfg())).toBe(true);
    expect(mode(s)).toBe("normal");
    expect(texts(s, /^Coordinator back\.$/)).toHaveLength(1);
    expect(exitDegraded(s.ctx, cfg())).toBe(false);
    // One new failure after the pass starts from zero.
    s.clock.advance(1 * MIN);
    fail(s);
    expect(enterDegradedIfDue(s.ctx, cfg())).toBe(false);
  });
});

describe("templates while degraded (D63)", () => {
  it("every queued operator event gets one template, at entry and later; the event stays queued", () => {
    const s = inboxStore();
    const a = message(s, "first");
    fail(s);
    fail(s);
    enterDegradedIfDue(s.ctx, cfg());
    expect(templateAnswerDegraded(s.ctx, s.clock.wallMs() + MIN)).toEqual([a]);
    const b = message(s, "second");
    expect(templateAnswerDegraded(s.ctx, s.clock.wallMs() + MIN)).toEqual([b]);
    expect(templateAnswerDegraded(s.ctx, s.clock.wallMs() + MIN)).toEqual([]);
    const t = texts(s, /not answering right now/);
    expect(t.map((m) => m.event_id)).toEqual([a, b]);
    expect(s.event(a).status).toBe("queued");
  });

  it("no template while normal", () => {
    const s = inboxStore();
    message(s, "hello");
    expect(templateAnswerDegraded(s.ctx, null)).toEqual([]);
  });

  it("a thread's done and failed hints are forwarded in a fixed template, other hints are not", () => {
    const s = inboxStore();
    s.thread(1);
    s.thread(2);
    addHint(s.ctx, { origin: "projectd", threadId: "t1", text: "x", flush: "done" }, LIMITS);
    expect(texts(s, /^t1 is done/)).toHaveLength(0); // normal mode: the coordinator tells the operator
    fail(s);
    fail(s);
    enterDegradedIfDue(s.ctx, cfg());
    addHint(s.ctx, { origin: "projectd", threadId: "t1", text: "x", flush: "done" }, LIMITS);
    addHint(s.ctx, { origin: "thread", threadId: "t2", text: "boom", flush: "failed" }, LIMITS);
    addHint(s.ctx, { origin: "thread", threadId: "t2", text: "fyi" }, LIMITS);
    expect(texts(s, /^t1 is done\. The coordinator is down/)).toHaveLength(1);
    expect(texts(s, /^t2 failed\. The coordinator is down/)).toHaveLength(1);
    expect(texts(s, /boom|fyi/)).toHaveLength(0);
  });
});

describe("waiting_coordinator expiry by mode (D22, D72, D231)", () => {
  it("normal: unset at entry; degraded: due now; a fault: entry + 30 min", () => {
    const s = inboxStore();
    s.thread(1);
    expect(wait(s, "t1")).toBeNull();
    transitionThread(s.db, s.clock, { threadId: "t1", row: "T17", to: "ready" });
    transitionThread(s.db, s.clock, { threadId: "t1", row: "T2", to: "running" });
    fail(s);
    fail(s);
    enterDegradedIfDue(s.ctx, cfg());
    expect(wait(s, "t1")).toBe(s.clock.wallMs());
  });

  it("degraded entry makes an already waiting thread's card due at once, and T18 creates it", () => {
    const s = inboxStore();
    s.thread(1);
    expect(wait(s, "t1")).toBeNull();
    fail(s);
    fail(s);
    enterDegradedIfDue(s.ctx, cfg());
    expect((s.db.prepare("SELECT wait_expires_at AS w FROM threads WHERE id = 't1'").get() as { w: number }).w).toBe(
      s.clock.wallMs(),
    );
    const env: CardEnv = {
      db: s.db,
      txns: s.txns,
      clock: s.clock,
      ids: s.ids,
      ops: new Operations({ txns: s.txns, clock: s.clock, ids: s.ids }),
      onReady: () => undefined,
    };
    expireWaits(env);
    expect(s.db.prepare("SELECT state FROM threads WHERE id = 't1'").get()).toEqual({ state: "waiting_operator" });
    expect(s.db.prepare("SELECT count(*) AS n FROM decisions").get()).toEqual({ n: 1 });
  });

  it("a project fault stamps waiting entries at its start and new ones at their entry", () => {
    const s = inboxStore();
    s.thread(1);
    s.thread(2);
    expect(wait(s, "t1")).toBeNull();
    const start = s.clock.wallMs();
    expect(
      setProjectFault(s.ctx, cfg(), { class: "auth", by: "coordinator", detail: {}, text: "Pi cannot start: auth" }),
    ).toBe(true);
    const w = (id: string) =>
      (s.db.prepare("SELECT wait_expires_at AS w FROM threads WHERE id = ?").get(id) as { w: number }).w;
    expect(w("t1")).toBe(start + 30 * MIN);
    s.clock.advance(5 * MIN);
    expect(wait(s, "t2")).toBe(start + 35 * MIN);
    // A second cause adds no post.
    expect(setProjectFault(s.ctx, cfg(), { class: "config", by: "coordinator", detail: {}, text: "again" })).toBe(
      false,
    );
    expect(texts(s, /Pi cannot start|^again/)).toHaveLength(1);
  });

  it("entering capped stamps no wait expiry: nothing is dispatched until the cap is raised (D294)", () => {
    const s = inboxStore();
    s.thread(1);
    expect(wait(s, "t1")).toBeNull();
    const limits = { ...admissionLimits(cfg()), projectCapMicros: 1_000_000 };
    usageSeed({ db: s.db, clock: s.clock, ids: s.ids, bootId: 1 })(2_000_000, 0, s.clock.wallMs());
    expect(evaluateCostMode(s.ctx, limits)).toBe("capped");
    expect(s.db.prepare("SELECT wait_expires_at AS w FROM threads WHERE id = 't1'").get()).toEqual({ w: null });
  });
});
