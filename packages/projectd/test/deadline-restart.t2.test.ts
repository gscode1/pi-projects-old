// M5-4 (T2, 01 §1.6, D156): `kill -9` of a real projectd inside a deadline period, then a second start through M5-5's
// recovery. The steer already sent for the period is not sent again, and the extension and the period hold. The
// control seeds the same state with the steer unsent and sees exactly one: the check can fail.

import { spawn } from "node:child_process";
import { join } from "node:path";
import { terminal, tool } from "@pp/faux/script";
import { describe, expect, it, onTestFinished } from "vitest";
import { realClock } from "../src/clock/index.ts";
import { createIdGen } from "../src/ids.ts";
import { commitDispatch } from "../src/inbox/dispatch.ts";
import { enqueueEvent } from "../src/inbox/events.ts";
import { processStartMs } from "../src/os/proc.ts";
import { openProjectDb } from "../src/store/db.ts";
import { createTestProject, type TestProject } from "../src/testing/project.ts";
import { tempDir } from "./helpers.ts";
import { rows, startProjectd, until } from "./daemon-t2.ts";

const MIN = 60_000;
const DEADLINE = 360 * MIN; // a `code` thread: 4 h, extended once by the automatic 50 % (2 h)

/** What the dead daemon left: t1 `running` in the second deadline period, 5 min of active time short of the deadline. */
function seed(project: TestProject, o: { bootId: string; steerSentPeriod: number }): void {
  const leader = spawn("sleep", ["600"], { detached: true, stdio: "ignore" });
  leader.unref();
  onTestFinished(() => {
    try {
      process.kill(-(leader.pid as number), "SIGKILL");
    } catch {
      // already gone
    }
  });
  const { db } = openProjectDb(project.paths.projectDb, project.paths.backups, realClock);
  try {
    const ids = createIdGen(realClock);
    const now = realClock.wallMs();
    const boot = (db.prepare("SELECT max(id) AS id FROM daemon_boots").get() as { id: number | null }).id ?? 0;
    db.prepare(
      `INSERT INTO threads (id, seq, title, type, brief, state, state_since, deadline_ms, active_ms, extensions,
         steer_sent_period, created_at)
       VALUES ('t1', 1, 'seeded', 'code', 'b', 'running', ?, ?, ?, 1, ?, ?)`,
    ).run(now, DEADLINE, DEADLINE - 5 * MIN, o.steerSentPeriod, now);
    db.prepare("INSERT INTO workspaces (thread_id, kind, path, status) VALUES ('t1', 'none', ?, 'active')").run(
      project.repo,
    );
    const pid = leader.pid as number;
    const runId = ids();
    db.prepare(
      `INSERT INTO thread_runs (id, role, thread_id, run_state, proc_status, pid, pgid, pid_start, os_boot_id,
         containment, agent_dir, daemon_boot_id, started_at)
       VALUES (?, 'thread', 't1', 'launching', 'alive', ?, ?, ?, ?, 'pgid_only', ?, ?, ?)`,
    ).run(runId, pid, pid, processStartMs(pid), o.bootId, join(project.paths.agents, runId), boot, now);
    db.prepare("UPDATE threads SET current_run_id = ? WHERE id = 't1'").run(runId);
    const ctx = { db, clock: realClock, ids };
    const ev = db
      .transaction(() => enqueueEvent(ctx, { kind: "brief", target: "t1", payload: { text: "seeded brief" } }))
      .immediate();
    db.transaction(() =>
      commitDispatch(ctx, { owner: "t1", threadRunId: runId, mode: "initial", eventIds: [ev] }),
    ).immediate();
  } finally {
    db.close();
  }
}

async function restartedRun(steerSentPeriod: number) {
  const project = createTestProject(tempDir("pp-deadline-"), { toml: '[clock]\ntick = "500ms"\n' });
  // The resumed run stays streaming for a few ticks, inside the checkpoint lead.
  project.writeScript("t1", {
    steps: [
      tool("bash", { command: "sleep 6" }, "b1"),
      terminal("report", { kind: "done", summary: "finished" }, "d1"),
    ],
  });
  const old = await startProjectd(project, { PP_BOOT_ID: "boot-old" });
  old.child.kill("SIGKILL");
  await old.exited;
  seed(project, { bootId: "boot-old", steerSentPeriod });
  const d = await startProjectd(project, { PP_BOOT_ID: "boot-new" });
  await until(() => rows(project, "SELECT 1 FROM threads WHERE state = 'done'").length === 1, "t1 done", 80_000);
  d.child.kill("SIGTERM");
  expect((await d.exited).code).toBe(0);
  return {
    thread: rows(project, "SELECT deadline_ms, extensions, steer_sent_period FROM threads WHERE id = 't1'")[0],
    rungs: rows<{ action: string }>(project, "SELECT action FROM audit WHERE action LIKE 'wd.R8%' ORDER BY id").map(
      (r) => r.action,
    ),
  };
}

describe("deadline across a projectd restart (D156)", () => {
  it(
    "the steer sent before the kill is not sent again; the extension and the period hold",
    { timeout: 120_000 },
    async () => {
      const r = await restartedRun(1);
      expect(r.rungs).toEqual([]);
      expect(r.thread).toEqual({ deadline_ms: DEADLINE, extensions: 1, steer_sent_period: 1 });
    },
  );

  it("control: the same state with the steer unsent is steered exactly once", { timeout: 120_000 }, async () => {
    const r = await restartedRun(0);
    expect(r.rungs).toEqual(["wd.R8c"]);
    expect(r.thread).toEqual({ deadline_ms: DEADLINE, extensions: 1, steer_sent_period: 1 });
  });
});
