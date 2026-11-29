// M3-4 (T1): projectd's shell registry (02 §3 "Bash shells", 03 §2.1 step 2, §4.1, §4.4; D35, D70) over the
// FakeChildHost: the `child_pgids` row is committed before `shell_start` is acked, refusals leave no row, the tick
// poll keeps `last_seen_at` and ends a row only when its group is empty, and only observed rows carry `lastSeenAt`.

import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ShellRegistry } from "../src/agent/shells.ts";
import type { ChildIdentity } from "../src/host/types.ts";
import { openProjectDb } from "../src/store/db.ts";
import { type Boundary, Txns, type TxnOp } from "../src/store/txn.ts";
import { FakeChildHost } from "../src/testing/fake-child-host.ts";
import { FakeClock } from "../src/testing/clock.ts";
import { tempDir } from "./helpers.ts";

const RUN = "01RUNSHELL";

function setup() {
  const dir = tempDir();
  const clock = new FakeClock();
  const { db } = openProjectDb(join(dir, "project.db"), join(dir, "backups"), clock);
  db.prepare(
    "INSERT INTO daemon_boots (id, pid, pid_start, os_boot_id, pkg_version, started_at) VALUES (1, 1, 1, 'b', '0', 0)",
  ).run();
  db.prepare(
    `INSERT INTO thread_runs (id, role, run_state, proc_status, agent_dir, daemon_boot_id, started_at)
     VALUES (?, 'coordinator', 'streaming', 'alive', ?, 1, 0)`,
  ).run(RUN, join(dir, "agents", RUN));
  const host = new FakeChildHost(clock);
  const boundaries: string[] = [];
  const txns = new Txns(db, (op: TxnOp, b: Boundary) => boundaries.push(`${op}:${b}`));
  const reg = new ShellRegistry({ db, txns, clock, host });
  const rows = () =>
    db
      .prepare(
        "SELECT kind, pgid, leader_pid, leader_start, status, registered_at, last_seen_at, ended_at FROM child_pgids",
      )
      .all();
  return { db, clock, host, reg, rows, boundaries };
}

describe("ShellRegistry.shellStart (register before run, D35)", () => {
  it("commits an alive shell row with the leader's identity, then acks", async () => {
    const s = setup();
    const g = s.host.addShell();
    const out = await s.reg.shellStart(RUN, { tool_call_id: "c1", pgid: g.pgid });
    expect(out).toEqual({ ok: true, r: {} });
    expect(s.boundaries).toEqual(["shell_start:before_txn1", "shell_start:after_txn1"]);
    const now = s.clock.wallMs();
    expect(s.rows()).toEqual([
      {
        kind: "shell",
        pgid: g.pgid,
        leader_pid: g.pgid,
        leader_start: g.leaderStart,
        status: "alive",
        registered_at: now,
        last_seen_at: now,
        ended_at: null,
      },
    ]);
    expect(s.reg.groups(RUN)).toEqual([{ ...g, lastSeenAt: now }]);
  });

  it("is refused with E_STATE while the run's pending_action is set, and records nothing", async () => {
    const s = setup();
    s.db.prepare("UPDATE thread_runs SET pending_action = 'stop' WHERE id = ?").run(RUN);
    const out = await s.reg.shellStart(RUN, { tool_call_id: "c1", pgid: s.host.addShell().pgid });
    expect(out).toMatchObject({ ok: false, e: { code: "E_STATE" } });
    expect(s.rows()).toEqual([]);
  });

  it("is refused for an ended or unknown run (E_STALE_RUN), a pid that leads no group (E_NOT_FOUND), bad params", async () => {
    const s = setup();
    const g = s.host.addShell();
    expect(await s.reg.shellStart("01NOSUCHRUN", { tool_call_id: "c1", pgid: g.pgid })).toMatchObject({
      e: { code: "E_STALE_RUN" },
    });
    s.host.exit(g.pgid);
    expect(await s.reg.shellStart(RUN, { tool_call_id: "c1", pgid: g.pgid })).toMatchObject({
      e: { code: "E_NOT_FOUND" },
    });
    expect(await s.reg.shellStart(RUN, { pgid: "x" })).toMatchObject({ e: { code: "E_SCHEMA" } });
    s.db.prepare("UPDATE thread_runs SET run_state = 'ended' WHERE id = ?").run(RUN);
    expect(await s.reg.shellStart(RUN, { tool_call_id: "c1", pgid: s.host.addShell().pgid })).toMatchObject({
      e: { code: "E_STALE_RUN" },
    });
    expect(s.rows()).toEqual([]);
  });
});

describe("ShellRegistry poll and groups (03 §4.4, D70)", () => {
  it("shell_exit does not end a row whose `&` child lives on; the poll ends it once the group is empty", async () => {
    const s = setup();
    const g = s.host.addShell({ members: 2 });
    await s.reg.shellStart(RUN, { tool_call_id: "c1", pgid: g.pgid });
    s.clock.advance(1000);
    s.host.exit(g.leaderPid);
    await s.reg.shellExit(RUN, { pgid: g.pgid, code: 0 });
    expect(s.rows()).toMatchObject([{ status: "alive", last_seen_at: s.clock.wallMs() }]);
    s.clock.advance(1000);
    await s.reg.poll();
    expect(s.rows()).toMatchObject([{ status: "alive", last_seen_at: s.clock.wallMs() }]);

    // The leaderless group is still killable: it was observed by every poll since registration.
    const pi: ChildIdentity = {
      pgid: 1,
      leaderPid: 1,
      leaderStart: 0,
      osBootId: s.host.bootId,
      containment: "pgid_only",
    };
    await s.host.killTree(pi, s.reg.groups(RUN));
    expect(s.host.signals).toContainEqual(expect.objectContaining({ sig: "SIGTERM", target: -g.pgid }));
    s.clock.advance(1000);
    await s.reg.poll();
    expect(s.rows()).toMatchObject([{ status: "exited", ended_at: s.clock.wallMs() }]);
    expect(s.reg.groups(RUN)).toEqual([]);
  });

  it("after int.gap a live row is historical: no lastSeenAt, so a leaderless group is never signalled", async () => {
    const s = setup();
    const g = s.host.addShell({ members: 2 });
    await s.reg.shellStart(RUN, { tool_call_id: "c1", pgid: g.pgid });
    s.host.exit(g.leaderPid);
    s.reg.forgetObservations();
    s.clock.advance(1000);
    await s.reg.poll();
    const seen = s.rows()[0] as { last_seen_at: number };
    expect(seen.last_seen_at).toBe(s.clock.wallMs() - 1000);
    expect(s.reg.groups(RUN)).toEqual([g]);
    const pi: ChildIdentity = {
      pgid: 1,
      leaderPid: 1,
      leaderStart: 0,
      osBootId: s.host.bootId,
      containment: "pgid_only",
    };
    await s.host.killTree(pi, s.reg.groups(RUN));
    expect(s.host.signals.filter((x) => x.target === -g.pgid)).toEqual([]);
  });
});
