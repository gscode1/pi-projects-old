// M5-3 (T1): startup recovery finishes a `stop_run` the previous projectd had claimed with the real successor handling
// (D148, D149; 02 §4 step 9): a counted resume spends its restart (P10) and fails the thread at the budget, a wait goes
// where the rung said (with its card), a finalize applies the accepted report (T14).

import { describe, expect, it } from "vitest";
import { commitDispatch } from "../src/inbox/dispatch.ts";
import { enqueueEvent } from "../src/inbox/events.ts";
import { Operations } from "../src/ops/operations.ts";
import { recoverThreadRuns, type RecoverThreadsDeps } from "../src/recover/threads.ts";
import { FakeChildHost } from "../src/testing/fake-child-host.ts";
import { reportRunEnd } from "../src/thread/report/outcomes.ts";
import { FakeWorkspaceProvider } from "../src/testing/fake-workspace-provider.ts";
import { threadWorkspaceHooks } from "../src/thread/workspace-hooks.ts";
import { WorkspaceService } from "../src/workspace/service.ts";
import { tempDir } from "./helpers.ts";
import { threadStore } from "./thread-fixture.ts";

async function setup(
  pending: string,
  o: { restartsUsed?: number; report?: "done" | "checkpoint" | "failed"; worktree?: boolean } = {},
) {
  const s = threadStore();
  const host = new FakeChildHost(s.clock);
  const tid = s.thread(1, {
    state: "stalled",
    ...(o.worktree === true
      ? { type: "code" as const, workspace: { kind: "worktree" as const, status: "active" } }
      : {}),
  });
  if (o.worktree === true) s.db.prepare("UPDATE workspaces SET branch = 'pp/t1' WHERE thread_id = 't1'").run();
  if (o.restartsUsed !== undefined) {
    s.db.prepare("UPDATE threads SET restarts_used = ? WHERE id = ?").run(o.restartsUsed, tid);
  }
  const runId = s.ids();
  const res = await host.spawn({
    runId,
    role: "thread",
    threadId: tid,
    argv: [],
    cwd: s.project.repo,
    env: {},
    agentDir: s.project.repo,
    sessionDir: s.project.repo,
  });
  const id = res.identity;
  s.db
    .prepare(
      `INSERT INTO thread_runs (id, role, thread_id, run_state, pending_action, proc_status, pid, pgid, pid_start,
         os_boot_id, containment, agent_dir, daemon_boot_id, started_at)
       VALUES (?, 'thread', ?, 'launching', ?, 'alive', ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      runId,
      tid,
      null,
      id.leaderPid,
      id.pgid,
      id.leaderStart,
      id.osBootId,
      id.containment,
      s.project.repo,
      s.bootId,
      s.clock.wallMs(),
    );
  s.db.prepare("UPDATE threads SET current_run_id = ? WHERE id = ?").run(runId, tid);
  const ctx = { db: s.db, clock: s.clock, ids: s.ids };
  const ev = enqueueEvent(ctx, { kind: "brief", target: "t1", payload: { text: "do it" } });
  const d = s.txns.tx("dispatch", () =>
    commitDispatch(ctx, { owner: tid, threadRunId: runId, mode: "initial", eventIds: [ev] }),
  );
  s.db.prepare("UPDATE thread_runs SET run_state = 'streaming', pending_action = ? WHERE id = ?").run(pending, runId);
  if (o.report !== undefined) {
    const op = s.ids();
    s.db
      .prepare(
        `INSERT INTO operations (id, scope, dispatch_id, run_gen, actor, tool, class, identity_digest, args_digest, args,
           status, created_at) VALUES (?, 'sc', ?, ?, 't1', 'report', 'db', 'i', 'a', '{}', 'done', ?)`,
      )
      .run(op, d.dispatchId, d.runGen, s.clock.wallMs());
    const rid = s.ids();
    s.db
      .prepare(
        `INSERT INTO reports (id, dispatch_id, thread_id, kind, summary, accepted, op_id, created_at)
         VALUES (?, ?, 't1', ?, 'ok', 1, ?, ?)`,
      )
      .run(rid, d.dispatchId, o.report, op, s.clock.wallMs());
    s.db.prepare("UPDATE dispatches SET report_id = ? WHERE id = ?").run(rid, d.dispatchId);
  }
  const ops = new Operations({ txns: s.txns, clock: s.clock, ids: s.ids });
  // The production wiring (main.ts) hands the same service to recovery, so a startup finalize reaches the D67 step.
  const workspace = new WorkspaceService({
    db: s.db,
    txns: s.txns,
    ops,
    clock: s.clock,
    ids: s.ids,
    provider: new FakeWorkspaceProvider({ root: s.project.repo, worktreesDir: tempDir("pp-wt-"), vcs: "git" }),
    hooks: threadWorkspaceHooks({ clock: s.clock, ids: s.ids, config: s.config }),
    limits: () => ({ snapshotMaxFiles: 1000, snapshotMaxBytes: 1 << 26 }),
  });
  const deps: RecoverThreadsDeps = {
    db: s.db,
    txns: s.txns,
    clock: s.clock,
    ids: s.ids,
    host,
    graceMs: 10,
    confirmMs: 10,
    deadAfterAttempts: 5,
    agentsDir: s.project.repo,
    successor: {
      env: { db: s.db, txns: s.txns, clock: s.clock, ids: s.ids, config: s.config, ops },
      runEnd: reportRunEnd({ config: s.config, ...(o.worktree === true ? { workspace } : {}) }),
      digest: { windowMs: 60_000, maxHints: 10 },
    },
  };
  const thread = () =>
    s.db.prepare("SELECT state, state_cause, restarts_used FROM threads WHERE id = 't1'").get() as {
      state: string;
      state_cause: string | null;
      restarts_used: number;
    };
  return { s, deps, thread, d };
}

describe("startup recovery of an unfinished stop_run (02 §4 step 9, D148)", () => {
  it("a counted resume spends its restart (P10)", async () => {
    const t = await setup("stop_run:resume:R2:counted");
    await recoverThreadRuns(t.deps);
    expect(t.thread()).toMatchObject({ state: "ready", state_cause: "resume:R2", restarts_used: 1 });
  });

  it("a counted resume with the budget spent fails the thread, with an operator post (T12)", async () => {
    const t = await setup("stop_run:resume:R2:counted", { restartsUsed: 2 });
    await recoverThreadRuns(t.deps);
    expect(t.thread().state).toBe("failed");
    expect(t.s.db.prepare("SELECT text FROM messages WHERE dir = 'out'").all()).toHaveLength(1);
  });

  it("a free resume waits its first step and is not counted", async () => {
    const t = await setup("stop_run:resume:R4:free");
    t.s.db.prepare("UPDATE threads SET free_resumes = 2 WHERE id = 't1'").run();
    await recoverThreadRuns(t.deps);
    expect(t.thread()).toMatchObject({ state: "ready", restarts_used: 0 });
    expect(t.s.state("t1").ready_at).toBe(t.s.clock.wallMs() + 120_000);
  });

  it("a wait goes where the rung said; waiting_operator gets its card", async () => {
    const t = await setup("stop_run:wait:waiting_operator:deadline");
    await recoverThreadRuns(t.deps);
    expect(t.thread()).toMatchObject({ state: "waiting_operator", state_cause: "deadline", restarts_used: 0 });
    expect(t.s.db.prepare("SELECT status FROM decisions").all()).toEqual([{ status: "open" }]);
  });

  it("a finalize applies the accepted report: done ends the thread, a checkpoint resumes it", async () => {
    const done = await setup("stop_run:finalize", { report: "done" });
    await recoverThreadRuns(done.deps);
    expect(done.thread().state).toBe("done");
    expect(done.s.db.prepare("SELECT outcome FROM dispatches").all()).toEqual([{ outcome: "passed" }]);
    const cp = await setup("stop_run:finalize", { report: "checkpoint" });
    await recoverThreadRuns(cp.deps);
    expect(cp.thread()).toMatchObject({ state: "ready", state_cause: "finalize" });
  });

  it("a finalize at startup records the D67 snapshot operation for a worktree thread", async () => {
    for (const report of ["done", "failed"] as const) {
      const t = await setup("stop_run:finalize", { report, worktree: true });
      await recoverThreadRuns(t.deps);
      expect(t.thread().state).toBe(report);
      expect(t.s.db.prepare("SELECT tool, status FROM operations WHERE tool = 'worktree_snapshot'").all()).toEqual([
        { tool: "worktree_snapshot", status: "pending" },
      ]);
    }
  });

  it("a cancel's thread stays cancelled", async () => {
    const t = await setup("stop_run:cancel");
    t.s.db.prepare("UPDATE threads SET state = 'cancelled' WHERE id = 't1'").run();
    await recoverThreadRuns(t.deps);
    expect(t.thread().state).toBe("cancelled");
  });
});
