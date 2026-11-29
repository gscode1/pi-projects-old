// M5-5 (T1): the startup steps that touch no child (02 §4 steps 6-8): an interrupted push (D69), the outbox rule,
// the sweeps and the 5-minute deferral of expiries that came due while projectd was down.

import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FaultDriver } from "../src/fault/driver.ts";
import { installFaultDriver } from "../src/fault/index.ts";
import { parseFaultSpec } from "../src/fault/spec.ts";
import {
  DEFER_MS,
  auditOrphanWorktrees,
  deferDueExpiries,
  reconcileOutbox,
  sweepAgentDirs,
} from "../src/recover/sweep.ts";
import { FakeWorkspaceProvider } from "../src/testing/fake-workspace-provider.ts";
import { inboxStore } from "./inbox-fixture.ts";
import { tempDir } from "./helpers.ts";
import { wsStore } from "./workspace-fixture.ts";

afterEach(() => installFaultDriver(undefined));

class Killed extends Error {}

describe("an interrupted push (D69, 02 §4 step 6 `branch_push`)", () => {
  async function delivering(point: string) {
    const p = new FakeWorkspaceProvider({ root: "/proj", worktreesDir: "/data/worktrees/p1", vcs: "git" });
    p.addRemote("origin");
    const s = wsStore(p, { root: "/proj" });
    const pl = await p.inspect({ threadId: "t1", type: "code", title: "task 1" }, {});
    const { threadId } = s.start(1, pl);
    expect(await s.svc.create(threadId)).toBe("active");
    s.setState(threadId, "done");
    installFaultDriver(
      new FaultDriver(parseFaultSpec(point), {
        kill: () => {
          throw new Killed("kill -9");
        },
      }),
    );
    // The driver throws where `kill -9` would have ended projectd: nothing after this point runs.
    await expect(s.svc.deliver(threadId, { remote: "origin", sha: pl.baseSha ?? "" })).rejects.toBeInstanceOf(Killed);
    installFaultDriver(undefined);
    return { p, s, threadId, sha: pl.baseSha ?? "" };
  }

  it("killed before the push: after the restart the op is failed, one post names `pp deliver`, nothing is pushed", async () => {
    const { p, s, threadId } = await delivering("branch_push:after_txn1");
    expect(await s.svc.reconcile()).toEqual({ done: 0, failed: 1, uncertain: 0 });
    expect(p.calls.filter((c) => c.method === "push")).toEqual([]);
    expect(s.notices()).toEqual([`delivery of ${threadId} interrupted; run \`pp deliver ${threadId}\``]);
    expect(s.row(threadId)?.["pushed_sha"]).toBeNull();
  });

  it("killed after the push: the remote proves it, the row gets pushed_sha, one post, still no second push", async () => {
    const { p, s, threadId, sha } = await delivering("branch_push:after_effect");
    const pushes = p.calls.filter((c) => c.method === "push").length;
    expect(pushes).toBe(1);
    expect(await s.svc.reconcile()).toEqual({ done: 1, failed: 0, uncertain: 0 });
    expect(p.calls.filter((c) => c.method === "push").length).toBe(pushes);
    expect(s.row(threadId)?.["pushed_sha"]).toBe(sha);
    expect(s.notices()).toEqual([`${threadId} delivered: ${sha}`]);
  });
});

describe("outbox (02 §4 step 6, last row)", () => {
  it("a `sending` row goes back to pending when idempotent and is uncertain when not", () => {
    const s = inboxStore();
    const now = s.clock.wallMs();
    const ins = (id: string, idem: number) =>
      s.db
        .prepare(
          `INSERT INTO outbox (id, channel, body, idempotent, status, next_attempt_at, created_at)
           VALUES (?, 'ntfy', 'b', ?, 'sending', 0, ?)`,
        )
        .run(id, idem, now);
    ins("o1", 1);
    ins("o2", 0);
    expect(reconcileOutbox(s.txns, s.clock)).toEqual({ requeued: 1, uncertain: 1 });
    expect(s.db.prepare("SELECT id, status FROM outbox ORDER BY id").all()).toEqual([
      { id: "o1", status: "pending" },
      { id: "o2", status: "uncertain" },
    ]);
  });
});

describe("step 8: expiries that came due during the outage", () => {
  it("move to now + 5 min; nothing earlier than now is left, later ones are untouched", () => {
    const s = inboxStore();
    const now = s.clock.wallMs();
    const { threadId } = s.thread(1);
    s.db
      .prepare("UPDATE threads SET state = 'waiting_coordinator', wait_expires_at = ? WHERE id = ?")
      .run(now - 1000, threadId);
    const t2 = s.thread(2).threadId;
    s.db
      .prepare("UPDATE threads SET state = 'waiting_coordinator', wait_expires_at = ? WHERE id = ?")
      .run(now + 60_000, t2);
    expect(deferDueExpiries(s.txns, s.clock)).toEqual({ waits: 1, reminders: 0 });
    const at = (id: string) =>
      (s.db.prepare("SELECT wait_expires_at AS w FROM threads WHERE id = ?").get(id) as { w: number }).w;
    expect(at(threadId)).toBe(now + DEFER_MS);
    expect(at(t2)).toBe(now + 60_000);
  });
});

describe("step 7: sweeps", () => {
  it("removes agent dirs of ended, reaped runs; keeps live, stale, unkillable and recently failed ones", () => {
    const s = inboxStore();
    const agents = tempDir("pp-agents-");
    const mk = (name: string) => {
      mkdirSync(join(agents, name));
      writeFileSync(join(agents, name, "settings.json"), "{}");
    };
    const run = (state: string, proc: string, endedAgo: number | null, threadState?: string) => {
      const { threadId, runId } = s.thread(Math.floor(Math.random() * 1e6) + 10);
      s.db
        .prepare("UPDATE thread_runs SET run_state = ?, proc_status = ?, ended_at = ? WHERE id = ?")
        .run(state, proc, endedAgo === null ? null : s.clock.wallMs() - endedAgo, runId);
      if (threadState !== undefined)
        s.db.prepare("UPDATE threads SET state = ? WHERE id = ?").run(threadState, threadId);
      mk(runId);
      return runId;
    };
    const reaped = run("ended", "reaped", 1000, "done");
    const live = run("streaming", "alive", null);
    const stale = run("ended", "stale", 1000);
    const failedNew = run("ended", "reaped", 1000, "failed");
    const failedOld = run("ended", "reaped", 8 * 86_400_000, "failed");
    expect(sweepAgentDirs(s.db, s.clock, agents)).toBe(2);
    const left = new Set(readdirSync(agents));
    expect([reaped, failedOld].some((n) => left.has(n))).toBe(false);
    expect([live, stale, failedNew].every((n) => left.has(n))).toBe(true);
  });

  it("audits a worktree dir no workspaces row names, once, and never deletes it", () => {
    const s = inboxStore();
    const dir = tempDir("pp-wts-");
    mkdirSync(join(dir, "t9-lost"));
    mkdirSync(join(dir, "t1-known"));
    s.db
      .prepare(
        "INSERT INTO threads (id, seq, title, type, brief, state, state_since, deadline_ms, created_at) VALUES ('t1', 1, 'k', 'code', 'b', 'done', 1, 1, 1)",
      )
      .run();
    s.db
      .prepare(
        "INSERT INTO workspaces (thread_id, kind, path, branch, status) VALUES ('t1', 'worktree', ?, 'pp/t1-known', 'active')",
      )
      .run(join(dir, "t1-known"));
    expect(auditOrphanWorktrees(s.db, s.clock, dir)).toEqual([join(dir, "t9-lost")]);
    expect(auditOrphanWorktrees(s.db, s.clock, dir)).toEqual([join(dir, "t9-lost")]);
    expect(s.db.prepare("SELECT count(*) AS n FROM audit WHERE action = 'worktree_orphaned'").get()).toEqual({ n: 1 });
    expect(new Set(readdirSync(dir))).toEqual(new Set(["t9-lost", "t1-known"]));
  });
});
