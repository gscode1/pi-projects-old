// M4-4 (T1): the thread run-end outcomes O1-O7 (01 §1.4), thread acks (D61), tickets and `wake_me` timers (01 §1.5,
// D76), late events (D71) and the no-progress count (D1), over the production thread path: `ThreadScheduler` →
// `ThreadActor` → the agent channel (frames written as the child) → the registered report/wait handlers →
// `reportRunEnd`, with FakeChildHost + FakeBackend and a fake clock. Each O row is checked on the exported trace
// (04 §8.3), so the assertions read what graders read. FS-5 and FS-6 (06 §2.2) run 10 times each.

import { join } from "node:path";
import { encodeFrame, type Frame, FrameDecoder, PROTOCOL_MAJOR } from "@pp/protocol";
import { describe, expect, it } from "vitest";
import type { HandshakeResult } from "../src/agent/handshake.ts";
import { ShellRegistry } from "../src/agent/shells.ts";
import { createProjectdCard } from "../src/cards/create.ts";
import type { ToolRun } from "../src/coord/tools.ts";
import { threadSendHandler } from "../src/coord/thread-tools/send.ts";
import { commitDispatch } from "../src/inbox/dispatch.ts";
import { enqueueEvent } from "../src/inbox/events.ts";
import { Logger } from "../src/log/logger.ts";
import { Operations } from "../src/ops/operations.ts";
import { FakeBackend } from "../src/testing/fake-backend.ts";
import { FakeChildHost } from "../src/testing/fake-child-host.ts";
import { FakeWorkspaceProvider } from "../src/testing/fake-workspace-provider.ts";
import { type OutcomeEnv, reportRunEnd } from "../src/thread/report/outcomes.ts";
import { ThreadScheduler } from "../src/thread/scheduler.ts";
import { threadWorkspaceHooks } from "../src/thread/workspace-hooks.ts";
import { fireDueTimers } from "../src/timers/fire.ts";
import { wakeMe } from "../src/timers/wake.ts";
import { exportTrace } from "../src/trace/export.ts";
import { BUILD, PI_PIN, PKG_VERSION } from "../src/version.ts";
import { WorkspaceService } from "../src/workspace/service.ts";
import { tempDir } from "./helpers.ts";
import { type ThreadStore, threadStore } from "./thread-fixture.ts";

const WEB_FETCH = { limits: () => ({ maxBytes: 1, timeoutMs: 1, maxRedirects: 0 }) };
const OK: HandshakeResult = { ok: true, hello: {} as never, ready: { active_tools: [], tools: [] } };

type Res = { ok: true; r: Record<string, unknown> } | { ok: false; e: { code: string; message: string } };

interface Rig {
  s: ThreadStore;
  ops: Operations;
  sched: ThreadScheduler;
  backend(tid: string): FakeBackend;
  settle(): Promise<void>;
  /** A role tool call as the child makes it: `tool_start`, the request frame, its answer, `tool_end`. */
  call(tid: string, m: string, args: Record<string, unknown>): Promise<Res>;
  /** A built-in tool call (`bash`): progress for O4's count. */
  builtin(tid: string): void;
  /** Ends the run in progress (`agent_start` if not yet sent, then `agent_settled`). */
  end(tid: string, o?: { error?: boolean }): Promise<void>;
  brief(tid: string, text?: string): string;
  /** The coordinator's `thread_send` (T17/T21/T21b, T-satisfy for a ticket). */
  send(tid: string, text: string, ticketId?: string): Record<string, unknown>;
  prompts(tid: string): string[];
  states(tid: string): string[];
  trace(tid: string): { name: string; attributes: Record<string, unknown>; op_id?: string; event_id?: string }[];
  event(id: string): { status: string; attempts: number; ack_op_id: string | null };
  thread(tid: string): Record<string, unknown>;
  posts(): string[];
  hints(): Record<string, unknown>[];
}

function rig(o: { toml?: string; workspace?: OutcomeEnv["workspace"]; onCoordinatorEvent?: () => void } = {}): Rig {
  const s = threadStore(o.toml === undefined ? {} : { toml: o.toml });
  const host = new FakeChildHost(s.clock);
  const backends = new Map<string, FakeBackend>();
  const log = new Logger({ clock: s.clock, level: "warn", sinks: [], pid: 1, bootId: "b", component: "test" });
  const ops = new Operations({ txns: s.txns, clock: s.clock, ids: s.ids });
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
      backends.set(runId, b);
      return b;
    },
    expect: { pkgVersion: PKG_VERSION, piVersion: PI_PIN, build: BUILD },
    shells: new ShellRegistry({ db: s.db, txns: s.txns, clock: s.clock, host }),
    ops,
    webFetch: WEB_FETCH,
    runEnd: reportRunEnd({
      config: s.config,
      ...(o.workspace === undefined ? {} : { workspace: o.workspace }),
      ...(o.onCoordinatorEvent === undefined ? {} : { onCoordinatorEvent: o.onCoordinatorEvent }),
    }),
    onOutbound: () => undefined,
    log,
    sleep: () => Promise.resolve(),
    handshake: () => Promise.resolve(OK),
  });
  const runOf = (tid: string) =>
    (s.db.prepare("SELECT current_run_id AS r FROM threads WHERE id = ?").get(tid) as { r: string }).r;
  const backend = (tid: string) => {
    const b = backends.get(runOf(tid));
    if (b === undefined) throw new Error(`no backend for ${tid}`);
    return b;
  };
  const frames = new Map<string, Frame[]>();
  const framesOf = (runId: string): Frame[] => {
    let got = frames.get(runId);
    if (got === undefined) {
      const list: Frame[] = [];
      const dec = new FrameDecoder();
      host.child(runId).agentIn.on("data", (b: Buffer) => list.push(...dec.push(b)));
      frames.set(runId, list);
      got = list;
    }
    return got;
  };
  const started = new Set<FakeBackend>();
  const start = (b: FakeBackend) => {
    if (started.has(b)) return;
    started.add(b);
    b.emit({ type: "agent_start" });
  };
  let n = 0;

  // The coordinator's side for `thread_send`: one coordinator run with a delivered notice.
  const coordRun = s.ids();
  s.db
    .prepare(
      `INSERT INTO thread_runs (id, role, thread_id, run_state, proc_status, agent_dir, daemon_boot_id, started_at)
       VALUES (?, 'coordinator', NULL, 'launching', 'alive', ?, ?, ?)`,
    )
    .run(coordRun, join(s.project.paths.agents, coordRun), s.bootId, s.clock.wallMs());
  const ctx = { db: s.db, clock: s.clock, ids: s.ids };
  const c = s.txns.tx("dispatch", () =>
    commitDispatch(ctx, {
      owner: "coordinator",
      threadRunId: coordRun,
      mode: "initial",
      eventIds: [enqueueEvent(ctx, { kind: "notice", target: "coordinator", payload: { text: "x" } })],
    }),
  );
  const coord: ToolRun = { dispatchId: c.dispatchId, runGen: c.runGen, scope: c.scopeEventId, terminalAccepted: false };
  const send = threadSendHandler({
    db: s.db,
    txns: s.txns,
    clock: s.clock,
    ids: s.ids,
    ops,
    config: s.config,
    onOutbound: () => undefined,
    log,
    currentRun: () => coord,
    workspace: new WorkspaceService({
      db: s.db,
      txns: s.txns,
      ops,
      clock: s.clock,
      ids: s.ids,
      provider: new FakeWorkspaceProvider({ root: s.project.repo, worktreesDir: tempDir("pp-wt-"), vcs: "git" }),
      hooks: threadWorkspaceHooks({ clock: s.clock, ids: s.ids, config: s.config }),
      limits: () => ({ snapshotMaxFiles: 1000, snapshotMaxBytes: 1 << 26 }),
    }),
    threads: () => sched,
  });

  const r: Rig = {
    s,
    ops,
    sched,
    backend,
    async settle() {
      for (let i = 0; i < 20; i++) {
        await sched.drain();
        await new Promise((res) => setImmediate(res));
      }
    },
    async call(tid, m, args) {
      const runId = runOf(tid);
      const b = backend(tid);
      start(b);
      const got = framesOf(runId);
      const id = ++n;
      const toolCallId = `call-${id}`;
      b.emit({ type: "tool_start", toolCallId, toolName: m });
      host
        .child(runId)
        .agentOut.write(
          encodeFrame({ v: PROTOCOL_MAJOR, id, t: "req", m, p: { tool_call_id: toolCallId, args, raw_args: args } }),
        );
      let res: Frame | undefined;
      for (let i = 0; i < 500 && res === undefined; i++) {
        await new Promise((x) => setImmediate(x));
        res = got.find((f) => f.t === "res" && f.id === id);
      }
      if (res === undefined || res.t !== "res") throw new Error(`no answer to ${m}`);
      b.emit({ type: "tool_end", toolCallId, isError: !res.ok });
      await r.settle();
      return res.ok
        ? { ok: true, r: res.r as Record<string, unknown> }
        : { ok: false, e: res.e as { code: string; message: string } };
    },
    builtin(tid) {
      const b = backend(tid);
      start(b);
      const toolCallId = `bash-${++n}`;
      b.emit({ type: "tool_start", toolCallId, toolName: "bash" });
      b.emit({ type: "tool_end", toolCallId, isError: false });
    },
    async end(tid, e = {}) {
      const b = backend(tid);
      start(b);
      if (e.error === true) b.emit({ type: "message_end", stopReason: "error", errorMessage: "overloaded" });
      b.emit({ type: "agent_settled", aborted: false });
      started.delete(b);
      await r.settle();
    },
    brief(tid, text = "do the thing") {
      return s.txns.tx("thread_start", (db) =>
        enqueueEvent(
          { db, clock: s.clock, ids: s.ids },
          { kind: "brief", target: tid as `t${number}`, payload: { text } },
        ),
      );
    },
    send(tid, text, ticketId) {
      return send(
        { thread_id: tid, text, ...(ticketId === undefined ? {} : { ticket_id: ticketId }) },
        coord,
      ) as Record<string, unknown>;
    },
    prompts: (tid) =>
      [...backends.entries()]
        .filter(
          ([run]) =>
            (s.db.prepare("SELECT thread_id FROM thread_runs WHERE id = ?").get(run) as { thread_id: string })
              .thread_id === tid,
        )
        .flatMap(([, b]) =>
          b.trace.filter((t) => t.kind === "call" && t.method === "prompt").map((t) => (t as { text: string }).text),
        ),
    states: (tid) =>
      s
        .audit("state.thread")
        .filter((a) => a.subject === tid)
        .map((a) => `${String(a.detail["from"])}>${String(a.detail["to"])}:${String(a.detail["cause"])}`),
    trace: (tid) =>
      exportTrace(s.db, { logsDir: s.project.paths.logs, filter: { threadId: tid } }).map((t) => ({
        name: t.name,
        attributes: t.attributes as Record<string, unknown>,
        ...(t.op_id === undefined ? {} : { op_id: t.op_id }),
        ...(t.event_id === undefined ? {} : { event_id: t.event_id }),
      })),
    event: (id) =>
      s.db.prepare("SELECT status, attempts, ack_op_id FROM events WHERE id = ?").get(id) as ReturnType<Rig["event"]>,
    thread: (tid) => s.db.prepare("SELECT * FROM threads WHERE id = ?").get(tid) as Record<string, unknown>,
    posts: () =>
      (s.db.prepare("SELECT text FROM messages WHERE dir = 'out' ORDER BY id").all() as { text: string }[]).map(
        (x) => x.text,
      ),
    hints: () =>
      (s.db.prepare("SELECT payload FROM events WHERE kind = 'hint' ORDER BY id").all() as { payload: string }[]).map(
        (x) => JSON.parse(x.payload) as Record<string, unknown>,
      ),
  };
  return r;
}

async function admitted(o: Parameters<typeof rig>[0] = {}, text?: string): Promise<{ r: Rig; brief: string }> {
  const r = rig(o);
  r.s.thread(1, { workspace: { kind: "none", status: "active" } });
  const brief = r.brief("t1", text);
  r.sched.kick();
  await r.settle();
  expect(r.s.state("t1").state).toBe("running");
  return { r, brief };
}

function ok(res: Res): Record<string, unknown> {
  if (!res.ok) throw new Error(`expected ok, got ${res.e.code}: ${res.e.message}`);
  return res.r;
}

function code(res: Res): string | undefined {
  return res.ok ? undefined : res.e.code;
}

const names = (t: ReturnType<Rig["trace"]>, prefix: string) =>
  t.filter((x) => x.name.startsWith(prefix)).map((x) => x.name);
const transitions = (t: ReturnType<Rig["trace"]>) =>
  t
    .filter((x) => x.name === "state.thread")
    .map((x) => `${String(x.attributes["from"])}>${String(x.attributes["to"])}:${String(x.attributes["cause"])}`);

describe("O1 done (D61, D67, D71)", () => {
  it("acks the dispatch's events with the report op, cancels obligations, supersedes late events, snapshots after reap", async () => {
    const calls: string[] = [];
    const { r, brief } = await admitted({
      workspace: {
        terminal: () => {
          calls.push(
            `terminal:${String((r.s.db.prepare("SELECT state FROM threads WHERE id = 't1'").get() as { state: string }).state)}`,
          );
          return {};
        },
        snapshot: async (tid) => {
          const run = r.s.db.prepare("SELECT run_state FROM thread_runs WHERE thread_id = ?").get(tid) as {
            run_state: string;
          };
          calls.push(`snapshot:${run.run_state}`);
          return { headSha: "a".repeat(40) };
        },
      },
    });
    const timer = ok(await r.call("t1", "wake_me", { in_minutes: 30, reason: "check CI" }));
    const ticket = ok(await r.call("t1", "ask_coordinator", { question: "which branch?" }));
    // Late events (D71): a coordinator message (T21b) and an operator attach arrive while the run is in progress.
    const late = r.send("t1", "also do X")["event_id"] as string;
    const attached = r.s.txns.tx("dispatch", (db) =>
      enqueueEvent(
        { db, clock: r.s.clock, ids: r.s.ids },
        { kind: "operator_attached", target: "t1", payload: { text: "hi" } },
      ),
    );
    r.builtin("t1");
    const rep = ok(await r.call("t1", "report", { kind: "done", summary: "all done", next: "merge it" }));
    expect(rep).toMatchObject({ accepted: true, replayed: false });
    // 01 §4 rule 2: nothing after the accepted terminal tool.
    expect(code(await r.call("t1", "wake_me", { in_minutes: 5, reason: "x" }))).toBe("E_STALE_RUN");
    await r.end("t1");

    expect(r.s.state("t1")).toMatchObject({ state: "done", state_cause: null });
    const reportOp = (
      r.s.db.prepare("SELECT op_id FROM reports WHERE id = ?").get(rep["report_id"]) as { op_id: string }
    ).op_id;
    expect(r.event(brief)).toEqual({ status: "acked", attempts: 0, ack_op_id: reportOp });
    expect(r.event(late).status).toBe("superseded");
    expect(r.event(attached).status).toBe("superseded");
    expect(r.posts().some((p) => p.startsWith("Your input to t1") && p.endsWith("t1 is done."))).toBe(true);
    expect(r.s.db.prepare("SELECT status FROM timers WHERE id = ?").get(timer["timer_id"])).toEqual({
      status: "cancelled",
    });
    expect(r.s.db.prepare("SELECT status FROM tickets WHERE id = ?").get(ticket["ticket_id"])).toEqual({
      status: "cancelled",
    });
    const done = r.hints().find((h) => h["flush"] === "done");
    expect(done).toMatchObject({ thread_id: "t1", kind: "done", next: "merge it", superseded: [late, attached] });
    expect(r.s.db.prepare("SELECT count(*) AS n FROM events WHERE kind = 'digest'").get()).toEqual({ n: 1 });
    // D67: the terminal step in the run-end transaction, the snapshot only after the reap; no push by default (D39).
    expect(calls).toEqual(["terminal:running", "snapshot:ended"]);

    const t = r.trace("t1");
    expect(transitions(t)).toEqual(["queued>running:T2", "running>done:T9"]);
    expect(t.find((x) => x.name === "event.acked" && x.event_id === brief)?.op_id).toBe(reportOp);
    expect(names(t, "op.report")).toEqual(["op.report", "op.report"]);
    expect(t.some((x) => x.name === "audit.report_accepted")).toBe(true);
    expect(t.filter((x) => x.name === "event.superseded").map((x) => x.event_id)).toEqual(
      expect.arrayContaining([late, attached]),
    );
  });

  it("D280: a done thread is never pushed by projectd, even with a remote configured", async () => {
    const calls: string[] = [];
    const { r } = await admitted({
      toml: '[workspace]\npush_remote = "origin"\n',
      workspace: {
        terminal: () => ({}),
        snapshot: async () => (calls.push("snapshot"), { headSha: "b".repeat(40) }),
      },
    });
    ok(await r.call("t1", "report", { kind: "done", summary: "ok" }));
    await r.end("t1");
    expect(calls).toEqual(["snapshot"]);
  });
});

describe("D274 observe at done", () => {
  it.each(["done", "failed"] as const)(
    "a %s thread is probed read-only only on done, and only with a remote",
    async (kind) => {
      const calls: string[] = [];
      const { r } = await admitted({
        toml: '[workspace]\npush_remote = "origin"\n',
        workspace: {
          terminal: () => ({}),
          snapshot: async () => (calls.push("snapshot"), { headSha: "d".repeat(40) }),
          observe: async (_tid, remote) => (calls.push(`observe:${remote}`), true),
        },
      });
      ok(await r.call("t1", "report", { kind, summary: "x" }));
      await r.end("t1");
      expect(calls).toEqual(kind === "done" ? ["snapshot", "observe:origin"] : ["snapshot"]);
    },
  );
});

describe("coordinator kick at run end", () => {
  it("every run end kicks the coordinator, so its hint or digest does not wait for the tick", async () => {
    let kicks = 0;
    const { r } = await admitted({ onCoordinatorEvent: () => void kicks++ });
    expect(kicks).toBe(0);
    ok(await r.call("t1", "report", { kind: "done", summary: "wrote it" }));
    await r.end("t1");
    expect(r.s.state("t1").state).toBe("done");
    expect(r.hints().find((h) => h["flush"] === "done")).toBeDefined();
    expect(kicks).toBe(1);
  });
});

describe("O2 failed (D73)", () => {
  it("posts 't1 failed: summary', flushes the digest, snapshots without a push", async () => {
    const calls: string[] = [];
    const { r, brief } = await admitted({
      workspace: {
        terminal: () => (calls.push("terminal"), {}),
        snapshot: async () => (calls.push("snapshot"), { headSha: "c".repeat(40) }),
      },
    });
    ok(await r.call("t1", "report", { kind: "failed", summary: "tests do not build" }));
    await r.end("t1");
    expect(r.s.state("t1").state).toBe("failed");
    expect(r.event(brief).status).toBe("acked");
    expect(r.posts()).toContain("t1 failed: tests do not build");
    expect(r.hints().find((h) => h["flush"] === "failed")).toMatchObject({ kind: "failed" });
    expect(calls).toEqual(["terminal", "snapshot"]);
    expect(transitions(r.trace("t1"))).toEqual(["queued>running:T2", "running>failed:T9"]);
  });
});

describe("O3 decision (D10)", () => {
  it("checkpoint or waiting with an open blocking card → waiting_operator(decision)", async () => {
    for (const kind of ["checkpoint", "waiting"] as const) {
      const { r } = await admitted();
      // A card made while the thread runs (T23): applied at the run end.
      r.s.txns.tx("decision", (db) =>
        createProjectdCard({ db, txns: r.s.txns, clock: r.s.clock, ids: r.s.ids, ops: r.ops }, db, {
          threadId: "t1",
          cause: "no_report",
          since: 1,
        }),
      );
      ok(await r.call("t1", "report", { kind, summary: "need a decision" }));
      await r.end("t1");
      expect(r.s.state("t1")).toMatchObject({ state: "waiting_operator", state_cause: "decision" });
      expect(transitions(r.trace("t1"))).toEqual(["queued>running:T2", "running>waiting_operator:T9:decision"]);
    }
  });
});

describe("O4 continue in the same child", () => {
  it("checkpoint dispatches the next run with the pending events coalesced, else 'continue'", async () => {
    const { r, brief } = await admitted();
    r.builtin("t1");
    const msg = r.send("t1", "one more thing")["event_id"] as string;
    ok(await r.call("t1", "report", { kind: "checkpoint", summary: "half way" }));
    await r.end("t1");
    expect(r.s.state("t1").state).toBe("running");
    expect(r.event(brief).status).toBe("acked");
    expect(r.event(msg).status).toBe("delivered");
    const p = r.prompts("t1");
    expect(p).toHaveLength(2);
    expect(p[1]).toContain(`<event id="${msg}" kind="thread_message"`);
    ok(await r.call("t1", "report", { kind: "checkpoint", summary: "three quarters" }));
    await r.end("t1");
    expect(r.prompts("t1")[2]).toContain('kind="continue"');
    expect(r.hints().filter((h) => String(h["text"]).startsWith("t1 checkpoint:"))).toHaveLength(2);
    // One child for all runs.
    expect(r.s.db.prepare("SELECT count(*) AS n FROM thread_runs WHERE thread_id = 't1'").get()).toEqual({ n: 1 });
  });

  it("the 3rd consecutive idle checkpoint → waiting_coordinator(no_progress) (D1)", async () => {
    const { r } = await admitted();
    r.builtin("t1");
    ok(await r.call("t1", "report", { kind: "checkpoint", summary: "worked" }));
    await r.end("t1");
    for (let i = 1; i <= 3; i++) {
      expect(r.s.state("t1").state).toBe("running");
      ok(await r.call("t1", "report", { kind: "checkpoint", summary: `idle ${i}` }));
      await r.end("t1");
    }
    expect(r.s.state("t1")).toMatchObject({ state: "waiting_coordinator", state_cause: "no_progress" });
    expect(r.thread("t1")["checkpoint_streak"]).toBe(0);
    expect(r.hints().find((h) => h["flush"] === "waiting_coordinator")).toMatchObject({ thread_id: "t1" });
    expect(transitions(r.trace("t1"))).toEqual(["queued>running:T2", "running>waiting_coordinator:T9:no_progress"]);
  });

  it("a built-in tool call or an inbox event resets the idle count", async () => {
    const { r } = await admitted();
    for (let i = 0; i < 6; i++) {
      if (i % 2 === 0) r.builtin("t1");
      else r.send("t1", `note ${i}`);
      ok(await r.call("t1", "report", { kind: "checkpoint", summary: `run ${i}` }));
      await r.end("t1");
    }
    expect(r.s.state("t1").state).toBe("running");
  });
});

describe("O5 / O6 waiting", () => {
  it("O5: an open ticket → waiting_coordinator(ask); the answer (T17) wakes it and is delivered", async () => {
    const { r } = await admitted();
    const t = ok(await r.call("t1", "ask_coordinator", { question: "which db?", options: ["sqlite", "pg"] }));
    // The ask flushed the digest at once (01 §5.3).
    expect(r.hints()[0]).toMatchObject({
      flush: "ask_coordinator",
      ticket_id: t["ticket_id"],
      options: ["sqlite", "pg"],
    });
    ok(await r.call("t1", "report", { kind: "waiting", summary: "need the db choice" }));
    await r.end("t1");
    expect(r.s.state("t1")).toMatchObject({ state: "waiting_coordinator", state_cause: "ask" });
    expect(r.s.db.prepare("SELECT run_state, end_cause FROM thread_runs WHERE thread_id = 't1'").get()).toEqual({
      run_state: "ended",
      end_cause: "run_end",
    });
    const answer = r.send("t1", "sqlite", t["ticket_id"] as string);
    expect(answer["thread_state"]).toBe("ready");
    r.sched.kick();
    await r.settle();
    expect(r.s.state("t1").state).toBe("running");
    expect(r.prompts("t1").at(-1)).toContain(`(answers ticket ${String(t["ticket_id"])})`);
    ok(await r.call("t1", "report", { kind: "done", summary: "used sqlite" }));
    await r.end("t1");
    expect(r.s.db.prepare("SELECT status FROM tickets").get()).toEqual({ status: "delivered" });
    expect(transitions(r.trace("t1"))).toEqual([
      "queued>running:T2",
      "running>waiting_coordinator:T9:ask",
      "waiting_coordinator>ready:T17",
      "ready>running:T2",
      "running>done:T9",
    ]);
  });

  it("O6: only open timers → waiting_timer; tm.wake_due → ready (T15) → the timer event is delivered", async () => {
    const { r } = await admitted();
    const w = ok(await r.call("t1", "wake_me", { in_minutes: 10, reason: "poll CI" }));
    expect(w).toMatchObject({ floored: false, replaced: false, replayed: false });
    ok(await r.call("t1", "report", { kind: "waiting", summary: "waiting for CI" }));
    await r.end("t1");
    expect(r.s.state("t1")).toMatchObject({ state: "waiting_timer", state_cause: null });
    // Not due yet: nothing fires.
    expect(
      fireDueTimers({ db: r.s.db, txns: r.s.txns, clock: r.s.clock, ids: r.s.ids, config: r.s.config }).fired,
    ).toEqual([]);
    r.s.clock.advance(10 * 60_000);
    let ready = 0;
    const fired = fireDueTimers({
      db: r.s.db,
      txns: r.s.txns,
      clock: r.s.clock,
      ids: r.s.ids,
      config: r.s.config,
      onReady: () => (ready++, r.sched.kick()),
    });
    expect(fired).toEqual({ fired: [w["timer_id"]], woke: ["t1"] });
    expect(ready).toBe(1);
    await r.settle();
    expect(r.s.state("t1").state).toBe("running");
    expect(r.prompts("t1").at(-1)).toContain('kind="timer" origin="timer" trust="data"');
    expect(r.prompts("t1").at(-1)).toContain('"reason":"poll CI"');
    ok(await r.call("t1", "report", { kind: "done", summary: "CI green" }));
    await r.end("t1");
    expect(r.s.db.prepare("SELECT status FROM timers").get()).toEqual({ status: "delivered" });
    expect(transitions(r.trace("t1"))).toEqual([
      "queued>running:T2",
      "running>waiting_timer:T9",
      "waiting_timer>ready:T15",
      "ready>running:T2",
      "running>done:T9",
    ]);
  });

  it("decision > ticket > timer: an open ticket beside a timer is O5", async () => {
    const { r } = await admitted();
    ok(await r.call("t1", "wake_me", { in_minutes: 10, reason: "later" }));
    ok(await r.call("t1", "ask_coordinator", { question: "go on?" }));
    ok(await r.call("t1", "report", { kind: "waiting", summary: "both" }));
    await r.end("t1");
    expect(r.s.state("t1")).toMatchObject({ state: "waiting_coordinator", state_cause: "ask" });
  });
});

describe("FS-5: an ask_coordinator answer and a wake_me timer land before report(waiting) (01 §1.5)", () => {
  for (let i = 1; i <= 10; i++) {
    it(`O4 re-prompts at once with both in one run, ${i}/10`, async () => {
      const { r } = await admitted();
      const ticket = ok(await r.call("t1", "ask_coordinator", { question: "a or b?" }))["ticket_id"] as string;
      const wake = ok(await r.call("t1", "wake_me", { in_minutes: 1, reason: "recheck" }));
      expect(wake["floored"]).toBe(true); // the first wake's floor is 5 min (P46)
      const timer = wake["timer_id"] as string;
      // The answer lands while the thread runs: T21b, the ticket `satisfied` in the same transaction (T-satisfy).
      const answer = r.send("t1", "b", ticket);
      expect(answer["thread_state"]).toBe("running");
      expect(r.s.db.prepare("SELECT status FROM tickets WHERE id = ?").get(ticket)).toEqual({ status: "satisfied" });
      r.s.clock.advance(5 * 60_000);
      expect(fireDueTimers({ db: r.s.db, txns: r.s.txns, clock: r.s.clock, ids: r.s.ids, config: r.s.config })).toEqual(
        {
          fired: [timer],
          woke: [],
        },
      );
      expect(r.s.db.prepare("SELECT status FROM timers WHERE id = ?").get(timer)).toEqual({ status: "satisfied" });
      ok(await r.call("t1", "report", { kind: "waiting", summary: "waiting for a/b and the recheck" }));
      await r.end("t1");
      expect(r.s.state("t1").state).toBe("running");
      const p = r.prompts("t1");
      expect(p).toHaveLength(2);
      expect(p[1]).toMatch(/^pp: run 2, 2 events delivered/);
      expect(p[1]).toContain(`(answers ticket ${ticket})`);
      expect(p[1]).toContain('kind="timer"');
      ok(await r.call("t1", "report", { kind: "done", summary: "b, rechecked" }));
      await r.end("t1");
      expect(r.s.state("t1").state).toBe("done");
      expect(r.s.db.prepare("SELECT status FROM tickets").get()).toEqual({ status: "delivered" });
      expect(r.s.db.prepare("SELECT status FROM timers").get()).toEqual({ status: "delivered" });
      expect(r.s.db.prepare("SELECT count(*) AS n FROM thread_runs WHERE thread_id = 't1'").get()).toEqual({ n: 1 });
    });
  }
});

describe("FS-6: report missing twice; report with no open obligation (O7, E_NO_OBLIGATION)", () => {
  for (let i = 1; i <= 10; i++) {
    it(`miss 1 nudges in the same scope, miss 2 waits for the coordinator; E_NO_OBLIGATION in-run, ${i}/10`, async () => {
      const { r, brief } = await admitted();
      await r.end("t1");
      // Miss 1: the run's events again, in nudge mode, same scope; counted once (D61).
      expect(r.s.state("t1").state).toBe("running");
      expect(r.thread("t1")["report_miss_streak"]).toBe(1);
      expect(r.prompts("t1")[1]).toMatch(/^pp: run 2 re-delivers what the last run ended without a report/);
      expect(r.s.db.prepare("SELECT mode, scope_event_id FROM dispatches ORDER BY run_gen DESC LIMIT 1").get()).toEqual(
        {
          mode: "nudge",
          scope_event_id: brief,
        },
      );
      expect(r.event(brief)).toMatchObject({ status: "delivered", attempts: 1 });
      // report(waiting) without an obligation is refused in-run; the model fixes it.
      const refused = await r.call("t1", "report", { kind: "waiting", summary: "waiting" });
      expect(code(refused)).toBe("E_NO_OBLIGATION");
      expect(r.s.db.prepare("SELECT count(*) AS n FROM reports").get()).toEqual({ n: 0 });
      // Miss 2 (the refused report is no report): kill; waiting_coordinator(no_report); events queued, counted.
      await r.end("t1");
      expect(r.s.state("t1")).toMatchObject({ state: "waiting_coordinator", state_cause: "no_report" });
      expect(r.event(brief)).toMatchObject({ status: "queued", attempts: 2 });
      expect(r.thread("t1")["report_miss_streak"]).toBe(0);
      expect(r.hints().at(-1)).toMatchObject({ flush: "waiting_coordinator", thread_id: "t1" });
      expect(transitions(r.trace("t1"))).toEqual(["queued>running:T2", "running>waiting_coordinator:T9:no_report"]);
      const d = r.trace("t1").filter((x) => x.name === "event.delivered" && x.event_id === brief);
      expect(d.map((x) => [x.attributes["mode"], x.attributes["outcome"]])).toEqual([
        ["initial", "unacked"],
        ["nudge", "unacked"],
      ]);
    });
  }

  it("a valid report after miss 1 resets the miss streak", async () => {
    const { r, brief } = await admitted();
    await r.end("t1");
    ok(await r.call("t1", "report", { kind: "checkpoint", summary: "sorry" }));
    await r.end("t1");
    expect(r.thread("t1")["report_miss_streak"]).toBe(0);
    expect(r.event(brief)).toMatchObject({ status: "acked", attempts: 1 });
  });
});

describe("provider/transport error stops are classified before O1-O7 (§3.6, D64)", () => {
  it("no report + error stop → ready after the free-resume wait, events requeued uncounted", async () => {
    const { r, brief } = await admitted();
    await r.end("t1", { error: true });
    const now = r.s.clock.wallMs();
    expect(r.s.state("t1")).toEqual({ state: "ready", state_cause: "provider_error", ready_at: now + 30_000 });
    expect(r.event(brief)).toMatchObject({ status: "queued", attempts: 0 });
    expect(r.thread("t1")).toMatchObject({ provider_error_streak: 1, report_miss_streak: 0 });
  });

  it("an accepted report wins over a later error stop", async () => {
    const { r } = await admitted();
    ok(await r.call("t1", "report", { kind: "done", summary: "ok" }));
    await r.end("t1", { error: true });
    expect(r.s.state("t1").state).toBe("done");
  });
});

describe("report, ask_coordinator, wake_me handlers", () => {
  it("summary over 1024 bytes → E_TOO_LARGE; one report per scope (identical repeat replays)", async () => {
    const { r } = await admitted();
    expect(code(await r.call("t1", "report", { kind: "done", summary: "é".repeat(600) }))).toBe("E_TOO_LARGE");
    expect(r.s.db.prepare("SELECT count(*) AS n FROM operations WHERE tool = 'report'").get()).toEqual({ n: 0 });
  });

  it("wake_me re-arms an open timer with the same target (D76); a changed repeat in one scope is E_CONFLICT", async () => {
    const { r } = await admitted();
    const a = ok(await r.call("t1", "wake_me", { in_minutes: 10, target: "ci", reason: "poll" }));
    expect(ok(await r.call("t1", "wake_me", { in_minutes: 10, target: "ci", reason: "poll" }))).toEqual({
      ...a,
      replayed: true,
    });
    expect(code(await r.call("t1", "wake_me", { in_minutes: 20, target: "ci", reason: "poll" }))).toBe("E_CONFLICT");
    const other = ok(await r.call("t1", "wake_me", { in_minutes: 5, reason: "other" }));
    expect(other["timer_id"]).not.toBe(a["timer_id"]);
    ok(await r.call("t1", "report", { kind: "checkpoint", summary: "next run" }));
    await r.end("t1");
    // A later run (a new scope) re-arms the same row.
    r.s.clock.advance(60_000);
    const b = ok(await r.call("t1", "wake_me", { in_minutes: 30, target: "ci", reason: "poll again" }));
    expect(b).toMatchObject({ timer_id: a["timer_id"], replaced: true, fire_at: r.s.clock.wallMs() + 30 * 60_000 });
    expect(r.s.db.prepare("SELECT count(*) AS n FROM timers WHERE owner = 't1' AND target_key = 'ci'").get()).toEqual({
      n: 1,
    });
    expect(r.s.audit("timer_set").map((x) => x.detail["replaced"])).toEqual([false, false, true]);
  });

  it("wake_me over waits.timer_max → E_SCHEMA", async () => {
    const { r } = await admitted({ toml: '[waits]\ntimer_max = "1h"\n' });
    expect(code(await r.call("t1", "wake_me", { in_minutes: 61, reason: "late" }))).toBe("E_SCHEMA");
  });

  it("report(waiting) with an open card or a satisfied ticket is accepted", async () => {
    const { r } = await admitted();
    const t = ok(await r.call("t1", "ask_coordinator", { question: "q?" }))["ticket_id"] as string;
    r.send("t1", "a", t);
    expect(ok(await r.call("t1", "report", { kind: "waiting", summary: "w" }))).toMatchObject({ accepted: true });
  });
});

describe("coordinator wake_me (P45)", () => {
  it("fires as an origin=timer event to the coordinator; the timer is delivered with it", async () => {
    const r = rig();
    const ctx = { db: r.s.db, clock: r.s.clock, ids: r.s.ids };
    const run = r.s.db
      .prepare("SELECT id, run_gen, scope_event_id FROM dispatches WHERE owner = 'coordinator'")
      .get() as {
      id: string;
      run_gen: number;
      scope_event_id: string;
    };
    const w = wakeMe(
      { txns: r.s.txns, clock: r.s.clock, ids: r.s.ids, ops: r.ops, config: r.s.config },
      "coordinator",
      { dispatchId: run.id, runGen: run.run_gen, scope: run.scope_event_id, terminalAccepted: false },
      { in_minutes: 2, reason: "check t1" },
    );
    r.s.clock.advance(2 * 60_000);
    let kicked = 0;
    fireDueTimers({ ...ctx, config: r.s.config, txns: r.s.txns, onCoordinatorEvent: () => kicked++ });
    expect(kicked).toBe(1);
    expect(r.s.db.prepare("SELECT status FROM timers WHERE id = ?").get(w.timer_id)).toEqual({ status: "delivered" });
    expect(
      r.s.db
        .prepare("SELECT origin, trust, priority FROM events WHERE kind = 'timer' AND target = 'coordinator'")
        .get(),
    ).toEqual({ origin: "timer", trust: "data", priority: 2 });
  });
});

describe("wake_me backoff and T16 (01 P46, D216, D217)", () => {
  const MIN = 60_000;
  const fire = (r: Rig) =>
    fireDueTimers({
      db: r.s.db,
      txns: r.s.txns,
      clock: r.s.clock,
      ids: r.s.ids,
      config: r.s.config,
      onReady: () => r.sched.kick(),
    });

  /** One wake cycle: `wake_me(in)`, `report(waiting)`, time passes by `after`, the timer fires. */
  async function cycle(r: Rig, inMinutes: number, after: number): Promise<{ floored: boolean; fireAt: number }> {
    const w = ok(await r.call("t1", "wake_me", { in_minutes: inMinutes, reason: "poll CI" }));
    ok(await r.call("t1", "report", { kind: "waiting", summary: "waiting for CI" }));
    await r.end("t1");
    expect(r.s.state("t1").state).toBe("waiting_timer");
    r.s.clock.advance(after - 1);
    expect(fire(r).fired).toEqual([]);
    r.s.clock.advance(1);
    fire(r);
    await r.settle();
    return { floored: w["floored"] as boolean, fireAt: w["fire_at"] as number };
  }

  it("floors `in` at 5, 10, 20, 40 min per wake; the 4th wake is T16 with a flushed hint", async () => {
    const { r } = await admitted();
    const t0 = r.s.clock.wallMs();
    const a = await cycle(r, 1, 5 * MIN);
    expect(a).toEqual({ floored: true, fireAt: t0 + 5 * MIN });
    expect(r.s.state("t1").state).toBe("running");
    const b = await cycle(r, 7, 10 * MIN);
    expect(b.floored).toBe(true);
    const c = await cycle(r, 30, 30 * MIN); // above the 20 min floor: kept as asked
    expect(c.floored).toBe(false);
    expect(r.s.state("t1").state).toBe("running");
    // The 4th wake: the floor is 40 min; T16 instead of T15.
    const d = await cycle(r, 15, 40 * MIN);
    expect(d.floored).toBe(true);
    expect(r.s.state("t1")).toMatchObject({ state: "waiting_coordinator", state_cause: "wait_escalation" });
    expect(r.s.db.prepare("SELECT wake_streak, wake_streak_since FROM threads WHERE id = 't1'").get()).toEqual({
      wake_streak: 0,
      wake_streak_since: null,
    });
    const hint = r
      .hints()
      .find((h) => h["flush"] === "waiting_coordinator" && String(h["text"]).includes("wait_escalation"));
    expect(hint).toMatchObject({ thread_id: "t1", wakes: 4 });
    expect(String(hint?.["text"])).toContain(`waited ${5 + 10 + 30 + 40} min`);
    expect(transitions(r.trace("t1")).filter((x) => x.startsWith("waiting_timer>"))).toEqual([
      "waiting_timer>ready:T15",
      "waiting_timer>ready:T15",
      "waiting_timer>ready:T15",
      "waiting_timer>waiting_coordinator:T16:wait_escalation",
    ]);
  });

  it("a non-waiting report between wakes restarts the floors", async () => {
    const { r } = await admitted();
    await cycle(r, 5, 5 * MIN);
    await cycle(r, 10, 10 * MIN);
    ok(await r.call("t1", "report", { kind: "checkpoint", summary: "progress" }));
    await r.end("t1");
    expect(r.s.db.prepare("SELECT wake_streak FROM threads WHERE id = 't1'").get()).toEqual({ wake_streak: 0 });
    const w = ok(await r.call("t1", "wake_me", { in_minutes: 1, reason: "again" }));
    expect(w["fire_at"]).toBe(r.s.clock.wallMs() + 5 * MIN);
  });

  it("the floor also binds a re-armed timer; the coordinator has none", async () => {
    const { r } = await admitted();
    ok(await r.call("t1", "wake_me", { in_minutes: 30, target: "ci", reason: "poll" }));
    ok(await r.call("t1", "report", { kind: "checkpoint", summary: "next run" })); // a new scope; the streak is 0 again
    await r.end("t1");
    r.s.clock.advance(MIN);
    const b = ok(await r.call("t1", "wake_me", { in_minutes: 2, target: "ci", reason: "sooner" }));
    expect(b).toMatchObject({ replaced: true, floored: true, fire_at: r.s.clock.wallMs() + 5 * MIN });
    const c = wakeMe(
      {
        txns: r.s.txns,
        clock: r.s.clock,
        ids: r.s.ids,
        ops: new Operations({ txns: r.s.txns, clock: r.s.clock, ids: r.s.ids }),
        config: r.s.config,
      },
      "coordinator",
      { scope: "coord:1", dispatchId: null, runGen: 1 } as unknown as ToolRun,
      { in_minutes: 1, reason: "soon" },
    );
    expect(c).toMatchObject({ floored: false, fire_at: r.s.clock.wallMs() + MIN });
  });

  it("timers due during a gap fire once per thread: one wake, one T15, one dispatch with every event", async () => {
    const { r } = await admitted();
    for (const target of ["a", "b", "c"])
      ok(await r.call("t1", "wake_me", { in_minutes: 10, target, reason: `poll ${target}` }));
    ok(await r.call("t1", "report", { kind: "waiting", summary: "waiting" }));
    await r.end("t1");
    r.s.clock.advance(6 * 60 * MIN); // a suspend: everything came due long ago
    const out = fire(r);
    expect(out.fired).toHaveLength(3);
    expect(out.woke).toEqual(["t1"]);
    await r.settle();
    expect(r.s.db.prepare("SELECT wake_streak FROM threads WHERE id = 't1'").get()).toEqual({ wake_streak: 1 });
    expect(transitions(r.trace("t1")).filter((x) => x.includes("T15"))).toHaveLength(1);
    const last = r.prompts("t1").at(-1) ?? "";
    for (const target of ["a", "b", "c"]) expect(last).toContain(`poll ${target}`);
    expect(r.prompts("t1")).toHaveLength(2); // the brief, then one coalesced dispatch
  });
});
