// M5-1 (T1): the per-child actor's action slot (01 §3.4) and the first stop_run (01 §3.5) over FakeBackend and a fake
// clock. FS-1: abort → agent_settled → exactly one successor prompt. FS-2: a send between clear_queue and abort never
// reaches pi, and two ticks on one condition make one action. Each fault case runs 10 trials, varying the order in
// which the child's answers arrive; each trial is checked against the M-INV "no `running` + `settled`" shape and the
// one-prompt rule.

import { PpError } from "@pp/protocol";
import { describe, expect, it } from "vitest";
import { readAction, tryClaimAction } from "../src/actor/action.ts";
import { assertCurrent } from "../src/actor/fence.ts";
import { commitDispatch } from "../src/inbox/dispatch.ts";
import { enqueueEvent } from "../src/inbox/events.ts";
import type { FakeBackend } from "../src/testing/fake-backend.ts";
import { transitionThread } from "../src/thread/state.ts";
import { type Rig, rig } from "./thread-rig.ts";

const TRIALS = 10;
const RESUME = { kind: "resume", rung: "R2", counted: true } as const;

/** A live thread with one run streaming: returns its backend and actor. */
async function live(r: Rig) {
  r.s.thread(1);
  r.brief("t1");
  r.sched.kick();
  await r.settle();
  const b = r.backend("t1");
  b.emit({ type: "agent_start" });
  await r.settle();
  const actor = r.sched.actor("t1");
  if (actor === undefined) throw new Error("no actor");
  return { b, actor };
}

const calls = (b: FakeBackend, method: string) => b.trace.filter((t) => t.kind === "call" && t.method === method);
const prompts = (b: FakeBackend) => calls(b, "prompt").map((t) => (t as { text?: string }).text ?? "");
const thread = (r: Rig) =>
  r.s.db.prepare("SELECT state, restarts_used, run_gen FROM threads WHERE id = 't1'").get() as {
    state: string;
    restarts_used: number;
    run_gen: number;
  };
const pending = (r: Rig) =>
  (
    r.s.db
      .prepare("SELECT pending_action AS p FROM thread_runs WHERE thread_id = 't1' ORDER BY started_at DESC")
      .get() as { p: string | null }
  ).p;

describe("FS-1: abort → agent_settled → exactly one successor prompt (01 §3.5)", () => {
  for (let i = 0; i < TRIALS; i++) {
    it(`trial ${i + 1}/${TRIALS}`, async () => {
      const r = rig();
      const { b, actor } = await live(r);
      // Odd trials settle from inside the abort command, even ones after its answer.
      if (i % 2 === 1) b.onCommand = (m) => void (m === "abort" ? b.emit({ type: "agent_settled", aborted: true }) : 0);
      expect(await actor.stopRun(RESUME)).toBe(true);
      await r.settle();
      if (i % 2 === 0) {
        // The claim is persisted with its successor, the thread is stalled, nothing was delivered yet.
        expect(pending(r)).toBe("stop_run:resume:R2:counted");
        expect(thread(r)).toMatchObject({ state: "stalled", restarts_used: 0 });
        expect(b.sequence()).toEqual(["call:prompt", "event:agent_start", "call:clear_queue", "call:abort"]);
        expect(prompts(b)).toHaveLength(1);
        b.emit({ type: "agent_settled", aborted: true });
        await r.settle();
      }
      // Exactly one successor prompt: a resume in the same child, run_gen 2, the action cleared.
      expect(prompts(b)).toHaveLength(2);
      expect(prompts(b)[1]).toMatch(/^pp: run 2, 1 event delivered/);
      expect(r.s.db.prepare("SELECT mode, run_gen, outcome FROM dispatches ORDER BY run_gen").all()).toEqual([
        { mode: "initial", run_gen: 1, outcome: "aborted" },
        { mode: "resume", run_gen: 2, outcome: null },
      ]);
      expect(thread(r)).toMatchObject({ state: "running", restarts_used: 1, run_gen: 2 });
      expect(pending(r)).toBeNull();
      expect(r.s.audit("action_done")).toHaveLength(1);
      // M-INV: the run is dispatching, never `settled` under a running thread.
      expect(r.runs("t1")).toEqual([{ run_state: "dispatching", proc_status: "alive", end_cause: null }]);
    });
  }

  it("a process that exits instead of settling still yields one successor: a respawn, never an in-place prompt", async () => {
    for (let i = 0; i < TRIALS; i++) {
      const r = rig();
      const { b, actor } = await live(r);
      await actor.stopRun(RESUME);
      await r.settle();
      b.emit({ type: "exit", code: 1, signal: null });
      await r.settle();
      expect(prompts(b)).toHaveLength(1);
      expect(thread(r)).toMatchObject({ state: "running", restarts_used: 1 });
      // The slot was freed at the reap and the next admission respawned the thread once.
      expect(r.runs("t1")).toHaveLength(2);
      expect(r.runs("t1")[0]).toMatchObject({ run_state: "ended", end_cause: "exit" });
      expect(prompts(r.backend("t1"))).toHaveLength(1);
      expect(r.s.audit("action_done")).toHaveLength(1);
    }
  });

  it("a stop that outlives its deadline ends the process (step 4) and still commits exactly one successor", async () => {
    for (let i = 0; i < TRIALS; i++) {
      const r = rig();
      const { b, actor } = await live(r);
      await actor.stopRun(RESUME);
      await r.settle();
      // The abort step has 30 s; just inside it nothing happens, just past it the process is ended.
      r.s.clock.advance(29_000);
      r.sched.tick();
      await r.settle();
      expect(r.runs("t1")[0]).toMatchObject({ run_state: "streaming", proc_status: "alive" });
      expect(pending(r)).toBe("stop_run:resume:R2:counted");
      r.s.clock.advance(2_000);
      r.sched.tick();
      await r.settle();
      expect(r.runs("t1")[0]).toMatchObject({ run_state: "ended", end_cause: "abort_timeout" });
      expect(prompts(b)).toHaveLength(1);
      expect(r.runs("t1")).toHaveLength(2);
      expect(prompts(r.backend("t1"))).toHaveLength(1);
      expect(thread(r)).toMatchObject({ state: "running", restarts_used: 1 });
    }
  });
});

describe("FS-2: a send between clear_queue and abort; two ticks on one condition (01 §3.4)", () => {
  for (let i = 0; i < TRIALS; i++) {
    it(`a send while the action runs is held until the successor prompt, trial ${i + 1}/${TRIALS}`, async () => {
      const r = rig();
      const { b, actor } = await live(r);
      const text = `late message ${i}`;
      b.onCommand = (m) => {
        if (m !== "clear_queue") return;
        // The coordinator's thread_send lands exactly between clear_queue and abort; deliveries are poked every way.
        r.s.txns.tx("tool_call", (db) =>
          enqueueEvent(
            { db, clock: r.s.clock, ids: r.s.ids },
            { kind: "thread_message", target: "t1", payload: { text } },
          ),
        );
        r.sched.kick();
        r.sched.tick();
      };
      await actor.stopRun(RESUME);
      await r.settle();
      // Nothing reached pi: no second prompt and no steer, while the claim holds.
      expect(prompts(b)).toHaveLength(1);
      expect(calls(b, "steer")).toHaveLength(0);
      expect(b.sequence()).toEqual(["call:prompt", "event:agent_start", "call:clear_queue", "call:abort"]);
      b.emit({ type: "agent_settled", aborted: true });
      await r.settle();
      // Exactly one successor prompt carries it, once.
      expect(prompts(b)).toHaveLength(2);
      expect(prompts(b)[1]?.split(text)).toHaveLength(2);
      expect(r.s.db.prepare("SELECT status FROM events WHERE kind = 'thread_message'").all()).toEqual([
        { status: "delivered" },
      ]);
    });
  }

  it("two ticks on one condition make one action; the claim is a persisted CAS", async () => {
    for (let i = 0; i < TRIALS; i++) {
      const r = rig();
      const { b, actor } = await live(r);
      const results = await Promise.all([
        actor.stopRun(RESUME),
        actor.stopRun(RESUME),
        actor.stopRun({ kind: "cancel" }),
      ]);
      expect(results).toEqual([true, false, false]);
      r.sched.tick();
      r.sched.tick();
      await r.settle();
      expect(calls(b, "clear_queue")).toHaveLength(1);
      expect(calls(b, "abort")).toHaveLength(1);
      expect(r.s.audit("state.thread").filter((a) => a.detail["to"] === "stalled")).toHaveLength(1);
      expect(pending(r)).toBe("stop_run:resume:R2:counted");
      b.emit({ type: "agent_settled", aborted: true });
      await r.settle();
      expect(prompts(b)).toHaveLength(2);
      // Once the action is done the slot is free again for the next rung.
      expect(await actor.stopRun({ kind: "resume", rung: "R4", counted: false })).toBe(true);
    }
  });

  it("the store refuses a second claim, an overwrite, and any dispatch while an action is pending", async () => {
    const r = rig();
    const { actor } = await live(r);
    const runId = actor.runId;
    const { db, clock } = r.s;
    expect(tryClaimAction(db, clock, runId, "stop_run", "resume:R2:counted")).toBe(true);
    expect(tryClaimAction(db, clock, runId, "kill", "x")).toBe(false);
    expect(readAction(db, runId)).toEqual({ kind: "stop_run", detail: "resume:R2:counted" });
    expect(() => db.prepare("UPDATE thread_runs SET pending_action = 'kill:x' WHERE id = ?").run(runId)).toThrow(
      /held by another action/,
    );
    // ABORT-OWNER: only a cancel replaces a stop_run's successor.
    expect(() =>
      db.prepare("UPDATE thread_runs SET pending_action = 'stop_run:cancel' WHERE id = ?").run(runId),
    ).not.toThrow();
    // A dispatch that does not complete the action is fenced, with the run state untouched.
    db.prepare("UPDATE thread_runs SET run_state = 'settled' WHERE id = ?").run(runId);
    const ev = enqueueEvent({ db, clock, ids: r.s.ids }, { kind: "continue", target: "t1", payload: { text: "x" } });
    expect(() =>
      commitDispatch(
        { db, clock, ids: r.s.ids, onOutbound: () => undefined },
        { owner: "t1", threadRunId: runId, mode: "continue", eventIds: [ev] },
      ),
    ).toThrow(/cannot take a dispatch/);
  });
});

describe("ABORT-OWNER and run_gen fencing (01 §3.4, §3.5)", () => {
  it("a cancel replaces the pending successor, keeps the child and ends it with no resume (D71)", async () => {
    for (let i = 0; i < TRIALS; i++) {
      const r = rig();
      const { b, actor } = await live(r);
      await actor.stopRun(RESUME);
      await r.settle();
      const done = r.s.txns.tx("tool_call", (db) => {
        transitionThread(db, r.s.clock, { threadId: "t1", row: "T24", to: "cancelled", cause: "operator" });
        return actor.cancel(db);
      });
      expect(pending(r)).toBe("stop_run:cancel");
      await done();
      await r.settle();
      expect(prompts(b)).toHaveLength(1);
      expect(thread(r).state).toBe("cancelled");
      expect(r.runs("t1")).toEqual([{ run_state: "ended", proc_status: "reaped", end_cause: "cancel" }]);
      expect(pending(r)).toBeNull();
    }
  });

  it("a call from a run that is no longer current has no effect (E_STALE_RUN); an action fences tool calls", async () => {
    const r = rig();
    const { b, actor } = await live(r);
    expect(actor.currentRun()?.runGen).toBe(1);
    expect(() => assertCurrent(r.s.db, "t1", 1)).not.toThrow();
    await actor.stopRun(RESUME);
    await r.settle();
    // While the action holds the child, tool calls get E_STALE_RUN (the run's dispatch is settled).
    expect(actor.currentRun()).toBeUndefined();
    b.emit({ type: "agent_settled", aborted: true });
    await r.settle();
    expect(actor.currentRun()?.runGen).toBe(2);
    // The resume dispatch bumped run_gen: the old run's stamp is stale for every write.
    let err: unknown;
    try {
      assertCurrent(r.s.db, "t1", 1);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(PpError);
    expect((err as PpError).code).toBe("E_STALE_RUN");
    // Owners without run_gens (projectd, operator) are never fenced.
    expect(() => assertCurrent(r.s.db, "projectd", 99)).not.toThrow();
  });
});
