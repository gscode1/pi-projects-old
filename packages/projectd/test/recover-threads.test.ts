// M5-5 (T1): startup recovery of thread runs (02 §4 steps 4, 5, 9; D152) over the fake child host: a run the previous
// projectd left open is reaped by identity and ended, its dispatch interrupted and its events queued again without a
// count, its shell groups settled, and its thread back to `ready`. An identity that does not hold is never signalled.

import { describe, expect, it } from "vitest";
import { commitDispatch } from "../src/inbox/dispatch.ts";
import { enqueueEvent } from "../src/inbox/events.ts";
import type { ReapResult, ShellGroup, ChildIdentity } from "../src/host/types.ts";
import { postStartupNotice } from "../src/recover/index.ts";
import { recoverThreadRuns, releaseStrandedLaunch, type RecoverThreadsDeps } from "../src/recover/threads.ts";
import { FakeChildHost } from "../src/testing/fake-child-host.ts";
import { type InboxStore, inboxStore } from "./inbox-fixture.ts";

class StuckHost extends FakeChildHost {
  stuck = true;
  override async reap(id: ChildIdentity, shells: ShellGroup[]): Promise<ReapResult> {
    return this.stuck ? { confirmed: false, survivors: [id.pgid] } : super.reap(id, shells);
  }
}

interface Rig {
  s: InboxStore;
  host: FakeChildHost;
  deps: () => RecoverThreadsDeps;
  /** A thread `t<seq>` whose run has a live fake process, an open dispatch delivering one brief event. */
  live(seq: number, o?: { shell?: boolean; pending?: string; state?: string }): Promise<Live>;
}

interface Live {
  threadId: string;
  runId: string;
  eventId: string;
  dispatchId: string;
  identity: ChildIdentity;
  shell?: ShellGroup;
}

function rig(host?: FakeChildHost): Rig {
  const s = inboxStore();
  const h = host ?? new FakeChildHost(s.clock);
  return {
    s,
    host: h,
    deps: () => ({
      db: s.db,
      txns: s.txns,
      clock: s.clock,
      ids: s.ids,
      host: h,
      graceMs: 10,
      confirmMs: 10,
      deadAfterAttempts: 5,
      agentsDir: s.dir,
    }),
    async live(seq, o = {}) {
      const { threadId, runId } = s.thread(seq);
      const res = await h.spawn({
        runId,
        role: "thread",
        threadId,
        argv: [],
        cwd: s.dir,
        env: {},
        agentDir: s.dir,
        sessionDir: s.dir,
      });
      const id = res.identity;
      s.db
        .prepare(
          "UPDATE thread_runs SET pid = ?, pgid = ?, pid_start = ?, os_boot_id = ?, containment = ? WHERE id = ?",
        )
        .run(id.leaderPid, id.pgid, id.leaderStart, id.osBootId, id.containment, runId);
      const eventId = s.db
        .transaction(() =>
          enqueueEvent(s.ctx, { kind: "brief", target: threadId as `t${number}`, payload: { text: "do it" } }),
        )
        .immediate();
      const d = s.txns.tx("dispatch", () =>
        commitDispatch(s.ctx, { owner: threadId, threadRunId: runId, mode: "initial", eventIds: [eventId] }),
      );
      const live: Live = { threadId, runId, eventId, dispatchId: d.dispatchId, identity: id };
      if (o.shell === true) {
        const g = h.addShell();
        s.db
          .prepare(
            `INSERT INTO child_pgids (thread_run_id, kind, pgid, leader_pid, leader_start, os_boot_id, status, registered_at)
             VALUES (?, 'shell', ?, ?, ?, ?, 'alive', ?)`,
          )
          .run(runId, g.pgid, g.leaderPid, g.leaderStart, g.osBootId, s.clock.wallMs());
        live.shell = g;
      }
      if (o.state !== undefined) s.db.prepare("UPDATE threads SET state = ? WHERE id = ?").run(o.state, threadId);
      if (o.pending !== undefined)
        s.db.prepare("UPDATE thread_runs SET pending_action = ? WHERE id = ?").run(o.pending, runId);
      return live;
    },
  };
}

const run = (r: Rig, id: string) =>
  r.s.db.prepare("SELECT run_state, proc_status, end_cause, pending_action FROM thread_runs WHERE id = ?").get(id) as {
    run_state: string;
    proc_status: string;
    end_cause: string | null;
    pending_action: string | null;
  };
const thread = (r: Rig, id: string) =>
  r.s.db.prepare("SELECT state, state_cause, restarts_used FROM threads WHERE id = ?").get(id) as {
    state: string;
    state_cause: string | null;
    restarts_used: number;
  };
const openRuns = (r: Rig) =>
  (
    r.s.db.prepare("SELECT count(*) AS n FROM thread_runs WHERE run_state <> 'ended' AND role = 'thread'").get() as {
      n: number;
    }
  ).n;

describe("thread run recovery (02 §4 steps 4, 5, 9)", () => {
  it("reaps the child and its shell group, interrupts the dispatch uncounted, frees the slot and resumes the thread", async () => {
    const r = rig();
    const a = await r.live(1, { shell: true });
    expect(openRuns(r)).toBe(1);
    const out = await recoverThreadRuns(r.deps());

    expect(out).toMatchObject({ resumed: 1, unkillable: 0, stale: 0 });
    expect(r.host.isProcessAlive(a.identity.leaderPid)).toBe(false);
    expect(r.host.isProcessAlive((a.shell as ShellGroup).leaderPid)).toBe(false);
    expect(run(r, a.runId)).toEqual({
      run_state: "ended",
      proc_status: "reaped",
      end_cause: "projectd_restart",
      pending_action: null,
    });
    expect(r.s.db.prepare("SELECT status FROM child_pgids WHERE thread_run_id = ?").all(a.runId)).toEqual([
      { status: "reaped" },
    ]);
    expect(r.s.db.prepare("SELECT outcome FROM dispatches WHERE id = ?").get(a.dispatchId)).toEqual({
      outcome: "interrupted",
    });
    expect(r.s.event(a.eventId)).toMatchObject({ status: "queued", attempts: 0 });
    expect(thread(r, a.threadId)).toMatchObject({ state: "ready", state_cause: "projectd_restart", restarts_used: 0 });
    // The slot count is what admission reads: nothing holds one now.
    expect(
      r.s.db.prepare("SELECT count(*) AS n FROM thread_runs WHERE run_state <> 'ended' AND role = 'thread'").get(),
    ).toEqual({ n: 0 });
  });

  it("applies a pending stop_run successor as a plain, uncounted resume and clears the action", async () => {
    const r = rig();
    const a = await r.live(1, { state: "stalled", pending: "stop_run:resume:R2:counted" });
    await recoverThreadRuns(r.deps());
    expect(run(r, a.runId).pending_action).toBeNull();
    expect(thread(r, a.threadId)).toMatchObject({ state: "ready", restarts_used: 0 });
  });

  it("leaves a decided thread state alone: a cancel, a terminal report and a wait only end their run", async () => {
    const r = rig();
    const cancelled = await r.live(1, { state: "cancelled", pending: "stop_run:cancel" });
    const done = await r.live(2, { state: "done", pending: "reap:T9:done" });
    const waiting = await r.live(3, { state: "waiting_operator", pending: "reap:T9:waiting_operator" });
    const out = await recoverThreadRuns(r.deps());
    expect(out.resumed).toBe(0);
    for (const [t, state] of [
      [cancelled, "cancelled"],
      [done, "done"],
      [waiting, "waiting_operator"],
    ] as const) {
      expect(thread(r, t.threadId).state).toBe(state);
      expect(run(r, t.runId)).toMatchObject({ run_state: "ended", proc_status: "reaped" });
    }
  });

  it("a launching row that never recorded a process is never_started and nothing is signalled", async () => {
    const r = rig();
    const { threadId, runId } = r.s.thread(1);
    r.s.db.prepare("UPDATE thread_runs SET proc_status = 'spawning' WHERE id = ?").run(runId);
    await recoverThreadRuns(r.deps());
    expect(run(r, runId)).toMatchObject({ run_state: "ended", proc_status: "never_started" });
    expect(thread(r, threadId).state).toBe("ready");
    expect(r.host.signals).toEqual([]);
  });

  it("FS-7 shape: an identity from another boot is never signalled; the run ends stale, the slot is freed, one notice", async () => {
    const r = rig();
    const a = await r.live(1, { shell: true });
    // The machine rebooted: the recorded boot id is not the current one, and a stranger now owns those pids.
    r.s.db.prepare("UPDATE thread_runs SET os_boot_id = 'old-boot' WHERE id = ?").run(a.runId);
    r.s.db.prepare("UPDATE child_pgids SET os_boot_id = 'old-boot' WHERE thread_run_id = ?").run(a.runId);

    const out = await recoverThreadRuns(r.deps());

    expect(r.host.signals).toEqual([]);
    expect(r.host.isProcessAlive(a.identity.leaderPid)).toBe(true);
    expect(r.host.isProcessAlive((a.shell as ShellGroup).leaderPid)).toBe(true);
    expect(out).toMatchObject({ stale: 1, staleGroups: 1, unkillable: 0 });
    expect(run(r, a.runId)).toMatchObject({ run_state: "ended", proc_status: "stale" });
    expect(r.s.db.prepare("SELECT status FROM child_pgids WHERE thread_run_id = ?").all(a.runId)).toEqual([
      { status: "stale" },
    ]);
    expect(r.s.db.prepare("SELECT count(*) AS n FROM audit WHERE action = 'stale_pgid'").get()).toEqual({ n: 1 });
    expect(openRuns(r)).toBe(0);
    expect(thread(r, a.threadId).state).toBe("ready");

    postStartupNotice(
      r.s.db,
      r.s.clock,
      { db: r.s.db, clock: r.s.clock, ids: r.s.ids },
      {
        crashStart: false,
        enteredSafe: false,
        recovery: out,
        uncertainOps: 0,
      },
    );
    const notices = r.s.outMessages().filter((m) => m.text.includes("could not be verified"));
    expect(notices).toHaveLength(1);
  });

  it("a reused pid (same boot, another start time) is stale, not signalled", async () => {
    const r = rig();
    const a = await r.live(1);
    r.s.db.prepare("UPDATE thread_runs SET pid_start = pid_start + 5 WHERE id = ?").run(a.runId);
    const out = await recoverThreadRuns(r.deps());
    expect(r.host.signals).toEqual([]);
    expect(out.stale).toBe(1);
    expect(run(r, a.runId).proc_status).toBe("stale");
  });

  it("D40: a group that survives SIGKILL keeps the run ending, the slot held, one notice; a later start retries", async () => {
    const r = rig(new StuckHost(inboxStore().clock));
    const host = r.host as StuckHost;
    const a = await r.live(1);
    const first = await recoverThreadRuns(r.deps());

    expect(first).toMatchObject({ unkillable: 1, resumed: 0 });
    expect(run(r, a.runId)).toMatchObject({ run_state: "ending", proc_status: "unkillable" });
    expect(openRuns(r)).toBe(1); // its slot is held
    expect(thread(r, a.threadId).state).toBe("running");
    expect(r.s.outMessages().filter((m) => m.text.includes("survived SIGKILL"))).toHaveLength(1);

    // The next start finds it still stuck: no second notice. Then the group is gone and the run ends normally.
    await recoverThreadRuns(r.deps());
    expect(r.s.outMessages().filter((m) => m.text.includes("survived SIGKILL"))).toHaveLength(1);
    host.stuck = false;
    const third = await recoverThreadRuns(r.deps());
    expect(third.resumed).toBe(1);
    expect(run(r, a.runId)).toMatchObject({ run_state: "ended", proc_status: "reaped" });
    expect(thread(r, a.threadId).state).toBe("ready");
  });
});

describe("a stranded admission (FS-16)", () => {
  it("ends a launching run no actor owns, puts the thread back to ready a little later, and says so once", () => {
    const r = rig();
    const { threadId, runId } = r.s.thread(1);
    r.s.db.prepare("UPDATE thread_runs SET proc_status = 'spawning' WHERE id = ?").run(runId);
    expect(releaseStrandedLaunch(r.deps(), runId, "ENOSPC: no space left")).toBe(true);
    expect(run(r, runId)).toMatchObject({
      run_state: "ended",
      proc_status: "never_started",
      end_cause: "spawn_failed",
    });
    expect(thread(r, threadId).state).toBe("ready");
    expect(r.s.outMessages().map((m) => m.text)).toEqual([expect.stringContaining("could not start")]);
    // Idempotent: the run is gone from `launching`.
    expect(releaseStrandedLaunch(r.deps(), runId, "again")).toBe(false);
    expect(r.s.outMessages()).toHaveLength(1);
  });
});
