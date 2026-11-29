// M4-1 (T1): the thread actor and scheduler over FakeChildHost + FakeBackend with a fake clock. The launch guard is
// stood in for (its own tests cover it); everything after it is the production path: T2 → spawn → T3 dispatch → T7
// → T9 through the run-end policy, T4 (spawn or launch failure: config fault, `ready`, no budget), T5 (auth), T6 and
// the R0/R1 paths (counted resume through `stalled`, T12 when the budget is spent), and the reap that frees the slot.

import { describe, expect, it } from "vitest";
import type { HandshakeResult } from "../src/agent/handshake.ts";
import { ShellRegistry } from "../src/agent/shells.ts";
import { enqueueEvent } from "../src/inbox/events.ts";
import { Logger } from "../src/log/logger.ts";
import { Operations } from "../src/ops/operations.ts";
import { FakeBackend } from "../src/testing/fake-backend.ts";
import { FakeChildHost } from "../src/testing/fake-child-host.ts";
import { reportRunEnd } from "../src/thread/report/outcomes.ts";
import type { RunEndPolicy } from "../src/thread/run-end.ts";
import { ThreadScheduler } from "../src/thread/scheduler.ts";
import type { ToolName } from "@pp/protocol";
import { threadRequestHandler } from "../src/thread/stream.ts";
import { type ThreadToolHandler, ThreadTools } from "../src/thread/tools.ts";
import { BUILD, PI_PIN, PKG_VERSION } from "../src/version.ts";
import { type ThreadStore, threadStore } from "./thread-fixture.ts";

const WEB_FETCH = { limits: () => ({ maxBytes: 1, timeoutMs: 1, maxRedirects: 0 }) };

const OK: HandshakeResult = {
  ok: true,
  hello: {} as never,
  ready: { active_tools: [], tools: [] },
};

interface Rig {
  s: ThreadStore;
  host: FakeChildHost;
  sched: ThreadScheduler;
  backends: Map<string, FakeBackend>;
  /** The backend of the thread's current child run. */
  backend(tid: string): FakeBackend;
  /** Drains the scheduler and the actors until nothing moves. */
  settle(): Promise<void>;
  runs(tid: string): { run_state: string; proc_status: string; end_cause: string | null }[];
  brief(tid: string, text?: string): string;
}

function rig(
  o: {
    toml?: string;
    handshake?: () => HandshakeResult | Promise<HandshakeResult>;
    runEnd?: RunEndPolicy;
    onBackend?: (b: FakeBackend) => void;
  } = {},
): Rig {
  const s = threadStore(o.toml === undefined ? {} : { toml: o.toml });
  const host = new FakeChildHost(s.clock);
  const backends = new Map<string, FakeBackend>();
  const log = new Logger({ clock: s.clock, level: "warn", sinks: [], pid: 1, bootId: "b", component: "test" });
  const sched = new ThreadScheduler({
    db: s.db,
    txns: s.txns,
    clock: s.clock,
    ids: s.ids,
    config: s.config,
    host,
    paths: s.project.paths,
    bootId: s.bootId,
    spawn: {
      piAgentDir: s.project.piAgentDir,
      ppPackage: "/nonexistent/pkg.js",
      processEnv: s.project.env,
      auth: { authSource: "auth.json" },
    },
    makeBackend: (_res, runId) => {
      const b = new FakeBackend(s.clock);
      b.state = { ...b.state, sessionFile: `/sessions/${runId}.jsonl` };
      backends.set(runId, b);
      o.onBackend?.(b);
      return b;
    },
    expect: { pkgVersion: PKG_VERSION, piVersion: PI_PIN, build: BUILD },
    shells: new ShellRegistry({ db: s.db, txns: s.txns, clock: s.clock, host }),
    tools: new ThreadTools({ webFetch: WEB_FETCH }),
    ops: new Operations({ txns: s.txns, clock: s.clock, ids: s.ids }),
    webFetch: WEB_FETCH,
    runEnd: o.runEnd ?? reportRunEnd({ config: s.config }),
    onOutbound: () => undefined,
    log,
    sleep: () => Promise.resolve(),
    handshake: () => Promise.resolve(o.handshake?.() ?? OK),
  });
  const r: Rig = {
    s,
    host,
    sched,
    backends,
    backend(tid) {
      const run = (s.db.prepare("SELECT current_run_id AS r FROM threads WHERE id = ?").get(tid) as { r: string }).r;
      const b = backends.get(run);
      if (b === undefined) throw new Error(`no backend for ${tid}`);
      return b;
    },
    async settle() {
      for (let i = 0; i < 20; i++) {
        await sched.drain();
        await new Promise((res) => setImmediate(res));
      }
    },
    runs: (tid) =>
      s.db
        .prepare(
          "SELECT run_state, proc_status, end_cause FROM thread_runs WHERE thread_id = ? ORDER BY started_at, id",
        )
        .all(tid) as ReturnType<Rig["runs"]>,
    brief(tid, text = "do the thing") {
      const seq = Number(tid.slice(1));
      return s.txns.tx("thread_start", (db) =>
        enqueueEvent({ db, clock: s.clock, ids: s.ids }, { kind: "brief", target: `t${seq}`, payload: { text } }),
      );
    },
  };
  return r;
}

const states = (r: Rig, tid: string) =>
  r.s
    .audit("state.thread")
    .filter((a) => a.subject === tid)
    .map((a) => `${String(a.detail["from"])}>${String(a.detail["to"])}:${String(a.detail["cause"])}`);

describe("thread actor: the happy path", () => {
  it("T2 → spawn → T3 dispatches the brief → T7 → T9 → policy stop → reap frees the slot", async () => {
    const r = rig();
    r.s.thread(1, { workspace: { kind: "none", status: "active" } });
    const brief = r.brief("t1");
    r.sched.kick();
    await r.settle();
    const b = r.backend("t1");
    expect(b.sequence()).toEqual(["call:prompt"]);
    expect(b.trace[0]).toMatchObject({ kind: "call", method: "prompt" });
    const prompt = (b.trace[0] as { text: string }).text;
    expect(prompt).toContain("pp: run 1, 1 event delivered.");
    expect(prompt).toContain(`<event id="${brief}" kind="brief" origin="coordinator" trust="authority"`);
    expect(r.runs("t1")).toEqual([{ run_state: "dispatching", proc_status: "alive", end_cause: null }]);
    // The session file is recorded for a later `--session` respawn.
    expect(r.s.db.prepare("SELECT session_file FROM thread_runs WHERE thread_id = 't1'").get()).toMatchObject({
      session_file: expect.stringMatching(/^\/sessions\//) as unknown,
    });

    b.emit({ type: "agent_start" });
    b.emit({ type: "turn_end", usage: { input_tokens: 10, output_tokens: 5, cache_tokens: 0, cost_micros: 7 } });
    b.emit({ type: "agent_settled", aborted: false });
    await r.settle();
    // O7 miss 1: the brief is re-delivered in nudge mode in the same child, counted once.
    expect(b.sequence().filter((x) => x === "call:prompt")).toHaveLength(2);
    expect(r.s.db.prepare("SELECT status, attempts FROM events WHERE id = ?").get(brief)).toEqual({
      status: "delivered",
      attempts: 1,
    });
    b.emit({ type: "agent_start" });
    b.emit({ type: "agent_settled", aborted: false });
    await r.settle();
    // O7 miss 2: the child stops; the thread waits for the coordinator, the brief requeued and counted again.
    expect(r.s.state("t1")).toMatchObject({ state: "waiting_coordinator", state_cause: "no_report" });
    expect(r.runs("t1")).toEqual([{ run_state: "ended", proc_status: "reaped", end_cause: "run_end" }]);
    expect(r.s.db.prepare("SELECT status, attempts FROM events WHERE id = ?").get(brief)).toEqual({
      status: "queued",
      attempts: 2,
    });
    expect(r.s.db.prepare("SELECT thread_id, cost_micros FROM usage").all()).toEqual([
      { thread_id: "t1", cost_micros: 7 },
    ]);
    expect(states(r, "t1")).toEqual(["queued>running:T2", "running>waiting_coordinator:T9:no_report"]);
    const runAudit = r.s.audit("state.run").map((a) => `${String(a.detail["from"])}>${String(a.detail["to"])}`);
    expect(runAudit).toEqual([
      "none>launching",
      "launching>dispatching",
      "dispatching>streaming",
      "streaming>settled",
      "settled>dispatching",
      "dispatching>streaming",
      "streaming>settled",
      "settled>ending",
      "ending>ended",
    ]);
    // A clean end closed stdin first (03 §4.2).
    expect(b.sequence()).toContain("call:close_stdin");
    // The entry hint flushed a digest for the coordinator (D106, D108).
    expect(r.s.db.prepare("SELECT count(*) AS n FROM events WHERE kind = 'digest'").get()).toEqual({ n: 1 });
  });

  it("a dispatch decision continues in the same child with a new run_gen (O4 seam)", async () => {
    let n = 0;
    const r = rig({
      runEnd: (i) => {
        n++;
        i.db.prepare("UPDATE events SET status = 'acked' WHERE delivered_dispatch_id = ?").run(i.dispatchId);
        i.db.prepare("UPDATE dispatches SET outcome = 'passed', settled_at = 1 WHERE id = ?").run(i.dispatchId);
        return n === 1 ? { next: "dispatch", mode: "continue" } : { next: "stop", row: "T9", to: "done", cause: null };
      },
    });
    r.s.thread(1);
    r.brief("t1");
    r.sched.kick();
    await r.settle();
    const b = r.backend("t1");
    b.emit({ type: "agent_start" });
    b.emit({ type: "agent_settled", aborted: false });
    await r.settle();
    expect(b.sequence().filter((x) => x === "call:prompt")).toHaveLength(2);
    expect((b.trace.filter((t) => t.kind === "call")[1] as { text: string }).text).toMatch(
      /^pp: run 2, 1 event delivered/,
    );
    expect(r.s.db.prepare("SELECT mode, run_gen FROM dispatches ORDER BY run_gen").all()).toEqual([
      { mode: "initial", run_gen: 1 },
      { mode: "continue", run_gen: 2 },
    ]);
    b.emit({ type: "agent_start" });
    b.emit({ type: "agent_settled", aborted: false });
    await r.settle();
    expect(r.s.state("t1").state).toBe("done");
    expect(r.runs("t1")).toHaveLength(1);
  });

  it("max_running children at once; a reap admits the next thread (int.slot_free)", async () => {
    const r = rig({ toml: "[threads]\nmax_running = 1\n" });
    r.s.thread(1);
    r.s.thread(2);
    r.brief("t1");
    r.brief("t2");
    r.sched.kick();
    await r.settle();
    expect([r.s.state("t1").state, r.s.state("t2").state]).toEqual(["running", "queued"]);
    const b = r.backend("t1");
    for (let i = 0; i < 2; i++) {
      b.emit({ type: "agent_start" });
      b.emit({ type: "agent_settled", aborted: false });
      await r.settle();
    }
    expect([r.s.state("t1").state, r.s.state("t2").state]).toEqual(["waiting_coordinator", "running"]);
  });
});

describe("thread actor: launch and preflight failures", () => {
  it("T4: a launch rejection sets a config fault; the thread is ready again at the probe time, no budget used", async () => {
    const r = rig({ handshake: () => ({ ok: false, reason: "tools", detail: "extra tool evil" }) });
    r.s.thread(1);
    r.brief("t1");
    r.sched.kick();
    await r.settle();
    expect(r.s.state("t1")).toEqual({ state: "ready", state_cause: "config", ready_at: r.s.clock.wallMs() + 60_000 });
    expect(r.s.db.prepare("SELECT fault_class FROM project").get()).toEqual({ fault_class: "config" });
    expect(r.s.db.prepare("SELECT restarts_used FROM threads").get()).toEqual({ restarts_used: 0 });
    expect(r.runs("t1")).toEqual([{ run_state: "ended", proc_status: "reaped", end_cause: "launch_rejected" }]);
    // The fault blocks admission until it clears (the coordinator probes).
    r.s.clock.advance(120_000);
    r.sched.kick();
    await r.settle();
    expect(r.s.state("t1").state).toBe("ready");
  });

  it("T4: a spawn that throws ends the run never_started and sets a config fault", async () => {
    const r = rig();
    r.host.failSpawn = new Error("ENOENT: pi");
    r.s.thread(1);
    r.sched.kick();
    await r.settle();
    expect(r.s.state("t1")).toMatchObject({ state: "ready", state_cause: "config" });
    expect(r.runs("t1")).toEqual([{ run_state: "ended", proc_status: "never_started", end_cause: "spawn_failed" }]);
  });

  it("T5: an auth preflight failure sets an auth fault; the brief is requeued, not counted", async () => {
    const r = rig({
      onBackend: (b) => b.respond("prompt", { ok: false, error: "No API key found for pp-faux/faux-1" }),
    });
    r.s.thread(1);
    const brief = r.brief("t1");
    r.sched.kick();
    await r.settle();
    expect(r.s.state("t1")).toMatchObject({ state: "ready", state_cause: "auth" });
    expect(r.s.db.prepare("SELECT fault_class FROM project").get()).toEqual({ fault_class: "auth" });
    expect(r.s.db.prepare("SELECT status, attempts FROM events WHERE id = ?").get(brief)).toEqual({
      status: "queued",
      attempts: 0,
    });
    expect(r.s.db.prepare("SELECT outcome FROM dispatches").get()).toEqual({ outcome: "rejected" });
    expect(r.s.db.prepare("SELECT restarts_used FROM threads").get()).toEqual({ restarts_used: 0 });
  });
});

describe("thread actor: crashes are counted resumes (T6, R0, R1 → T10 → T13, or T12)", () => {
  it("T6: a busy preflight failure → stalled → ready, restarts_used + 1, brief requeued uncounted", async () => {
    let first = true;
    const r = rig({
      onBackend: (b) => {
        if (first) b.respond("prompt", { ok: false, error: "Agent is already processing" });
        first = false;
      },
    });
    r.s.thread(1);
    const brief = r.brief("t1");
    r.sched.kick();
    await r.settle();
    expect(states(r, "t1").slice(0, 3)).toEqual([
      "queued>running:T2",
      "running>stalled:T6:R0",
      "stalled>ready:T13:resume:R0",
    ]);
    expect(r.s.db.prepare("SELECT restarts_used FROM threads").get()).toEqual({ restarts_used: 1 });
    expect(r.s.db.prepare("SELECT attempts FROM events WHERE id = ?").get(brief)).toEqual({ attempts: 0 });
    expect(r.s.audit("wd.R0")).toHaveLength(1);
  });

  it("R1: an unexpected exit; the next admission respawns with --session; T12 once the budget is spent", async () => {
    const r = rig();
    r.s.thread(1);
    r.brief("t1");
    r.sched.kick();
    await r.settle();
    for (let i = 0; i < 3; i++) {
      const b = r.backend("t1");
      b.emit({ type: "agent_start" });
      b.emit({ type: "exit", code: 1, signal: null });
      await r.settle();
    }
    // restart_budget = 2: two resumes, then the third crash fails the thread with an operator post.
    expect(states(r, "t1")).toEqual([
      "queued>running:T2",
      "running>stalled:T10:R1",
      "stalled>ready:T13:resume:R1",
      "ready>running:T2",
      "running>stalled:T10:R1",
      "stalled>ready:T13:resume:R1",
      "ready>running:T2",
      "running>stalled:T10:R1",
      "stalled>failed:T12:restart_budget:R1",
    ]);
    const posts = r.s.db.prepare("SELECT text FROM messages WHERE dir = 'out'").all() as { text: string }[];
    expect(posts.map((p) => p.text)).toEqual([
      expect.stringMatching(/^t1 failed: its process kept failing \(R1/) as unknown,
    ]);
    // Each respawn continued the first child's pi session.
    expect(r.runs("t1")).toHaveLength(3);
    const argvs = [...r.backends.keys()].map((id) => r.host.child(id).spec.argv);
    expect(argvs[0]).not.toContain("--session");
    expect(argvs[1]).toContain("--session");
    expect(r.runs("t1").every((x) => x.run_state === "ended")).toBe(true);
  });

  it("R0: no agent_start within the start window after the prompt", async () => {
    const r = rig();
    r.s.thread(1);
    r.brief("t1");
    r.sched.kick();
    await r.settle();
    r.s.clock.advance(119_000);
    r.sched.tick();
    await r.settle();
    expect(r.s.state("t1").state).toBe("running");
    r.s.clock.advance(2000);
    r.sched.tick();
    await r.settle();
    expect(states(r, "t1")).toContain("running>stalled:T10:R0");
  });

  it("projectd stop: the child stops and the thread is ready again, not counted", async () => {
    const r = rig();
    r.s.thread(1);
    r.brief("t1");
    r.sched.kick();
    await r.settle();
    await r.sched.stop();
    expect(r.s.state("t1")).toMatchObject({ state: "ready", state_cause: "projectd_stop" });
    expect(r.s.db.prepare("SELECT restarts_used FROM threads").get()).toEqual({ restarts_used: 0 });
    expect(r.runs("t1")).toEqual([{ run_state: "ended", proc_status: "reaped", end_cause: "projectd_stop" }]);
  });
});

describe("thread tools seam", () => {
  const req = (m: string, args: unknown, raw: unknown = args) => ({
    id: 1,
    m,
    p: { tool_call_id: "c1", args, raw_args: raw },
  });
  const report = { kind: "done", summary: "ok" };

  it("authorizes by type, fences to the run, and runs a registered handler once per run", async () => {
    const s = threadStore();
    const handlers = new Map<ToolName, ThreadToolHandler>();
    const run = { dispatchId: "d1", runGen: 3, scope: "e1", terminalAccepted: false };
    let current: typeof run | undefined = run;
    const handle = threadRequestHandler(
      { threadId: "t1", type: "readonly", runId: "r1", run: () => current },
      new ThreadTools({ webFetch: { limits: () => ({ maxBytes: 1, timeoutMs: 1, maxRedirects: 0 }) } }, handlers),
      new ShellRegistry({ db: s.db, txns: s.txns, clock: s.clock, host: new FakeChildHost(s.clock) }),
    );
    const code = async (o: Promise<unknown> | unknown) => ((await o) as { ok: boolean; e?: { code: string } }).e?.code;
    expect(await code(handle(req("report", report)))).toBe("E_UNAVAILABLE");
    expect(await code(handle(req("thread_start", {})))).toBe("E_NOT_ALLOWED");
    expect(await code(handle(req("bogus", {})))).toBe("E_UNKNOWN_METHOD");
    expect(await code(handle(req("report", { kind: "nope" })))).toBe("E_SCHEMA");
    expect(await code(handle(req("report", report, { kind: "nope" })))).toBe("E_SCHEMA");
    expect(await code(handle({ id: 2, m: "shell_start", p: { tool_call_id: "c", pgid: 5 } }))).toBe("E_NOT_ALLOWED");
    const calls: unknown[] = [];
    handlers.set("report", (_deps, args, c) => {
      calls.push({ thread: c.threadId, run: c.runId, runGen: c.run?.runGen, args });
      return { report_id: "x", accepted: true };
    });
    expect(await handle(req("report", report))).toEqual({ ok: true, r: { report_id: "x", accepted: true } });
    expect(calls).toEqual([{ thread: "t1", run: "r1", runGen: 3, args: report }]);
    // 01 §4 rule 2: after the accepted terminal tool every role tool of the run is stale.
    expect(await code(handle(req("report", report)))).toBe("E_STALE_RUN");
    current = undefined;
    expect(await code(handle(req("report", report)))).toBe("E_STALE_RUN");
  });
});
