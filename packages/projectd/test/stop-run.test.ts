// M5-3 (T1): `stop_run` successors, the restart budget, provider errors and the resume prompt (01 §3.5, §3.6; D64, D70,
// D71, D148-D151) over FakeBackend, FakeChildHost and a fake clock. FS-10 (hung provider on every request → restart
// budget reached → `failed` + operator post) and FS-19 (one thread with a scripted permanent 400, the rest healthy:
// one fault set/clear, then a card) run 10 trials each, varying the order in which the child's answers arrive.

import { afterEach, describe, expect, it } from "vitest";
import { encodeSuccessor, parseSuccessor, type StopSuccessor } from "../src/actor/action.ts";
import { FaultDriver } from "../src/fault/driver.ts";
import { installFaultDriver } from "../src/fault/index.ts";
import { parseFaultSpec } from "../src/fault/spec.ts";
import type { FakeBackend } from "../src/testing/fake-backend.ts";
import { transitionThread } from "../src/thread/state.ts";
import { type Rig, rig } from "./thread-rig.ts";

const TRIALS = 10;
const R2 = { kind: "resume", rung: "R2", counted: true } as const;
const R4_FREE = { kind: "resume", rung: "R4", counted: false } as const;

afterEach(() => installFaultDriver(undefined));

async function live(r: Rig, seq = 1) {
  const tid = `t${seq}`;
  r.s.thread(seq);
  r.brief(tid);
  r.sched.kick();
  await r.settle();
  const b = r.backend(tid);
  b.emit({ type: "agent_start" });
  await r.settle();
  const actor = r.sched.actor(tid);
  if (actor === undefined) throw new Error("no actor");
  return { b, actor, tid };
}

const calls = (b: FakeBackend, method: string) => b.trace.filter((t) => t.kind === "call" && t.method === method);
const prompts = (b: FakeBackend) => calls(b, "prompt").map((t) => (t as { text?: string }).text ?? "");
const row = (r: Rig, tid = "t1") =>
  r.s.db
    .prepare(
      "SELECT state, state_cause, restarts_used, free_resumes, provider_error_streak, ready_at FROM threads WHERE id = ?",
    )
    .get(tid) as {
    state: string;
    state_cause: string | null;
    restarts_used: number;
    free_resumes: number;
    provider_error_streak: number;
    ready_at: number | null;
  };
const pending = (r: Rig, tid = "t1") =>
  (
    r.s.db
      .prepare("SELECT pending_action AS p FROM thread_runs WHERE thread_id = ? ORDER BY started_at DESC, id DESC")
      .get(tid) as { p: string | null }
  ).p;
const posts = (r: Rig) =>
  (
    r.s.db.prepare("SELECT text FROM messages WHERE dir = 'out' ORDER BY created_at, id").all() as { text: string }[]
  ).map((m) => m.text);

/** A tool call that ran to its end in the child (progress, and a line in the RPC log). */
function ran(b: FakeBackend, id: string, name = "bash") {
  b.emit({ type: "tool_start", toolCallId: id, toolName: name });
  b.emit({ type: "tool_end", toolCallId: id, isError: false });
}

/** T-report for the run in progress, as the report handler leaves it (D122): the accepted row linked to the dispatch. */
function acceptReport(r: Rig, tid: string, kind: "done" | "checkpoint"): void {
  const { db } = r.s;
  const d = db.prepare("SELECT id, run_gen FROM dispatches WHERE owner = ? ORDER BY run_gen DESC LIMIT 1").get(tid) as {
    id: string;
    run_gen: number;
  };
  const now = r.s.clock.wallMs();
  const op = r.s.ids();
  db.prepare(
    `INSERT INTO operations (id, scope, dispatch_id, run_gen, actor, tool, class, identity_digest, args_digest, args,
       status, created_at) VALUES (?, ?, ?, ?, ?, 'report', 'db', 'i', 'a', '{}', 'done', ?)`,
  ).run(op, `scope-${op}`, d.id, d.run_gen, tid, now);
  const id = r.s.ids();
  db.prepare(
    `INSERT INTO reports (id, dispatch_id, thread_id, kind, summary, accepted, op_id, created_at)
     VALUES (?, ?, ?, ?, 'ok', 1, ?, ?)`,
  ).run(id, d.id, tid, kind, op, now);
  db.prepare("UPDATE dispatches SET report_id = ? WHERE id = ?").run(id, d.id);
}

describe("stop_run successor names (01 §3.5, D148)", () => {
  it("every successor encodes to its pending_action detail and parses back", () => {
    const all: [StopSuccessor, string][] = [
      [R2, "resume:R2:counted"],
      [R4_FREE, "resume:R4:free"],
      [{ kind: "finalize" }, "finalize"],
      [{ kind: "wait", state: "waiting_operator", cause: "deadline" }, "wait:waiting_operator:deadline"],
      [{ kind: "wait", state: "ready", cause: "capped" }, "wait:ready:capped"],
      [{ kind: "cancel" }, "cancel"],
      [{ kind: "recover" }, "recover"],
    ];
    for (const [s, text] of all) {
      expect(encodeSuccessor(s)).toBe(text);
      expect(parseSuccessor(text)).toEqual(s);
    }
    expect(() => parseSuccessor("wait:running:x")).toThrow(/unknown stop_run successor/);
    expect(() => parseSuccessor("resume:R2")).toThrow(/unknown stop_run successor/);
  });
});

describe("finalize: an aborted run with an accepted report applies its outcome (T14)", () => {
  for (let i = 0; i < TRIALS; i++) {
    it(`report(done): the requested resume becomes finalize, trial ${i + 1}/${TRIALS}`, async () => {
      const r = rig();
      const { b, actor } = await live(r);
      acceptReport(r, "t1", "done");
      if (i % 2 === 1) b.onCommand = (m) => void (m === "abort" ? b.emit({ type: "agent_settled", aborted: true }) : 0);
      expect(await actor.stopRun(R2)).toBe(true);
      await r.settle();
      if (i % 2 === 0) {
        expect(pending(r)).toBe("stop_run:finalize");
        expect(row(r).state).toBe("stalled");
        b.emit({ type: "agent_settled", aborted: true });
        await r.settle();
      }
      expect(row(r)).toMatchObject({ state: "done", restarts_used: 0 });
      expect(prompts(b)).toHaveLength(1);
      expect(r.s.db.prepare("SELECT outcome FROM dispatches").all()).toEqual([{ outcome: "passed" }]);
      expect(r.runs("t1")).toEqual([{ run_state: "ended", proc_status: "reaped", end_cause: "run_end" }]);
      expect(r.s.audit("action_done").map((a) => a.detail["successor"])).toEqual(["finalize"]);
      expect(r.s.audit("state.thread").map((a) => a.detail["cause"])).toContain("T14");
    });
  }

  it("report(checkpoint): the continuation dispatches in the same child, one prompt, nothing counted", async () => {
    const r = rig();
    const { b, actor } = await live(r);
    acceptReport(r, "t1", "checkpoint");
    await actor.stopRun(R4_FREE);
    await r.settle();
    b.emit({ type: "agent_settled", aborted: true });
    await r.settle();
    expect(row(r)).toMatchObject({ state: "running", restarts_used: 0, free_resumes: 0 });
    expect(prompts(b)).toHaveLength(2);
    expect(prompts(b)[1]).toMatch(/continue/);
    expect(pending(r)).toBeNull();
  });

  it("an abort that never settles ends the process; the outcome applies at the reap", async () => {
    const r = rig();
    const { actor } = await live(r);
    acceptReport(r, "t1", "done");
    await actor.stopRun(R2);
    await r.settle();
    r.s.clock.advance(31_000);
    r.sched.tick();
    await r.settle();
    expect(row(r).state).toBe("done");
    expect(r.runs("t1")[0]).toMatchObject({ run_state: "ended", end_cause: "abort_timeout" });
  });

  it("a cancel still wins over a finalize (D71)", async () => {
    const r = rig();
    const { b, actor } = await live(r);
    acceptReport(r, "t1", "done");
    await actor.stopRun(R2);
    await r.settle();
    const done = r.s.txns.tx("tool_call", (db) => {
      transitionThread(db, r.s.clock, { threadId: "t1", row: "T24", to: "cancelled", cause: "operator" });
      return actor.cancel(db);
    });
    expect(pending(r)).toBe("stop_run:cancel");
    await done();
    await r.settle();
    expect(row(r).state).toBe("cancelled");
    expect(prompts(b)).toHaveLength(1);
  });
});

describe("wait successors (T13)", () => {
  it("wait:waiting_operator(deadline): the child ends, a card opens, the slot is free, nothing is counted", async () => {
    const r = rig();
    const { b, actor } = await live(r);
    await actor.stopRun({ kind: "wait", state: "waiting_operator", cause: "deadline" });
    await r.settle();
    expect(pending(r)).toBe("stop_run:wait:waiting_operator:deadline");
    b.emit({ type: "agent_settled", aborted: true });
    await r.settle();
    expect(row(r)).toMatchObject({ state: "waiting_operator", state_cause: "deadline", restarts_used: 0 });
    expect(r.runs("t1")).toEqual([{ run_state: "ended", proc_status: "reaped", end_cause: "settled" }]);
    expect(prompts(b)).toHaveLength(1);
    const cards = r.s.db.prepare("SELECT status, options FROM decisions").all() as {
      status: string;
      options: string;
    }[];
    expect(cards).toHaveLength(1);
    expect(cards[0]?.status).toBe("open");
    expect(JSON.parse(cards[0]?.options ?? "[]")).toEqual(["extend the deadline", "cancel the thread"]);
    expect(r.s.db.prepare("SELECT outcome FROM dispatches").all()).toEqual([{ outcome: "interrupted" }]);
  });

  it("wait:ready(capped): the thread is ready again, no card, no restart spent", async () => {
    const r = rig();
    const { b, actor } = await live(r);
    r.s.db.prepare("UPDATE project SET capped = 1").run(); // admission is held while capped, so ready stays visible
    await actor.stopRun({ kind: "wait", state: "ready", cause: "capped" });
    await r.settle();
    b.emit({ type: "agent_settled", aborted: true });
    await r.settle();
    expect(row(r)).toMatchObject({ state: "ready", state_cause: "capped", restarts_used: 0 });
    expect(r.s.db.prepare("SELECT count(*) AS n FROM decisions").get()).toEqual({ n: 0 });
  });

  it("wait:waiting_coordinator and wait:waiting_timer commit like the others (one behaviour for all four states)", async () => {
    for (const state of ["waiting_coordinator", "waiting_timer"] as const) {
      const r = rig();
      const { b, actor } = await live(r);
      await actor.stopRun({ kind: "wait", state, cause: "x" });
      await r.settle();
      b.emit({ type: "agent_settled", aborted: true });
      await r.settle();
      expect(row(r)).toMatchObject({ state, state_cause: "x", restarts_used: 0 });
      expect(r.runs("t1")[0]).toMatchObject({ run_state: "ended" });
    }
  });

  it("a wait whose abort never settles still lands: the process ends at the abort deadline", async () => {
    const r = rig();
    const { actor } = await live(r);
    await actor.stopRun({ kind: "wait", state: "waiting_operator", cause: "thread_cost" });
    await r.settle();
    r.s.clock.advance(31_000);
    r.sched.tick();
    await r.settle();
    expect(row(r)).toMatchObject({ state: "waiting_operator", state_cause: "thread_cost" });
    expect(r.s.db.prepare("SELECT count(*) AS n FROM decisions").get()).toEqual({ n: 1 });
  });

  it("a cancel replaces a pending wait: no card, the thread stays cancelled (D71)", async () => {
    const r = rig();
    const { actor } = await live(r);
    await actor.stopRun({ kind: "wait", state: "waiting_operator", cause: "deadline" });
    await r.settle();
    const done = r.s.txns.tx("tool_call", (db) => {
      transitionThread(db, r.s.clock, { threadId: "t1", row: "T24", to: "cancelled", cause: "operator" });
      return actor.cancel(db);
    });
    expect(pending(r)).toBe("stop_run:cancel");
    await done();
    await r.settle();
    expect(row(r).state).toBe("cancelled");
    expect(r.s.db.prepare("SELECT count(*) AS n FROM decisions").get()).toEqual({ n: 0 });
  });

  it("a thread actor has no recover successor (the coordinator's K6)", async () => {
    const r = rig();
    const { actor } = await live(r);
    expect(await actor.stopRun({ kind: "recover" })).toBe(false);
    expect(pending(r)).toBeNull();
  });
});

describe("the restart budget (01 §3.6)", () => {
  it("a free resume with progress waits 30 s in place, then 2 min and 5 min free the slot, then it is counted", async () => {
    const r = rig();
    const { b, actor } = await live(r);
    // 1st: 30 s is within one tick: held in place, nothing delivered until the wait is over.
    ran(b, "p1");
    await actor.stopRun(R4_FREE);
    await r.settle();
    b.emit({ type: "agent_settled", aborted: true });
    await r.settle();
    expect(row(r)).toMatchObject({ state: "stalled", restarts_used: 0, free_resumes: 1 });
    expect(prompts(b)).toHaveLength(1);
    r.s.clock.advance(29_000);
    r.sched.tick();
    await r.settle();
    expect(prompts(b)).toHaveLength(1);
    r.s.clock.advance(2_000);
    r.sched.tick();
    await r.settle();
    expect(prompts(b)).toHaveLength(2);
    expect(row(r)).toMatchObject({ state: "running", restarts_used: 0, free_resumes: 1 });
    expect(pending(r)).toBeNull();
    // 2nd: 2 min is longer than a tick: the child ends cleanly, the slot is free, the thread is ready at +2 min.
    ran(b, "p2");
    await actor.stopRun(R4_FREE);
    await r.settle();
    b.emit({ type: "agent_settled", aborted: true });
    await r.settle();
    expect(row(r)).toMatchObject({ state: "ready", free_resumes: 2, restarts_used: 0 });
    expect(row(r).ready_at).toBe(r.s.clock.wallMs() + 120_000);
    expect(r.runs("t1")[0]).toMatchObject({ run_state: "ended" });
    // Not admitted before the wait is over; admitted after, as a resume that lists nothing it did not do.
    r.s.clock.advance(119_000);
    r.sched.tick();
    await r.settle();
    expect(r.runs("t1")).toHaveLength(1);
    r.s.clock.advance(2_000);
    r.sched.tick();
    await r.settle();
    expect(r.runs("t1")).toHaveLength(2);
    const b2 = r.backend("t1");
    expect(prompts(b2)[0]).toMatch(/resumes work that was interrupted/);
    b2.emit({ type: "agent_start" });
    // 3rd: 5 min.
    ran(b2, "p3");
    const a2 = r.sched.actor("t1");
    await a2?.stopRun(R4_FREE);
    await r.settle();
    b2.emit({ type: "agent_settled", aborted: true });
    await r.settle();
    expect(row(r)).toMatchObject({ state: "ready", free_resumes: 3 });
    expect(row(r).ready_at).toBe(r.s.clock.wallMs() + 300_000);
    r.s.clock.advance(301_000);
    r.sched.tick();
    await r.settle();
    const b3 = r.backend("t1");
    b3.emit({ type: "agent_start" });
    // 4th: the free budget (3) is spent: the stop is counted, in place, at once.
    ran(b3, "p4");
    await r.sched.actor("t1")?.stopRun(R4_FREE);
    await r.settle();
    expect(pending(r)).toBe("stop_run:resume:R4:counted");
    b3.emit({ type: "agent_settled", aborted: true });
    await r.settle();
    expect(row(r)).toMatchObject({ state: "running", restarts_used: 1, free_resumes: 3 });
  });

  it("a free-rung stop with no progress is counted", async () => {
    const r = rig();
    const { b, actor } = await live(r);
    await actor.stopRun(R4_FREE);
    await r.settle();
    expect(pending(r)).toBe("stop_run:resume:R4:counted");
    b.emit({ type: "agent_settled", aborted: true });
    await r.settle();
    expect(row(r)).toMatchObject({ state: "running", restarts_used: 1, free_resumes: 0 });
  });

  for (let i = 0; i < TRIALS; i++) {
    it(`FS-10: a hung provider on every request ends in failed with an operator post, trial ${i + 1}/${TRIALS}`, async () => {
      const r = rig();
      const { b, actor } = await live(r);
      // The default restart budget of a readonly thread is 2: two counted resumes in place, the third stop fails it.
      for (let n = 1; n <= 3; n++) {
        const a = r.sched.actor("t1") ?? actor;
        // Odd trials settle from inside the abort command, even ones after its answer.
        if (i % 2 === 1)
          b.onCommand = (m) => void (m === "abort" ? b.emit({ type: "agent_settled", aborted: true }) : 0);
        expect(await a.stopRun(R4_FREE)).toBe(true);
        await r.settle();
        if (i % 2 === 0 && n < 3) b.emit({ type: "agent_settled", aborted: true });
        if (i % 2 === 0 && n === 3) b.emit({ type: "agent_settled", aborted: true });
        await r.settle();
        if (n < 3) expect(row(r)).toMatchObject({ state: "running", restarts_used: n });
      }
      expect(row(r)).toMatchObject({ state: "failed", restarts_used: 2 });
      expect(posts(r).filter((t) => /t1 failed/.test(t))).toHaveLength(1);
      expect(r.runs("t1")).toEqual([{ run_state: "ended", proc_status: "reaped", end_cause: "settled" }]);
      // The hung provider never answered: three prompts at most, none after the failure.
      expect(prompts(b)).toHaveLength(3);
      expect(pending(r)).toBeNull();
    });
  }
});

describe("the resume prompt (01 §3.5, S9)", () => {
  it("lists the calls completed since the checkpoint and names the interrupted one; the cleared text is folded in", async () => {
    const r = rig();
    const { b, actor } = await live(r);
    ran(b, "c1");
    ran(b, "c2", "write");
    b.emit({ type: "tool_start", toolCallId: "c3", toolName: "bash" });
    b.respond("clear_queue", { ok: true, cleared: ["please also run the linter"] });
    await actor.stopRun(R2);
    await r.settle();
    b.emit({ type: "agent_settled", aborted: true });
    await r.settle();
    const p = prompts(b)[1] ?? "";
    expect(p).toMatch(/resumes work that was interrupted/);
    expect(p).toContain("bash c1");
    expect(p).toContain("write c2");
    expect(p).toMatch(/Interrupted mid-call[^\n]*bash c3/);
    expect(p).toContain("please also run the linter");
    expect(p).not.toMatch(/Completed[^\n]*c3/);
  });

  it("an accepted report is the checkpoint: calls before it are not listed", async () => {
    const r = rig();
    const { b, actor } = await live(r);
    ran(b, "old1");
    ran(b, "rep", "report");
    ran(b, "new1");
    await actor.stopRun(R2);
    await r.settle();
    b.emit({ type: "agent_settled", aborted: true });
    await r.settle();
    const p = prompts(b)[1] ?? "";
    expect(p).toContain("new1");
    expect(p).not.toContain("old1");
  });

  it("a respawn after the process died resumes with the same list, read from the dead child's RPC log", async () => {
    const r = rig();
    const { b, actor } = await live(r);
    ran(b, "k1");
    b.emit({ type: "tool_start", toolCallId: "k2", toolName: "bash" });
    await actor.stopRun(R2);
    await r.settle();
    b.emit({ type: "exit", code: 1, signal: null });
    await r.settle();
    expect(r.runs("t1")).toHaveLength(2);
    const p = prompts(r.backend("t1"))[0] ?? "";
    expect(p).toMatch(/resumes work that was interrupted/);
    expect(p).toContain("bash k1");
    expect(p).toMatch(/Interrupted mid-call[^\n]*k2/);
    expect(r.s.db.prepare("SELECT mode FROM dispatches ORDER BY run_gen").all()).toEqual([
      { mode: "initial" },
      { mode: "resume" },
    ]);
  });
});

describe("provider/transport error stops (01 §3.6, §2.3; D64, D150)", () => {
  const err = (b: FakeBackend) => b.emit({ type: "message_end", stopReason: "error", errorMessage: "400 bad request" });

  it("a stop caused by a provider error is never counted; its wait frees the slot", async () => {
    const r = rig();
    const { b, actor } = await live(r);
    err(b);
    expect(await actor.stopRun(R4_FREE)).toBe(true);
    await r.settle();
    b.emit({ type: "agent_settled", aborted: true });
    await r.settle();
    const t = row(r);
    expect(t).toMatchObject({ state: "ready", state_cause: "provider_error", restarts_used: 0, free_resumes: 0 });
    expect(t.provider_error_streak).toBe(1);
    expect(t.ready_at).toBe(r.s.clock.wallMs() + 30_000);
    expect(r.runs("t1")).toEqual([{ run_state: "ended", proc_status: "reaped", end_cause: "settled" }]);
    expect(prompts(b)).toHaveLength(1);
    // The events wait the same time: nothing admits the thread early.
    r.s.clock.advance(29_000);
    r.sched.tick();
    await r.settle();
    expect(r.runs("t1")).toHaveLength(1);
    r.s.clock.advance(2_000);
    r.sched.tick();
    await r.settle();
    expect(r.runs("t1")).toHaveLength(2);
  });

  it("a provider-error stop after progress resets the streak", async () => {
    const r = rig();
    const { b, actor } = await live(r);
    r.s.db.prepare("UPDATE threads SET provider_error_streak = 1 WHERE id = 't1'").run();
    ran(b, "p1");
    err(b);
    await actor.stopRun(R2);
    await r.settle();
    b.emit({ type: "agent_settled", aborted: true });
    await r.settle();
    expect(row(r)).toMatchObject({ state: "ready", provider_error_streak: 0, restarts_used: 0 });
  });

  it("an accepted report wins over a later provider error: the stop is a finalize", async () => {
    const r = rig();
    const { b, actor } = await live(r);
    acceptReport(r, "t1", "done");
    err(b);
    await actor.stopRun(R2);
    await r.settle();
    expect(pending(r)).toBe("stop_run:finalize");
    b.emit({ type: "agent_settled", aborted: true });
    await r.settle();
    expect(row(r)).toMatchObject({ state: "done", provider_error_streak: 0 });
  });

  it("run end without a report: the interim wait is gone, the streak and the fault follow D64", async () => {
    const r = rig();
    const { b } = await live(r);
    err(b);
    b.emit({ type: "agent_settled", aborted: false });
    await r.settle();
    expect(row(r)).toMatchObject({ state: "ready", provider_error_streak: 1, restarts_used: 0 });
    // The second consecutive stop with no progress sets provider_down, with one post.
    r.s.clock.advance(31_000);
    r.sched.tick();
    await r.settle();
    const b2 = r.backend("t1");
    b2.emit({ type: "agent_start" });
    err(b2);
    b2.emit({ type: "agent_settled", aborted: false });
    await r.settle();
    expect(r.s.db.prepare("SELECT fault_class FROM project").get()).toEqual({ fault_class: "provider_down" });
    expect(row(r)).toMatchObject({ state: "ready", provider_error_streak: 2, restarts_used: 0 });
    expect(posts(r).filter((t) => /provider keeps failing/.test(t))).toHaveLength(1);
    // Frozen while the fault is set: a probe failure does not raise it.
    expect(row(r).ready_at).toBe(r.s.clock.wallMs() + 60_000);
  });

  for (let i = 0; i < TRIALS; i++) {
    it(`FS-19: one thread with a permanent 400, the rest healthy: one fault set and clear, then a card, trial ${i + 1}/${TRIALS}`, async () => {
      const r = rig();
      const bad = await live(r, 1);
      const good = await live(r, 2);
      const failRun = async () => {
        const b = r.backend("t1");
        b.emit({ type: "agent_start" });
        // Trials alternate where the failure surfaces: a run end, or a watchdog stop on the error stop.
        if (i % 2 === 0) {
          err(b);
          b.emit({ type: "agent_settled", aborted: false });
        } else {
          err(b);
          await r.sched.actor("t1")?.stopRun({ kind: "resume", rung: "R4", counted: false });
          await r.settle();
          b.emit({ type: "agent_settled", aborted: true });
        }
        await r.settle();
      };
      void bad;
      // Failure 1: no fault yet, the thread waits 30 s. Failure 2: provider_down is set, once.
      await failRun();
      expect(row(r, "t1")).toMatchObject({ state: "ready", provider_error_streak: 1 });
      r.s.clock.advance(31_000);
      r.sched.tick();
      await r.settle();
      await failRun();
      expect(r.s.audit("fault_set")).toHaveLength(1);
      expect(row(r, "t1")).toMatchObject({ state: "ready", provider_error_streak: 2, restarts_used: 0 });
      // The healthy thread is untouched and keeps running; its next healthy message is the probe that clears it.
      expect(row(r, "t2").state).toBe("running");
      good.b.emit({ type: "message_end", stopReason: "stop", errorMessage: null });
      await r.settle();
      expect(r.s.db.prepare("SELECT fault_class FROM project").get()).toEqual({ fault_class: null });
      expect(r.s.audit("fault_clear")).toHaveLength(1);
      expect(row(r, "t2").state).toBe("running");
      expect(prompts(good.b)).toHaveLength(1);
      // The faulty thread is admitted again after the probe time; its next stop does not set the fault again.
      r.s.clock.advance(61_000);
      r.sched.tick();
      await r.settle();
      await failRun();
      expect(r.s.audit("fault_set")).toHaveLength(1);
      expect(row(r, "t1")).toMatchObject({
        state: "waiting_operator",
        state_cause: "provider_error",
        restarts_used: 0,
      });
      const cards = r.s.db.prepare("SELECT status, options FROM decisions").all() as {
        status: string;
        options: string;
      }[];
      expect(cards).toHaveLength(1);
      expect(JSON.parse(cards[0]?.options ?? "[]")).toEqual(["resume", "restart", "cancel the thread"]);
      // One post on set, one on clear; the second thread never stopped.
      expect(posts(r).filter((t) => /provider keeps failing|works again/.test(t))).toHaveLength(2);
      expect(r.runs("t2")).toEqual([{ run_state: "streaming", proc_status: "alive", end_cause: null }]);
    });
  }
});

describe("project faults from provider errors (01 §2.3; D20, D64, D228, D230)", () => {
  const err = (b: FakeBackend) => b.emit({ type: "message_end", stopReason: "error", errorMessage: "503 unavailable" });
  /** The thread's current child ends a run on a provider error with no progress. */
  async function fail(r: Rig, tid: string): Promise<void> {
    const b = r.backend(tid);
    b.emit({ type: "agent_start" });
    err(b);
    b.emit({ type: "agent_settled", aborted: false });
    await r.settle();
  }
  const faultPosts = (r: Rig) => posts(r).filter((t) => /provider keeps failing|works again/.test(t));

  for (let i = 0; i < TRIALS; i++) {
    it(`FS-12: one child's two consecutive provider-error stops set one fault, no restart is spent, trial ${i + 1}/${TRIALS}`, async () => {
      const r = rig();
      await live(r, 1);
      await fail(r, "t1");
      expect(r.s.db.prepare("SELECT fault_class FROM project").get()).toEqual({ fault_class: null });
      r.s.clock.advance(31_000);
      r.sched.tick();
      await r.settle();
      await fail(r, "t1");
      expect(r.s.db.prepare("SELECT fault_class FROM project").get()).toEqual({ fault_class: "provider_down" });
      expect(row(r)).toMatchObject({ state: "ready", provider_error_streak: 2, restarts_used: 0, free_resumes: 0 });
      expect(r.s.audit("fault_set")).toHaveLength(1);
      expect(faultPosts(r)).toHaveLength(1);
      // The fault holds the thread back: no dispatch before the first probe step (1 min).
      r.s.clock.advance(59_000);
      r.sched.tick();
      await r.settle();
      expect(r.runs("t1")).toHaveLength(2);
      // The probe is the thread itself (the coordinator has no event); its success clears the fault, one post.
      r.s.clock.advance(2_000);
      r.sched.tick();
      await r.settle();
      expect(r.runs("t1")).toHaveLength(3);
      const b = r.backend("t1");
      b.emit({ type: "agent_start" });
      b.emit({ type: "message_end", stopReason: "stop", errorMessage: null });
      await r.settle();
      expect(r.s.db.prepare("SELECT fault_class FROM project").get()).toEqual({ fault_class: null });
      expect(faultPosts(r)).toHaveLength(2);
      expect(row(r)).toMatchObject({ restarts_used: 0, free_resumes: 0 });
    });
  }

  it("two children failing without progress inside 10 min: one fault post, no restart burn", async () => {
    const r = rig();
    await live(r, 1);
    await live(r, 2);
    await fail(r, "t1");
    expect(r.s.db.prepare("SELECT fault_class FROM project").get()).toEqual({ fault_class: null });
    await fail(r, "t2");
    expect(r.s.db.prepare("SELECT fault_class FROM project").get()).toEqual({ fault_class: "provider_down" });
    expect(faultPosts(r)).toHaveLength(1);
    expect(r.s.audit("fault_set")).toHaveLength(1);
    for (const t of ["t1", "t2"])
      expect(row(r, t)).toMatchObject({ state: "ready", restarts_used: 0, free_resumes: 0 });
    // Neither child is the lone author, so no repeat rule is armed for either.
    expect(r.s.audit("fault_set")[0]?.detail).toMatchObject({ alone: null });
  });

  it("the probe ladder continues: 1, 2, 5, 10, 10 min, one thread probe per step", async () => {
    const r = rig();
    await live(r, 1);
    await fail(r, "t1");
    r.s.clock.advance(31_000);
    r.sched.tick();
    await r.settle();
    await fail(r, "t1");
    const gaps: number[] = [];
    for (let step = 0; step < 5; step++) {
      const at = row(r).ready_at ?? 0;
      gaps.push(at - r.s.clock.wallMs());
      r.s.clock.advance(at - r.s.clock.wallMs() - 1_000);
      r.sched.tick();
      await r.settle();
      const runs = r.runs("t1").length;
      r.s.clock.advance(1_000);
      r.sched.tick();
      await r.settle();
      expect(r.runs("t1")).toHaveLength(runs + 1);
      await fail(r, "t1");
      expect(r.s.db.prepare("SELECT fault_class FROM project").get()).toEqual({ fault_class: "provider_down" });
    }
    expect(gaps).toEqual([60_000, 120_000, 300_000, 600_000, 600_000]);
    // The probe failures raised nothing: one set post, no clear, the streak frozen at 2 (§2.3).
    expect(faultPosts(r)).toHaveLength(1);
    expect(row(r)).toMatchObject({ provider_error_streak: 2, restarts_used: 0 });
  });
});

describe("shell groups at a stop (D70, 03 §4.1)", () => {
  it("a `cmd &` group (leader gone, members alive) is killed at cancel and its row ends reaped", async () => {
    const r = rig();
    const { actor } = await live(r);
    const g = r.host.addShell({ members: 2 });
    const runId = actor.runId;
    expect(await r.shells.shellStart(runId, { tool_call_id: "c1", pgid: g.pgid })).toEqual({ ok: true, r: {} });
    await r.shells.poll();
    r.host.exit(g.pgid); // the shell leader returned; `&` children keep the group alive
    expect(await r.host.pollGroup(g)).toBe(true);
    const done = r.s.txns.tx("tool_call", (db) => {
      transitionThread(db, r.s.clock, { threadId: "t1", row: "T24", to: "cancelled", cause: "operator" });
      return actor.cancel(db);
    });
    await done();
    await r.settle();
    expect(await r.host.pollGroup(g)).toBe(false);
    expect(r.s.db.prepare("SELECT status FROM child_pgids").all()).toEqual([{ status: "reaped" }]);
    expect(r.runs("t1")).toEqual([{ run_state: "ended", proc_status: "reaped", end_cause: "cancel" }]);
  });

  it("shell_start during a stop is refused with E_STATE and records nothing", async () => {
    const r = rig();
    const { actor } = await live(r);
    await actor.stopRun(R2);
    await r.settle();
    const g = r.host.addShell();
    const out = await r.shells.shellStart(actor.runId, { tool_call_id: "c1", pgid: g.pgid });
    expect(out).toMatchObject({ ok: false, e: { code: "E_STATE" } });
    expect(r.s.db.prepare("SELECT count(*) AS n FROM child_pgids").get()).toEqual({ n: 0 });
  });

  it("a reused pgid is never signalled: the row ends exited with audit pgid_reused", async () => {
    const r = rig();
    const { actor } = await live(r);
    const g = r.host.addShell({ members: 2 });
    await r.shells.shellStart(actor.runId, { tool_call_id: "c1", pgid: g.pgid });
    await r.shells.poll();
    const seen = (r.s.db.prepare("SELECT last_seen_at AS t FROM child_pgids").get() as { t: number }).t;
    // The whole group dies, and a stranger takes the pgid before projectd looks again.
    r.s.clock.advance(5_000);
    r.host.exit(g.pgid);
    for (const p of [g.pgid + 1]) r.host.exit(p);
    const stranger = r.host.foreign({ pgid: g.pgid });
    const done = r.s.txns.tx("tool_call", (db) => {
      transitionThread(db, r.s.clock, { threadId: "t1", row: "T24", to: "cancelled", cause: "operator" });
      return actor.cancel(db);
    });
    await done();
    await r.settle();
    expect(r.host.isProcessAlive(stranger)).toBe(true);
    expect(r.host.signals.some((s) => s.target === -g.pgid)).toBe(false);
    expect(r.s.db.prepare("SELECT status FROM child_pgids").all()).toEqual([{ status: "exited" }]);
    const a = r.s.audit("pgid_reused");
    expect(a).toHaveLength(1);
    expect(a[0]?.detail).toMatchObject({ pgid: g.pgid, last_seen_at: seen });
    // Not unkillable: the slot is free.
    expect(r.runs("t1")).toEqual([{ run_state: "ended", proc_status: "reaped", end_cause: "cancel" }]);
  });
});

describe("the reap is a 02 §7.1 bracket (PP_FAULT reap:*)", () => {
  it("fires after_effect once, between the kill and the closing transaction", async () => {
    const driver = new FaultDriver(parseFaultSpec("reap:after_effect:kill"), { kill: () => undefined });
    installFaultDriver(driver);
    const r = rig();
    const { actor } = await live(r);
    await actor.stopRun(R2);
    await r.settle();
    r.s.clock.advance(31_000);
    r.sched.tick();
    await r.settle();
    expect(driver.fired).toEqual(["reap:after_effect@1:kill"]);
    expect(r.s.audit("reap_start")).toHaveLength(1);
    expect(r.runs("t1")[0]).toMatchObject({ run_state: "ended" });
  });
});
