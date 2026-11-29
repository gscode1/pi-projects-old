// M2-3 / 02 §3 Txn 2: the spawned identity and `thread_runs.containment` are recorded; a scope gets its cgroup row.

import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { recordSpawned } from "../src/host/records.ts";
import type { ChildIdentity } from "../src/host/types.ts";
import { openProjectDb } from "../src/store/db.ts";
import { FakeClock } from "../src/testing/clock.ts";
import { tempDir } from "./helpers.ts";

function storeWithRun(runId: string) {
  const dir = tempDir();
  const clock = new FakeClock();
  const { db } = openProjectDb(join(dir, "project.db"), join(dir, "backups"), clock);
  db.prepare(
    "INSERT INTO daemon_boots (id, pid, pid_start, os_boot_id, pkg_version, started_at) VALUES (1, 1, 1, 'b', '0', 0)",
  ).run();
  db.prepare(
    `INSERT INTO thread_runs (id, role, run_state, proc_status, agent_dir, daemon_boot_id, started_at)
     VALUES (?, 'coordinator', 'launching', 'spawning', ?, 1, 0)`,
  ).run(runId, join(dir, "agents", runId));
  return { db, clock };
}

const base = { pgid: 4100, leaderPid: 4100, leaderStart: 1_700_000_000_000, osBootId: "boot-1" };

describe("recordSpawned (02 §3 Txn 2, 03 §4.3)", () => {
  it("scope: identity, containment='scope' and a child_pgids(kind='cgroup') row", () => {
    const { db, clock } = storeWithRun("01RUNSCOPE");
    const id: ChildIdentity = { ...base, containment: "scope", scope: "pp-p1-runscope.scope" };
    expect(recordSpawned(db, clock, "01RUNSCOPE", id)).toBe(true);
    expect(
      db.prepare("SELECT pid, pgid, pid_start, os_boot_id, containment, proc_status FROM thread_runs").get(),
    ).toEqual({
      pid: 4100,
      pgid: 4100,
      pid_start: 1_700_000_000_000,
      os_boot_id: "boot-1",
      containment: "scope",
      proc_status: "alive",
    });
    expect(db.prepare("SELECT kind, cgroup_path, status, pgid FROM child_pgids").all()).toEqual([
      { kind: "cgroup", cgroup_path: "pp-p1-runscope.scope", status: "alive", pgid: null },
    ]);
  });

  it("pgid_only: containment recorded, no cgroup row; a second record is refused", () => {
    const { db, clock } = storeWithRun("01RUNPGID");
    const id: ChildIdentity = { ...base, containment: "pgid_only" };
    expect(recordSpawned(db, clock, "01RUNPGID", id)).toBe(true);
    expect(db.prepare("SELECT containment FROM thread_runs").get()).toEqual({ containment: "pgid_only" });
    expect(db.prepare("SELECT count(*) AS n FROM child_pgids").get()).toEqual({ n: 0 });
    expect(recordSpawned(db, clock, "01RUNPGID", id)).toBe(false);
  });
});
