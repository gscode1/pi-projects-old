// M4-1 (T1): T2 admission (01 §1.3 T2, §2.3, §7; 02 §3, §5, §7.1). FIFO with `ready` before `queued`; a future
// `ready_at` waits; only an `active` worktree is admitted; the `shared` lease; `max_running`; project fault, `capped`
// and `safe` block; the project and thread cost guards (dollars, tokens, `cap_raises`).

import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  type AdmissionResult,
  admissionLimits,
  admitNext,
  projectGuard,
  threadGuard,
} from "../src/thread/admission.ts";
import { type ThreadStore, threadStore } from "./thread-fixture.ts";

function admit(s: ThreadStore): AdmissionResult {
  const runId = s.ids();
  return s.txns.tx("admit", (db) =>
    admitNext(db, s.clock, {
      limits: admissionLimits(s.config),
      runId,
      agentDir: (id) => join(s.project.paths.agents, id),
      bootId: s.bootId,
    }),
  );
}

/** Extra config lines: the fixture's TOML ends inside its `[cost]` table (the test project sets the token caps). */
const COST = (...lines: string[]) => `${lines.join("\n")}\n`;

const admitted = (r: AdmissionResult) => ("admitted" in r ? r.admitted.threadId : r.blocked);

/** One `usage` row of `micros` / `tokens` for thread `tid` (or the coordinator) at `at`. */
function spend(s: ThreadStore, o: { tid?: string; micros: number; tokens?: number; at?: number }): void {
  const run = s.ids();
  s.db
    .prepare(
      `INSERT INTO thread_runs (id, role, thread_id, run_state, proc_status, agent_dir, daemon_boot_id, started_at)
       VALUES (?, ?, ?, 'ended', 'reaped', 'x', ?, 0)`,
    )
    .run(run, o.tid === undefined ? "coordinator" : "thread", o.tid ?? null, s.bootId);
  const ev = s.ids();
  s.db
    .prepare(
      `INSERT INTO events (id, target, origin, kind, priority, payload, trust, available_at, created_at)
       VALUES (?, ?, 'projectd', 'notice', 2, '{}', 'data', 0, 0)`,
    )
    .run(ev, o.tid ?? "coordinator");
  const d = s.ids();
  s.db
    .prepare(
      `INSERT INTO dispatches (id, thread_run_id, owner, run_gen, scope_event_id, mode, started_at)
       VALUES (?, ?, ?, ?, ?, 'initial', 0)`,
    )
    .run(d, run, o.tid ?? "coordinator", Math.floor(Math.random() * 1e9), ev);
  s.db
    .prepare(
      `INSERT INTO usage (dispatch_id, thread_id, turn, input_tokens, output_tokens, cost_micros, at)
       VALUES (?, ?, 1, ?, 0, ?, ?)`,
    )
    .run(d, o.tid ?? null, o.tokens ?? 0, o.micros, o.at ?? s.clock.wallMs());
}

describe("T2 admission", () => {
  it("admits FIFO by ready_at with every ready thread before any queued one", () => {
    const s = threadStore({ toml: "[threads]\nmax_running = 10\n" });
    const now = s.clock.wallMs();
    s.thread(1, { state: "queued", createdAt: now - 3000 });
    s.thread(2, { state: "ready", readyAt: now - 1000 });
    s.thread(3, { state: "ready", readyAt: now - 2000 });
    s.thread(4, { state: "queued", createdAt: now - 4000 });
    const order = [admit(s), admit(s), admit(s), admit(s), admit(s)].map(admitted);
    expect(order).toEqual(["t3", "t2", "t4", "t1", "none"]);
  });

  it("commits the thread, its launching run and the slot in one transaction", () => {
    const s = threadStore();
    s.thread(1);
    const r = admit(s);
    if (!("admitted" in r)) throw new Error(r.blocked);
    expect(r.admitted).toMatchObject({
      threadId: "t1",
      seq: 1,
      type: "readonly",
      workspace: "none",
      cwd: s.project.repo,
    });
    expect(s.state("t1").state).toBe("running");
    expect(s.db.prepare("SELECT current_run_id FROM threads WHERE id = 't1'").get()).toEqual({
      current_run_id: r.admitted.runId,
    });
    expect(
      s.db
        .prepare("SELECT role, thread_id, run_state, proc_status FROM thread_runs WHERE id = ?")
        .get(r.admitted.runId),
    ).toEqual({ role: "thread", thread_id: "t1", run_state: "launching", proc_status: "spawning" });
    expect(s.audit("state.thread")).toEqual([
      { subject: "t1", detail: { from: "queued", to: "running", cause: "T2" } },
    ]);
    expect(s.audit("state.run")).toEqual([
      { subject: r.admitted.runId, detail: { from: "none", to: "launching", cause: "T2" } },
    ]);
  });

  it("a ready_at in the future waits, and is admitted once it has passed (D64)", () => {
    const s = threadStore();
    s.thread(1, { state: "ready", readyAt: s.clock.wallMs() + 60_000 });
    expect(admitted(admit(s))).toBe("none");
    s.clock.advance(59_999);
    expect(admitted(admit(s))).toBe("none");
    s.clock.advance(1);
    expect(admitted(admit(s))).toBe("t1");
  });

  it("holds at most threads.max_running slots; an ended run frees its slot", () => {
    const s = threadStore({ toml: "[threads]\nmax_running = 2\n" });
    for (let i = 1; i <= 3; i++) s.thread(i);
    const a = admit(s);
    expect(admitted(a)).toBe("t1");
    expect(admitted(admit(s))).toBe("t2");
    expect(admitted(admit(s))).toBe("no_slot");
    if (!("admitted" in a)) throw new Error("t1");
    s.db.prepare("UPDATE thread_runs SET run_state = 'ended' WHERE id = ?").run(a.admitted.runId);
    expect(admitted(admit(s))).toBe("t3");
  });

  it("only an active worktree is admitted; the others wait as queued(workspace_creating) (D68)", () => {
    const s = threadStore({ toml: "[threads]\nmax_running = 5\n" });
    const wt = join(s.project.dir, "wt1");
    s.thread(1, { type: "code", workspace: { kind: "worktree", status: "creating", path: wt } });
    s.thread(2, { type: "code" }); // git project, no row yet: thread_start has not committed it
    expect(admitted(admit(s))).toBe("none");
    expect(s.state("t1")).toMatchObject({ state: "queued", state_cause: "workspace_creating" });
    expect(s.state("t2")).toMatchObject({ state: "queued", state_cause: "workspace_creating" });
    s.db.prepare("UPDATE workspaces SET status = 'active' WHERE thread_id = 't1'").run();
    const r = admit(s);
    expect(r).toMatchObject({ admitted: { threadId: "t1", workspace: "worktree", cwd: wt } });
    expect(s.state("t1")).toEqual({ state: "running", state_cause: null, ready_at: null });
  });

  it("a waiting worktree does not block the threads behind it", () => {
    const s = threadStore({ toml: "[threads]\nmax_running = 5\n" });
    s.thread(1, { type: "code", workspace: { kind: "worktree", status: "creating", path: "/x/wt1" } });
    s.thread(2, { workspace: { kind: "none", status: "active" } });
    expect(admitted(admit(s))).toBe("t2");
  });

  it("non-git: one code thread holds the shared lease; the next waits as queued(workspace_busy) (02 §5)", () => {
    const s = threadStore({ toml: "[threads]\nmax_running = 5\n", vcs: "none" });
    s.thread(1, { type: "code" });
    s.thread(2, { type: "code" });
    s.thread(3, { type: "readonly", workspace: { kind: "none", status: "active" } });
    expect(admit(s)).toMatchObject({ admitted: { threadId: "t1", workspace: "shared", cwd: s.project.repo } });
    expect(s.db.prepare("SELECT kind, status FROM workspaces WHERE thread_id = 't1'").get()).toEqual({
      kind: "shared",
      status: "active",
    });
    expect(admitted(admit(s))).toBe("t3");
    expect(s.state("t2")).toMatchObject({ state: "queued", state_cause: "workspace_busy" });
    // The lease holder comes back from a wait: its own active row lets it in again.
    s.db.prepare("UPDATE threads SET state = 'ready', ready_at = 0 WHERE id = 't1'").run();
    s.db.prepare("UPDATE thread_runs SET run_state = 'ended' WHERE thread_id = 't1'").run();
    expect(admitted(admit(s))).toBe("t1");
    // Released at its terminal state (`kept`): t2 takes the lease.
    s.db.prepare("UPDATE workspaces SET status = 'kept' WHERE thread_id = 't1'").run();
    expect(admitted(admit(s))).toBe("t2");
  });

  it.each([
    ["fault", "UPDATE project SET fault_class = 'auth'"],
    ["capped", "UPDATE project SET capped = 1"],
    ["safe", "UPDATE project SET safe = 1"],
  ])("a project %s blocks admission (01 §2.3, §7)", (block, sql) => {
    const s = threadStore();
    s.thread(1);
    s.db.prepare(sql).run();
    expect(admitted(admit(s))).toBe(block);
    expect(s.state("t1").state).toBe("queued");
  });

  it("the project cost guard: rolling-window spend below cost.project_cap", () => {
    const s = threadStore({ toml: COST("project_cap = 1.0", "thread_cap = 1.0") });
    s.thread(1);
    spend(s, { micros: 999_999, at: s.clock.wallMs() - 1000 });
    spend(s, { micros: 5_000_000, at: s.clock.wallMs() - 25 * 3600_000 }); // outside the 24 h window
    expect(admitted(admit(s))).toBe("t1");
    const t = threadStore({ toml: COST("project_cap = 1.0", "thread_cap = 1.0") });
    t.thread(1);
    spend(t, { micros: 1_000_000 });
    expect(admitted(admit(t))).toBe("project_cost");
  });

  it("no cap in any dimension (D275): any spend admits, and both guards read true", () => {
    const none = { cost: { project_token_cap: "none", thread_token_cap: "none" } };
    const s = threadStore({ config: none });
    expect(s.config.get("cost.project_cap")).toBe("none");
    s.thread(1);
    spend(s, { micros: 900_000_000_000, tokens: 900_000_000_000 });
    spend(s, { tid: "t1", micros: 900_000_000_000, tokens: 900_000_000_000 });
    expect(admitted(admit(s))).toBe("t1");
    const limits = admissionLimits(s.config);
    expect(limits).toMatchObject({ projectCapMicros: undefined, threadCapMicros: undefined });
    expect(projectGuard(s.db, s.clock.wallMs(), limits)).toBe(true);
    expect(threadGuard(s.db, { id: "t1", cap_raises: 0 }, limits)).toBe(true);
  });

  it("the project token guard, where cost.project_token_cap is set", () => {
    const s = threadStore();
    s.thread(1);
    spend(s, { micros: 0, tokens: 9_999_999 });
    expect(admitted(admit(s))).toBe("t1");
    s.thread(2);
    spend(s, { micros: 0, tokens: 1 });
    expect(admitted(admit(s))).toBe("project_cost");
  });

  it("the thread guard: lifetime spend below cost.thread_cap × (1 + cap_raises); others still admitted", () => {
    const s = threadStore({ toml: COST("thread_cap = 1.0", "[threads]", "max_running = 5") });
    s.thread(1);
    s.thread(2);
    s.thread(3, { capRaises: 1 });
    s.thread(4);
    spend(s, { tid: "t1", micros: 1_000_000 });
    spend(s, { tid: "t3", micros: 1_500_000 });
    spend(s, { tid: "t4", micros: 0, tokens: 2_000_000 });
    expect([admit(s), admit(s), admit(s)].map(admitted)).toEqual(["t2", "t3", "none"]);
    expect(s.state("t1").state).toBe("queued");
    expect(s.state("t4").state).toBe("queued");
  });
});
