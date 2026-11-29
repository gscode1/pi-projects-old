// The shell registry (02 §3 "Bash shells", 03 §2.1 step 2, §4.1, §4.4; D6, D35, D70): projectd's half of the
// register-before-run gate. A child's `shell_start{tool_call_id, pgid}` is answered only after the group's
// `child_pgids(kind='shell', status='alive')` row is committed, so no command ever runs unrecorded. The tick poll
// keeps `last_seen_at` for the D70 leaderless-kill proofs and ends a row only when its group is empty (`&` children
// outlive their shell, so `shell_exit` alone never ends one). Groups reach projectd only through the agent stream,
// so this module is host-neutral (03 §4.0).

import { errorBody, type Payload, ShellExitPayload, ShellStartParams } from "@pp/protocol";
import { Value } from "typebox/value";
import type { Clock } from "../clock/index.ts";
import type { ChildHost, ShellGroup } from "../host/types.ts";
import type { Db } from "../store/db.ts";
import type { Txns } from "../store/txn.ts";
import type { RequestOutcome } from "./channel.ts";

interface ShellRow {
  id: number;
  pgid: number;
  leader_pid: number;
  leader_start: number;
  os_boot_id: string;
  last_seen_at: number | null;
}

export interface ShellRegistryDeps {
  db: Db;
  txns: Txns;
  clock: Clock;
  host: ChildHost;
}

export class ShellRegistry {
  private readonly db: Db;
  private readonly txns: Txns;
  private readonly clock: Clock;
  private readonly host: ChildHost;
  /**
   * D70 (a): rows registered by this daemon boot whose every tick poll since found the group non-empty, with no
   * `int.gap` between. Only these carry `lastSeenAt` to `killTree`; any other row is historical, never signalled
   * leaderless. In memory on purpose: a new boot or a gap starts with none.
   */
  private readonly observed = new Set<number>();

  constructor(d: ShellRegistryDeps) {
    this.db = d.db;
    this.txns = d.txns;
    this.clock = d.clock;
    this.host = d.host;
  }

  /**
   * Answers `shell_start` for the run bound to the child's agent stream. The leader's start time is read while the
   * shell is still blocked on the gate (a leader that is already gone leads nothing we could record: `E_NOT_FOUND`).
   * Refused with `E_STATE` while the run's `pending_action` is set, so no command starts during a stop (D70), and
   * with `E_STALE_RUN` once the run has ended; the package then kills the group and fails the tool.
   */
  async shellStart(runId: string, p: Payload): Promise<RequestOutcome> {
    if (!Value.Check(ShellStartParams, p)) {
      return { ok: false, e: errorBody("E_SCHEMA", "shell_start needs {tool_call_id, pgid}") };
    }
    const group = await this.host.describeGroup(p.pgid);
    if (group === null) {
      return { ok: false, e: errorBody("E_NOT_FOUND", `pid ${p.pgid} leads no live process group`) };
    }
    return this.txns.tx("shell_start", (db) => {
      const run = db.prepare("SELECT run_state, pending_action FROM thread_runs WHERE id = ?").get(runId) as
        { run_state: string; pending_action: string | null } | undefined;
      if (run === undefined || run.run_state === "ended") {
        return { ok: false, e: errorBody("E_STALE_RUN", `run ${runId} has ended`) } satisfies RequestOutcome;
      }
      if (run.pending_action !== null) {
        return {
          ok: false,
          e: errorBody("E_STATE", `no new shell while ${run.pending_action} is pending`),
        } satisfies RequestOutcome;
      }
      const now = this.clock.wallMs();
      // `describeGroup` has just seen the group non-empty: that observation is the first `last_seen_at`.
      const id = Number(
        db
          .prepare(
            `INSERT INTO child_pgids
               (thread_run_id, kind, pgid, leader_pid, leader_start, os_boot_id, status, registered_at, last_seen_at)
             VALUES (?, 'shell', ?, ?, ?, ?, 'alive', ?, ?)`,
          )
          .run(runId, group.pgid, group.leaderPid, group.leaderStart, group.osBootId, now, now).lastInsertRowid,
      );
      this.observed.add(id);
      return { ok: true, r: {} } satisfies RequestOutcome;
    });
  }

  /** `evt shell_exit`: the shell itself is gone, but its group may live on; poll it now rather than at the next tick. */
  async shellExit(runId: string, p: Payload): Promise<void> {
    if (!Value.Check(ShellExitPayload, p)) return;
    const rows = this.alive("thread_run_id = ? AND pgid = ?", runId, p.pgid);
    for (const r of rows) await this.pollRow(r);
  }

  /** The tick poll (03 §4.4, D70): every `alive` shell row. An empty group's row becomes `exited`. */
  async poll(): Promise<void> {
    for (const r of this.alive("1 = 1")) await this.pollRow(r);
  }

  /** `int.gap`: observation was interrupted, so no live row keeps D70 (a) and the host drops its (c-mac) members. */
  forgetObservations(): void {
    this.observed.clear();
    this.host.forgetObservations();
  }

  /** The run's `alive` shell groups for `killTree`/`reap` (03 §4.2 step 4b re-reads them at signal time). */
  groups(runId: string): ShellGroup[] {
    return this.alive("thread_run_id = ?", runId).map((r) => {
      const g: ShellGroup = {
        pgid: r.pgid,
        leaderPid: r.leader_pid,
        leaderStart: r.leader_start,
        osBootId: r.os_boot_id,
      };
      if (this.observed.has(r.id) && r.last_seen_at !== null) g.lastSeenAt = r.last_seen_at;
      return g;
    });
  }

  private alive(where: string, ...args: (string | number)[]): ShellRow[] {
    return this.db
      .prepare(
        `SELECT id, pgid, leader_pid, leader_start, os_boot_id, last_seen_at FROM child_pgids
         WHERE kind = 'shell' AND status = 'alive' AND ${where} ORDER BY id`,
      )
      .all(...args) as ShellRow[];
  }

  private async pollRow(r: ShellRow): Promise<void> {
    const group: ShellGroup = {
      pgid: r.pgid,
      leaderPid: r.leader_pid,
      leaderStart: r.leader_start,
      osBootId: r.os_boot_id,
    };
    const nonEmpty = await this.host.pollGroup(group);
    const now = this.clock.wallMs();
    if (!nonEmpty) {
      this.observed.delete(r.id);
      this.db
        .prepare("UPDATE child_pgids SET status = 'exited', ended_at = ? WHERE id = ? AND status = 'alive'")
        .run(now, r.id);
      return;
    }
    // A row that lost D70 (a) (gap, earlier boot) stays historical: its `last_seen_at` no longer moves.
    if (this.observed.has(r.id)) {
      this.db.prepare("UPDATE child_pgids SET last_seen_at = ? WHERE id = ?").run(now, r.id);
    }
  }
}
