// M4-1 (T1): the thread transitions WorkspaceService fires (D101): T31 lets a `queued(workspace_creating)` thread be
// admitted, T30 fails it with a post and a `failed` hint, and T27 by `tm.retention` closes only a reaped terminal thread.

import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { enqueueEvent } from "../src/inbox/events.ts";
import { admissionLimits, admitNext } from "../src/thread/admission.ts";
import { threadWorkspaceHooks } from "../src/thread/workspace-hooks.ts";
import { threadStore } from "./thread-fixture.ts";

describe("workspace hooks", () => {
  it("T31: a ready worktree clears workspace_creating and the thread is admitted", () => {
    const s = threadStore();
    let kicks = 0;
    const hooks = threadWorkspaceHooks({ clock: s.clock, ids: s.ids, config: s.config, onReady: () => kicks++ });
    s.thread(1, { type: "code", workspace: { kind: "worktree", status: "creating", path: "/w/t1" } });
    const admit = () =>
      s.txns.tx("admit", (db) =>
        admitNext(db, s.clock, {
          limits: admissionLimits(s.config),
          runId: s.ids(),
          agentDir: (id) => join(s.project.paths.agents, id),
          bootId: s.bootId,
        }),
      );
    expect(admit()).toEqual({ blocked: "none" });
    expect(s.state("t1").state_cause).toBe("workspace_creating");
    s.txns.tx("worktree_create", (db) => {
      db.prepare("UPDATE workspaces SET status = 'active' WHERE thread_id = 't1'").run();
      hooks.ready(db, "t1");
    });
    expect(s.state("t1")).toMatchObject({ state: "queued", state_cause: null });
    expect(kicks).toBe(1);
    expect(admit()).toMatchObject({ admitted: { threadId: "t1", cwd: "/w/t1" } });
  });

  it("T30: a failed add fails the thread, supersedes its brief, posts once and flushes a hint", () => {
    const s = threadStore();
    const hooks = threadWorkspaceHooks({ clock: s.clock, ids: s.ids, config: s.config });
    s.thread(1, { type: "code", workspace: { kind: "worktree", status: "creating", path: "/w/t1" } });
    const brief = s.txns.tx("thread_start", (db) =>
      enqueueEvent({ db, clock: s.clock, ids: s.ids }, { kind: "brief", target: "t1", payload: { text: "b" } }),
    );
    s.txns.tx("worktree_create", (db) => hooks.failed(db, "t1", "fatal: invalid reference"));
    expect(s.state("t1")).toMatchObject({ state: "failed", state_cause: "worktree" });
    expect(s.db.prepare("SELECT status FROM events WHERE id = ?").get(brief)).toEqual({ status: "superseded" });
    expect(s.db.prepare("SELECT text FROM messages WHERE dir = 'out'").all()).toEqual([
      { text: "t1 could not start: worktree: fatal: invalid reference" },
    ]);
    expect(s.db.prepare("SELECT count(*) AS n FROM events WHERE kind = 'digest'").get()).toEqual({ n: 1 });
  });

  it("T27 by tm.retention: closes a terminal thread with no open run, nothing else", () => {
    const s = threadStore();
    const hooks = threadWorkspaceHooks({ clock: s.clock, ids: s.ids, config: s.config });
    s.thread(1, { state: "done" });
    s.thread(2, { state: "running" });
    s.thread(3, { state: "failed" });
    s.db
      .prepare(
        `INSERT INTO thread_runs (id, role, thread_id, run_state, proc_status, agent_dir, daemon_boot_id, started_at)
         VALUES ('r3', 'thread', 't3', 'ending', 'alive', 'x', ?, 0)`,
      )
      .run(s.bootId);
    const close = (t: string) => s.txns.tx("snapshot", (db) => hooks.retentionClose(db, t));
    expect([close("t1"), close("t2"), close("t3")]).toEqual([true, false, false]);
    expect([s.state("t1").state, s.state("t2").state, s.state("t3").state]).toEqual(["closed", "running", "failed"]);
  });
});
