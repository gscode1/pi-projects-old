// M4-2: workspace operations over FakeWorkspaceProvider and a real store (02 §1.4, §4 step 6, §5, §7.1; D39, D67,
// D68, D69, D76; 01 T27, T30, T31).

import { describe, expect, it } from "vitest";
import { sysScope } from "../src/ops/operations.ts";
import { FakeWorkspaceProvider } from "../src/testing/fake-workspace-provider.ts";
import { leaseShared } from "../src/workspace/rows.ts";
import type { PushIntent, WorkspacePlan } from "../src/workspace/types.ts";
import { wsStore } from "./workspace-fixture.ts";

const DAY = 86_400_000;

function setup(vcs: "git" | "none" = "git") {
  const p = new FakeWorkspaceProvider({ root: "/proj", worktreesDir: "/data/worktrees/p1", vcs });
  return { p, s: wsStore(p, { root: "/proj" }) };
}

async function plan(p: FakeWorkspaceProvider, seq: number, type: "code" | "readonly" = "code"): Promise<WorkspacePlan> {
  return p.inspect({ threadId: `t${seq}`, type, title: `task ${seq}` }, {});
}

/** thread_start + the asynchronous add (D68). */
async function started(p: FakeWorkspaceProvider, s: ReturnType<typeof wsStore>, seq = 1) {
  const pl = await plan(p, seq);
  const { threadId, opId } = s.start(seq, pl);
  expect(await s.svc.create(threadId)).toBe("active");
  return { threadId, pl, createOpId: opId ?? "" };
}

/** The terminal transition (O1/O2/T24) with its snapshot op, then the reap (D67). */
function terminal(s: ReturnType<typeof wsStore>, threadId: string, state = "done") {
  const run = s.openRun(threadId);
  const { snapshotOpId } = s.txns.tx("run_end", (db) => {
    db.prepare(`UPDATE threads SET state = ?, terminal_at = ? WHERE id = ?`).run(state, s.clock.wallMs(), threadId);
    return s.svc.terminal(db, threadId);
  });
  return { run, snapshotOpId: snapshotOpId ?? "" };
}

describe("workspace rows (D68, D76)", () => {
  it("thread_start: worktree row creating + sys:worktree_create op pending in one transaction; base_dirty stored", async () => {
    const { p, s } = setup();
    p.rootDirty = 2;
    const pl = await plan(p, 1);
    const { threadId, opId } = s.start(1, pl);
    expect(s.row(threadId)).toMatchObject({
      kind: "worktree",
      status: "creating",
      path: "/data/worktrees/p1/t1-task-1",
      branch: "pp/t1-task-1",
      base_ref: "HEAD",
      base_sha: p.rootHead,
      base_dirty: 1,
      op_id: opId,
    });
    expect(s.op(opId ?? "")).toMatchObject({ status: "pending" });
    expect(JSON.parse(s.op(opId ?? "").intent ?? "")).toEqual({
      threadId: "t1",
      path: "/data/worktrees/p1/t1-task-1",
      branch: "pp/t1-task-1",
      baseSha: p.rootHead,
    });
    // thread_start returned before the add ran (D68).
    expect(p.calls.filter((c) => c.method === "prepare")).toEqual([]);
  });

  it("readonly → row none active at thread_start; shared → no row until admission", async () => {
    const { p, s } = setup("none");
    s.start(1, await plan(p, 1, "readonly"), "readonly");
    expect(s.row("t1")).toMatchObject({ kind: "none", status: "active", path: "/proj" });
    s.start(2, await plan(p, 2));
    expect(s.row("t2")).toBeUndefined();
  });

  it("the shared lease: one holder from admission to its terminal state, others busy (02 §5, T2)", async () => {
    const { p, s } = setup("none");
    s.start(1, await plan(p, 1));
    s.start(2, await plan(p, 2));
    expect(s.txns.tx("admit", (db) => leaseShared(db, "t1", "/proj"))).toBe("granted");
    expect(s.txns.tx("admit", (db) => leaseShared(db, "t2", "/proj"))).toBe("busy");
    // A waiting state keeps the lease; a second admission of the holder is granted again.
    expect(s.txns.tx("admit", (db) => leaseShared(db, "t1", "/proj"))).toBe("granted");
    terminal(s, "t1");
    expect(s.row("t1")).toMatchObject({ kind: "shared", status: "kept" });
    expect(s.txns.tx("admit", (db) => leaseShared(db, "t2", "/proj"))).toBe("granted");
    expect(s.row("t2")).toMatchObject({ kind: "shared", status: "active", path: "/proj" });
  });
});

describe("worktree creation (D68, T30, T31)", () => {
  it("create sets the workspace active and fires int.workspace_ready once", async () => {
    const { p, s } = setup();
    const { threadId, createOpId } = await started(p, s);
    expect(s.row(threadId)).toMatchObject({ status: "active" });
    expect(s.op(createOpId)).toMatchObject({ status: "done" });
    expect(s.ready).toEqual(["t1"]);
    expect(await s.svc.create(threadId)).toBe("none");
  });

  it("a failed add → op failed + int.workspace_failed; a restart arms the same op again (T26)", async () => {
    const { p, s } = setup();
    const pl = await plan(p, 1);
    const { threadId, opId } = s.start(1, pl);
    p.failNext("prepare");
    expect(await s.svc.create(threadId)).toBe("failed");
    expect(s.op(opId ?? "")).toMatchObject({ status: "failed", error: "fake prepare failure" });
    expect(s.failed).toEqual([{ threadId: "t1", error: "fake prepare failure" }]);
    expect(s.row(threadId)).toMatchObject({ status: "creating" });
    const again = s.txns.tx("thread_start", (db) => s.svc.register(db, threadId, pl));
    expect(again.opId).toBe(opId);
    expect(s.op(opId ?? "")).toMatchObject({ status: "pending", attempt: 2 });
    expect(await s.svc.create(threadId)).toBe("active");
  });
});

describe("snapshot after reap (D67)", () => {
  it("the terminal transaction inserts the snapshot op; it waits for int.reaped, then commits with the trailer", async () => {
    const { p, s } = setup();
    const { threadId, pl } = await started(p, s);
    p.write(pl.cwd, "a.ts", 10);
    const { run, snapshotOpId } = terminal(s, threadId);
    expect(s.op(snapshotOpId)).toMatchObject({ status: "pending" });
    await expect(s.svc.snapshot(threadId)).rejects.toMatchObject({ code: "E_STATE" });
    expect(s.op(snapshotOpId)).toMatchObject({ status: "pending" });
    s.endRun(run);
    const r = await s.svc.snapshot(threadId);
    expect(r?.snapshotSha).toBeDefined();
    expect(s.op(snapshotOpId)).toMatchObject({ status: "done" });
    expect(s.row(threadId)).toMatchObject({ head_sha: pl.baseSha, snapshot_sha: r?.snapshotSha });
    expect(p.lastMessage("pp/t1-task-1")).toContain(`PP-Op: ${snapshotOpId}`);
    // No push by default (D39).
    expect(p.calls.some((c) => c.method === "push")).toBe(false);
  });

  it("over the cap: no commit, the worktree kept, a notice naming the counts", async () => {
    const { p, s } = setup();
    s.limits.snapshotMaxFiles = 2;
    const { threadId, pl } = await started(p, s);
    for (const f of ["a", "b", "c"]) p.write(pl.cwd, f, 7);
    const { run } = terminal(s, threadId, "failed");
    s.endRun(run);
    expect(await s.svc.snapshot(threadId)).toEqual({ headSha: pl.baseSha, skipped: { files: 3, bytes: 21 } });
    expect(s.row(threadId)).toMatchObject({ snapshot_sha: null, head_sha: pl.baseSha });
    expect(s.notices()).toEqual([expect.stringContaining("t1: snapshot skipped: 3 changed files, 21 bytes")]);
  });

  it("a restarted thread's second terminal state gets its own snapshot op", async () => {
    const { p, s } = setup();
    const { threadId } = await started(p, s);
    const first = terminal(s, threadId, "failed");
    s.endRun(first.run);
    await s.svc.snapshot(threadId);
    s.db.prepare(`UPDATE threads SET run_gen = run_gen + 1 WHERE id = ?`).run(threadId);
    const second = terminal(s, threadId);
    expect(second.snapshotOpId).not.toBe(first.snapshotOpId);
  });
});

describe("delivery (D34, D39, FB25)", () => {
  async function doneThread() {
    const { p, s } = setup();
    p.addRemote("origin");
    const { threadId, pl } = await started(p, s);
    p.write(pl.cwd, "a.ts", 10);
    const { run } = terminal(s, threadId);
    s.endRun(run);
    const snap = await s.svc.snapshot(threadId);
    return { p, s, threadId, sha: snap?.snapshotSha ?? "" };
  }

  it("pp deliver pushes the snapshot sha and records it; a repeat replays", async () => {
    const { p, s, threadId, sha } = await doneThread();
    expect(p.remotes.get("origin")?.size).toBe(0);
    expect(await s.svc.deliver(threadId, { remote: "origin", actor: "operator" })).toEqual({
      pushedSha: sha,
      replayed: false,
    });
    expect(p.remotes.get("origin")?.get("pp/t1-task-1")).toBe(sha);
    expect(s.row(threadId)).toMatchObject({ pushed_sha: sha, push_remote: "origin" });
    expect(await s.svc.deliver(threadId, { remote: "origin" })).toEqual({ pushedSha: sha, replayed: true });
    expect(p.calls.filter((c) => c.method === "push")).toHaveLength(1);
  });

  it("D274: observe records a branch the thread pushed itself, from one read-only probe; nothing is pushed", async () => {
    const { p, s, threadId, sha } = await doneThread();
    expect(await s.svc.observe(threadId, "origin")).toBe(false);
    expect(s.row(threadId)).toMatchObject({ pushed_sha: null });
    p.remotes.get("origin")?.set("pp/t1-task-1", sha);
    expect(await s.svc.observe(threadId, "origin")).toBe(true);
    expect(s.row(threadId)).toMatchObject({ pushed_sha: sha, push_remote: "origin" });
    expect(p.calls.filter((c) => c.method === "push")).toHaveLength(0);
    expect(s.db.prepare(`SELECT action FROM audit WHERE action = 'branch_observed'`).all()).toHaveLength(1);
    expect(await s.svc.observe(threadId, "origin")).toBe(false);
  });

  it("D274: observe changes nothing for a broken remote, remote none or a different sha on the remote", async () => {
    const { p, s, threadId } = await doneThread();
    p.remotes.get("origin")?.set("pp/t1-task-1", "f".repeat(40));
    expect(await s.svc.observe(threadId, "origin")).toBe(false);
    p.brokenRemotes.add("origin");
    expect(await s.svc.observe(threadId, "origin")).toBe(false);
    expect(await s.svc.observe(threadId, "none")).toBe(false);
    expect(s.row(threadId)).toMatchObject({ pushed_sha: null });
  });

  it("D280: pp deliver answers already on the remote when ls-remote shows the sha, and pushes nothing", async () => {
    const { p, s, threadId, sha } = await doneThread();
    p.remotes.get("origin")?.set("pp/t1-task-1", sha);
    expect((await s.svc.preview(threadId, "origin")).pushedSha).toBe(sha);
    expect(await s.svc.deliver(threadId, { remote: "origin", actor: "operator" })).toEqual({
      pushedSha: sha,
      replayed: true,
    });
    expect(p.calls.filter((c) => c.method === "push")).toHaveLength(0);
  });

  it("a failed push leaves the thread done, stores the error and posts; only another deliver retries", async () => {
    const { p, s, threadId, sha } = await doneThread();
    p.brokenRemotes.add("origin");
    expect(await s.svc.deliver(threadId, { remote: "origin" })).toEqual({ pushError: "fake push to origin failed" });
    const opId = (s.db.prepare(`SELECT id FROM operations WHERE tool = 'branch_push'`).get() as { id: string }).id;
    expect(s.op(opId)).toMatchObject({ status: "failed", error: "PpError: fake push to origin failed" });
    expect(s.db.prepare(`SELECT state FROM threads WHERE id = ?`).get(threadId)).toEqual({ state: "done" });
    expect(s.notices()).toEqual([`delivery of t1 failed: fake push to origin failed; retry with \`pp deliver t1\``]);
    p.brokenRemotes.delete("origin");
    expect(await s.svc.deliver(threadId, { remote: "origin" })).toEqual({ pushedSha: sha, replayed: false });
    expect(s.op(opId)).toMatchObject({ status: "done", attempt: 2 });
  });

  it("refuses non-terminal threads, shared workspaces and remote none", async () => {
    const { p, s } = setup();
    const { threadId } = await started(p, s);
    await expect(s.svc.deliver(threadId, { remote: "origin" })).rejects.toMatchObject({ code: "E_STATE" });
    s.setState(threadId, "done");
    await expect(s.svc.deliver(threadId, { remote: "none" })).rejects.toMatchObject({ code: "E_NOT_ALLOWED" });
    const n = setup("none");
    n.s.start(1, await plan(n.p, 1));
    n.s.txns.tx("admit", (db) => leaseShared(db, "t1", "/proj"));
    n.s.setState("t1", "done");
    await expect(n.s.svc.deliver("t1", { remote: "origin" })).rejects.toMatchObject({ code: "E_NOT_ALLOWED" });
  });
});

describe("close and retention (T27)", () => {
  it("tm.retention closes terminal threads past workspace.retention_days and removes their worktree, keeping the branch", async () => {
    const { p, s } = setup();
    const old = await started(p, s, 1);
    const young = await started(p, s, 2);
    const live = await started(p, s, 3);
    const now = s.clock.wallMs();
    s.setState(old.threadId, "done", now - 8 * DAY);
    s.setState(young.threadId, "failed", now - 1 * DAY);
    s.setState(live.threadId, "running");
    expect(await s.svc.sweepRetention(7)).toEqual(["t1"]);
    expect(s.db.prepare(`SELECT state FROM threads WHERE id = 't1'`).get()).toEqual({ state: "closed" });
    expect(s.row("t1")).toMatchObject({ status: "removed", removed_at: s.clock.wallMs() });
    expect(p.worktrees.has(old.pl.cwd)).toBe(false);
    expect(p.branches.has("pp/t1-task-1")).toBe(true);
    expect(s.row("t2")).toMatchObject({ status: "active" });
    expect(await s.svc.sweepRetention(7)).toEqual([]);
  });

  it("a dirty worktree is never force-removed: the op fails, the worktree is kept, the operator is told", async () => {
    const { p, s } = setup();
    const { threadId, pl } = await started(p, s);
    p.write(pl.cwd, "big", 1);
    s.setState(threadId, "done");
    s.txns.tx("snapshot", (db) => s.svc.close(db, threadId, { deleteBranch: false }));
    expect(await s.svc.remove(threadId)).toBe("failed");
    expect(p.worktrees.has(pl.cwd)).toBe(true);
    expect(s.notices()).toEqual([expect.stringContaining("t1: the worktree could not be removed")]);
  });

  it("a superseded parent (D11) is marked and removed", async () => {
    const { p, s } = setup();
    const { threadId } = await started(p, s);
    s.txns.tx("snapshot", (db) => s.svc.close(db, threadId, { deleteBranch: false, superseded: true }));
    expect(s.row(threadId)).toMatchObject({ status: "superseded" });
    expect(await s.svc.remove(threadId)).toBe("removed");
    expect(s.row(threadId)).toMatchObject({ status: "removed" });
  });
});

describe("startup reconcilers (02 §4 step 6)", () => {
  it("worktree_create: a partial add is repaired; a finished add without Txn 2 is proven done", async () => {
    const { p, s } = setup();
    const a = s.start(1, await plan(p, 1));
    const b = s.start(2, await plan(p, 2));
    const intentA = JSON.parse(s.op(a.opId ?? "").intent ?? "");
    const intentB = JSON.parse(s.op(b.opId ?? "").intent ?? "");
    p.crashInsideAdd(intentA);
    await p.prepare(intentB, b.opId ?? "");
    expect(await s.svc.reconcile()).toEqual({ done: 2, failed: 0, uncertain: 0 });
    expect(s.op(a.opId ?? "")).toMatchObject({ status: "done", resolved_by: "reconciler" });
    expect(s.row("t1")).toMatchObject({ status: "active" });
    expect(s.row("t2")).toMatchObject({ status: "active" });
    expect(s.ready).toEqual(["t1", "t2"]);
    expect(await p.probe({ kind: "worktree_create", opId: "x", intent: intentA })).toBe("done");
  });

  it("worktree_snapshot: a commit made before the crash is found by its trailer; a missing one is made", async () => {
    const { p, s } = setup();
    const one = await started(p, s, 1);
    const two = await started(p, s, 2);
    p.write(one.pl.cwd, "a", 1);
    p.write(two.pl.cwd, "b", 1);
    const t1 = terminal(s, one.threadId);
    const t2 = terminal(s, two.threadId);
    s.endRun(t1.run);
    s.endRun(t2.run);
    const before = await p.snapshot(JSON.parse(s.op(t1.snapshotOpId).intent ?? ""), t1.snapshotOpId);
    expect(await s.svc.reconcile()).toEqual({ done: 2, failed: 0, uncertain: 0 });
    expect(s.row("t1")).toMatchObject({ snapshot_sha: before.snapshotSha, head_sha: one.pl.baseSha });
    expect(p.lastMessage("pp/t2-task-2")).toContain(`PP-Op: ${t2.snapshotOpId}`);
    expect(s.op(t2.snapshotOpId)).toMatchObject({ status: "done", resolved_by: "reconciler" });
  });

  it("worktree_remove: run again until the path is gone", async () => {
    const { p, s } = setup();
    const { threadId, pl } = await started(p, s);
    s.setState(threadId, "done");
    s.txns.tx("snapshot", (db) => s.svc.close(db, threadId, { deleteBranch: false }));
    expect(await s.svc.reconcile()).toEqual({ done: 1, failed: 0, uncertain: 0 });
    expect(p.worktrees.has(pl.cwd)).toBe(false);
    expect(s.row(threadId)).toMatchObject({ status: "removed" });
  });

  it("branch_push is never pushed at startup: proven done → pushed_sha + post; else failed + post (D69)", async () => {
    const { p, s } = setup();
    p.addRemote("origin");
    const one = await started(p, s, 1);
    const two = await started(p, s, 2);
    const pending = (threadId: string, sha: string) =>
      s.txns.tx("branch_push", (db) => {
        const intent: PushIntent = {
          threadId,
          remote: "origin",
          branch: `pp/${threadId}-task-${threadId.slice(1)}`,
          sha,
        };
        return s.ops.beginPending(
          db,
          {
            scope: `sys:deliver:${threadId}:${sha}`,
            tool: "branch_push",
            actor: "operator",
            args: { remote: intent.remote, branch: intent.branch, sha },
            identity: { remote: intent.remote, branch: intent.branch, sha },
          },
          intent,
        ).opId;
      });
    const opDone = pending("t1", one.pl.baseSha ?? "");
    const opLost = pending("t2", two.pl.baseSha ?? "");
    p.remotes.get("origin")?.set("pp/t1-task-1", one.pl.baseSha ?? "");
    const pushesBefore = p.calls.filter((c) => c.method === "push").length;
    expect(await s.svc.reconcile()).toEqual({ done: 1, failed: 1, uncertain: 0 });
    expect(p.calls.filter((c) => c.method === "push").length).toBe(pushesBefore);
    expect(s.op(opDone)).toMatchObject({ status: "done", resolved_by: "reconciler" });
    expect(s.row("t1")).toMatchObject({ pushed_sha: one.pl.baseSha, push_remote: "origin" });
    expect(s.op(opLost)).toMatchObject({ status: "failed" });
    expect(s.notices()).toEqual([`t1 delivered: ${one.pl.baseSha}`, "delivery of t2 interrupted; run `pp deliver t2`"]);
  });

  it("a probe that fails makes the op uncertain with a notice", async () => {
    const { p, s } = setup();
    const { opId } = s.start(1, await plan(p, 1));
    p.probeFails = true;
    expect(await s.svc.reconcile()).toEqual({ done: 0, failed: 0, uncertain: 1 });
    expect(s.op(opId ?? "")).toMatchObject({ status: "uncertain" });
    expect(s.notices()).toEqual([expect.stringContaining(`Operation ${opId} (worktree_create)`)]);
    expect(s.op(opId ?? "").status).toBe("uncertain");
    expect(sysScope("worktree_create", "t1")).toBe("sys:worktree_create:t1");
  });
});
