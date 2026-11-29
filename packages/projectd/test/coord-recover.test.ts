// M3-7 (T1): coordinator startup (02 §4 steps 4, 5, 9): a coordinator run left open by a previous projectd is killed by
// identity and ended, its open dispatch is settled as `restart` (events queued again, not counted), and the
// coordinator starts `down`. The `project` row comes from the `index.db` registry on a registered project's first start.

import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ensureProjectRow, recoverCoordinator } from "../src/coord/recover.ts";
import { commitDispatch } from "../src/inbox/dispatch.ts";
import { acceptOperatorMessage } from "../src/inbox/events.ts";
import { openIndexDb, openProjectDb } from "../src/store/db.ts";
import { FakeChildHost } from "../src/testing/fake-child-host.ts";
import { tempDir } from "./helpers.ts";
import { inboxStore } from "./inbox-fixture.ts";

describe("coordinator startup recovery", () => {
  it("kills and ends an open coordinator run, requeues its dispatch uncounted, and leaves the coordinator down", async () => {
    const s = inboxStore();
    const host = new FakeChildHost(s.clock);
    const res = await host.spawn({
      runId: s.coordRun,
      role: "coordinator",
      argv: [],
      cwd: s.dir,
      env: {},
      agentDir: s.dir,
      sessionDir: s.dir,
    });
    const id = res.identity;
    s.db
      .prepare("UPDATE thread_runs SET pid = ?, pgid = ?, pid_start = ?, os_boot_id = ?, containment = ? WHERE id = ?")
      .run(id.leaderPid, id.pgid, id.leaderStart, id.osBootId, id.containment, s.coordRun);
    const ev = s.db
      .transaction(() => acceptOperatorMessage(s.ctx, { channel: "cli", externalId: "m1", text: "hi" }))
      .immediate().eventId;
    const c = s.txns.tx("dispatch", () =>
      commitDispatch(s.ctx, { owner: "coordinator", threadRunId: s.coordRun, mode: "initial", eventIds: [ev] }),
    );
    s.db.prepare("UPDATE project SET coord_state = 'streaming'").run();

    await recoverCoordinator({ ...s, host, deadAfterAttempts: 5, graceMs: 10, reapMs: 10 });

    expect(host.signals.map((x) => x.sig)).toContain("SIGTERM");
    expect(s.db.prepare("SELECT run_state, proc_status, end_cause FROM thread_runs").get()).toEqual({
      run_state: "ended",
      proc_status: "reaped",
      end_cause: "projectd_restart",
    });
    expect(s.db.prepare("SELECT outcome FROM dispatches WHERE id = ?").get(c.dispatchId)).toEqual({
      outcome: "interrupted",
    });
    expect(s.event(ev)).toMatchObject({ status: "queued", attempts: 0 });
    expect(s.db.prepare("SELECT coord_state FROM project").get()).toEqual({ coord_state: "down" });
  });
});

describe("project row", () => {
  it("is written from the registry on first start, and absent registration disables the coordinator", () => {
    const dir = tempDir();
    const s = inboxStore();
    const { db } = openProjectDb(join(dir, "project.db"), join(dir, "backups"), s.clock);
    const indexDb = join(dir, "index.db");
    expect(ensureProjectRow(db, indexDb, "p1", s.clock)).toBe(false);
    const index = openIndexDb(indexDb, s.clock);
    index
      .prepare("INSERT INTO projects (id, root, state_dir, vcs, created_at) VALUES ('p1', '/r', '/s', 'git', 1)")
      .run();
    index.close();
    expect(ensureProjectRow(db, indexDb, "p1", s.clock)).toBe(true);
    expect(db.prepare("SELECT root, vcs, coord_state FROM project").get()).toEqual({
      root: "/r",
      vcs: "git",
      coord_state: "down",
    });
    expect(ensureProjectRow(db, indexDb, "p1", s.clock)).toBe(true);
  });
});
