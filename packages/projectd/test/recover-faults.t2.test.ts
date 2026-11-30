// M5-5 (T2, 06 §2.2): the fault suite's startup and store cases against a real test-build projectd: FS-7 (a stale
// pgid and a stale lock after a simulated reboot, `PP_BOOT_ID`), FS-15 (an operator message sent while startup
// recovery runs is stored and answered), FS-16 (disk full outside SQLite, `PP_FAULT …:enospc`) and `safe` mode on
// `PP_FAULT …:sqlite_full` (`E_STORE`, one post). Runs that need an interrupted run seed it into project.db directly:
// a previous daemon is simulated by rows, with real decoy processes behind them.

import { type ChildProcess, spawn } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { terminal, tool } from "@pp/faux/script";
import { describe, expect, it, onTestFinished } from "vitest";
import { realClock } from "../src/clock/index.ts";
import { createIdGen } from "../src/ids.ts";
import { commitDispatch } from "../src/inbox/dispatch.ts";
import { enqueueEvent } from "../src/inbox/events.ts";
import { processStartMs } from "../src/os/proc.ts";
import { openProjectDb } from "../src/store/db.ts";
import type { TestProject } from "../src/testing/project.ts";
import { createTestProject } from "../src/testing/project.ts";
import { tempDir } from "./helpers.ts";
import { trials } from "./fs-trials.ts";
import { alive, rows, sleep, startProjectd, until } from "./daemon-t2.ts";

const REPLY = terminal("reply", { event_ids: "$delivered", text: "all done", kind: "info" }, "r0");
const DONE = terminal("report", { kind: "done", summary: "finished" }, "d1");
const FAST = '[clock]\ntick = "500ms"\n';

/** A process in its own group, as a child's pi or shell would be. `stubborn` ignores SIGTERM. */
function decoy(stubborn: boolean): ChildProcess {
  const c = stubborn
    ? spawn("/bin/sh", ["-c", "trap '' TERM; while :; do sleep 1; done"], { detached: true, stdio: "ignore" })
    : spawn("sleep", ["600"], { detached: true, stdio: "ignore" });
  c.unref();
  onTestFinished(() => {
    try {
      process.kill(-(c.pid as number), "SIGKILL");
    } catch {
      // already gone
    }
  });
  return c;
}

/**
 * What the previous daemon left behind: thread t1 `running` with an open run (and a delivered brief in an open
 * dispatch) whose recorded process is `leader`, plus a shell group row for `shell`, both recorded under `bootId`.
 */
async function seedOpenRun(
  project: TestProject,
  o: { bootId: string; leader: ChildProcess; shell?: ChildProcess },
): Promise<{ runId: string; eventId: string }> {
  const { db } = openProjectDb(project.paths.projectDb, project.paths.backups, realClock);
  try {
    const ids = createIdGen(realClock);
    const now = realClock.wallMs();
    const boot = (db.prepare("SELECT max(id) AS id FROM daemon_boots").get() as { id: number | null }).id ?? 0;
    db.prepare(
      `INSERT INTO threads (id, seq, title, type, brief, state, state_since, deadline_ms, created_at)
       VALUES ('t1', 1, 'seeded', 'readonly', 'b', 'running', ?, 3600000, ?)`,
    ).run(now, now);
    db.prepare("INSERT INTO workspaces (thread_id, kind, path, status) VALUES ('t1', 'none', ?, 'active')").run(
      project.repo,
    );
    const pid = o.leader.pid as number;
    const runId = ids();
    db.prepare(
      `INSERT INTO thread_runs (id, role, thread_id, run_state, proc_status, pid, pgid, pid_start, os_boot_id,
         containment, agent_dir, daemon_boot_id, started_at)
       VALUES (?, 'thread', 't1', 'launching', 'alive', ?, ?, ?, ?, 'pgid_only', ?, ?, ?)`,
    ).run(runId, pid, pid, processStartMs(pid), o.bootId, join(project.paths.agents, runId), boot, now);
    db.prepare("UPDATE threads SET current_run_id = ? WHERE id = 't1'").run(runId);
    if (o.shell !== undefined) {
      const sp = o.shell.pid as number;
      db.prepare(
        `INSERT INTO child_pgids (thread_run_id, kind, pgid, leader_pid, leader_start, os_boot_id, status, registered_at)
         VALUES (?, 'shell', ?, ?, ?, ?, 'alive', ?)`,
      ).run(runId, sp, sp, processStartMs(sp), o.bootId, now);
    }
    const ctx = { db, clock: realClock, ids };
    const ev = db
      .transaction(() => enqueueEvent(ctx, { kind: "brief", target: "t1", payload: { text: "seeded brief" } }))
      .immediate();
    db.transaction(() =>
      commitDispatch(ctx, { owner: "t1", threadRunId: runId, mode: "initial", eventIds: [ev] }),
    ).immediate();
    return { runId, eventId: ev };
  } finally {
    db.close();
  }
}

describe("FS-7: stale pgid and stale lock after a simulated reboot (PP_BOOT_ID)", () => {
  it.each(trials())(
    "a recorded identity from another boot is never signalled; the runs end stale and the thread resumes, trial %i",
    { timeout: 90_000 },
    async () => {
      const project = createTestProject(tempDir("pp-fs7-"), { toml: FAST });
      project.writeScript("t1", { steps: [DONE] });
      // The old daemon dies without releasing anything (kill -9): its lock file stays behind, its boot row is unclean.
      const old = await startProjectd(project, { PP_BOOT_ID: "boot-old" });
      old.child.kill("SIGKILL");
      await old.exited;
      // After the "reboot" those pids belong to strangers: plain processes that a reap by pgid alone would kill.
      const stranger = decoy(false);
      const strangerShell = decoy(false);
      const seeded = await seedOpenRun(project, { bootId: "boot-old", leader: stranger, shell: strangerShell });

      const d = await startProjectd(project, { PP_BOOT_ID: "boot-new" });
      expect(d.child.exitCode).toBeNull(); // the stale lock did not stop it
      await until(() => rows(project, "SELECT 1 FROM threads WHERE state = 'done'").length === 1, "t1 done", 60_000);

      expect(alive(stranger.pid as number)).toBe(true);
      expect(alive(strangerShell.pid as number)).toBe(true);
      expect(
        rows(project, "SELECT run_state, proc_status, end_cause FROM thread_runs WHERE id = ?", seeded.runId),
      ).toEqual([{ run_state: "ended", proc_status: "stale", end_cause: "projectd_restart" }]);
      expect(rows(project, "SELECT status FROM child_pgids WHERE thread_run_id = ?", seeded.runId)).toEqual([
        { status: "stale" },
      ]);
      expect(rows(project, "SELECT count(*) AS n FROM audit WHERE action = 'stale_pgid'")).toEqual([{ n: 1 }]);
      const notices = rows<{ text: string }>(
        project,
        "SELECT text FROM messages WHERE dir = 'out' AND author = 'projectd'",
      );
      expect(notices.filter((m) => m.text.includes("could not be verified"))).toHaveLength(1);
      expect(notices.filter((m) => m.text.includes("restarted at"))).toHaveLength(1);
      // The brief the dead run never acked went back to the queue without a count and was delivered again.
      expect(rows(project, "SELECT status, attempts FROM events WHERE id = ?", seeded.eventId)).toEqual([
        { status: "acked", attempts: 0 },
      ]);
      d.child.kill("SIGTERM");
      expect((await d.exited).code).toBe(0);
    },
  );
});

describe("FS-15: an operator message during startup recovery", () => {
  it.each(trials())("is stored at once and answered once recovery is done, trial %i", { timeout: 90_000 }, async () => {
    const project = createTestProject(tempDir("pp-fs15-"), {
      toml: `${FAST}[stop]\nterm_grace = "3s"\n`,
    });
    project.writeScript("coordinator", { steps: [REPLY] });
    project.writeScript("t1", { steps: [DONE] });
    const old = await startProjectd(project, { PP_BOOT_ID: "boot-15" });
    old.child.kill("SIGKILL");
    await old.exited;
    // A child that ignores SIGTERM: recovery has to wait out `stop.term_grace` before it can SIGKILL the group.
    const stubborn = decoy(true);
    await sleep(100);
    const seeded = await seedOpenRun(project, { bootId: "boot-15", leader: stubborn });

    const d = await startProjectd(project, { PP_BOOT_ID: "boot-15" });
    const client = await d.client();
    const sent = await client.call("message.send", { text: "anyone there?", client_msg_id: "m-15" });
    expect(d.stderr()).not.toContain('"msg":"recovered"'); // still in recovery when the message was accepted
    expect(alive(stubborn.pid as number)).toBe(true);
    expect(rows(project, "SELECT text FROM messages WHERE dir = 'in'")).toEqual([{ text: "anyone there?" }]);

    await until(
      () => rows(project, "SELECT 1 FROM events WHERE id = ? AND status = 'acked'", sent.event_id).length === 1,
      "the message answered",
      60_000,
    );
    expect(rows(project, "SELECT text FROM messages WHERE dir = 'out' AND author = 'coordinator'")).toEqual([
      { text: "all done" },
    ]);
    expect(alive(stubborn.pid as number)).toBe(false);
    await until(() => rows(project, "SELECT 1 FROM threads WHERE state = 'done'").length === 1, "t1 done", 60_000);
    // The slot the dead run held was freed by its recovery: t1 ran again in a new run.
    expect(rows(project, "SELECT end_cause FROM thread_runs WHERE id = ?", seeded.runId)).toEqual([
      { end_cause: "projectd_restart" },
    ]);
    d.child.kill("SIGTERM");
    expect((await d.exited).code).toBe(0);
  });
});

describe("FS-16: disk full outside SQLite (PP_FAULT …:enospc), real daemon", () => {
  it.each(trials())(
    "files_put:after_effect: the thread gets a tool error, and the next start settles the pending op; nothing is lost, trial %i",
    { timeout: 90_000 },
    async () => {
      const project = createTestProject(tempDir("pp-fs16b-"), { toml: FAST });
      project.writeScript("coordinator", {
        steps: [tool("thread_start", { title: "Write", type: "readonly", brief: "Write." }, "s1"), REPLY],
      });
      project.writeScript("t1", {
        steps: [tool("files_put", { path: "out/result.txt", content: "the result" }, "f1"), DONE],
      });
      const d = await startProjectd(project, { PP_FAULT: "files_put:after_effect:enospc" });
      const client = await d.client();
      await client.call("message.send", { text: "go", client_msg_id: "m-16b" });
      await until(() => rows(project, "SELECT 1 FROM threads WHERE state = 'done'").length === 1, "t1 done", 60_000);
      const sessions = readdirSync(project.paths.sessions, { recursive: true, encoding: "utf8" })
        .filter((f) => f.endsWith(".jsonl"))
        .map((f) => readFileSync(join(project.paths.sessions, f), "utf8"))
        .join("");
      expect(sessions).toContain("ENOSPC"); // the model saw the failure: a tool error, not a silent success
      d.child.kill("SIGTERM");
      expect((await d.exited).code).toBe(0);

      const next = await startProjectd(project);
      await until(
        () => rows(project, "SELECT 1 FROM operations WHERE tool = 'files_put' AND status = 'done'").length === 1,
        "the pending files_put settled by the reconciler",
      );
      expect(readFileSync(join(project.paths.files, "t1", "out", "result.txt"), "utf8")).toBe("the result");
      next.child.kill("SIGTERM");
      expect((await next.exited).code).toBe(0);
    },
  );
});

describe("safe mode on a store failure (PP_FAULT …:sqlite_full)", () => {
  it(
    "E_STORE to the tool call, safe in status, one direct post, deliveries paused; the retry ends it",
    { timeout: 90_000 },
    async () => {
      const posts: string[] = [];
      const ntfy = createServer((req, res) => {
        let body = "";
        req.on("data", (c: Buffer) => (body += c.toString()));
        req.on("end", () => {
          posts.push(`${req.url ?? ""} ${body}`);
          res.end("ok");
        });
      });
      await new Promise<void>((r) => ntfy.listen(0, "127.0.0.1", r));
      onTestFinished(() => void ntfy.close());
      const port = (ntfy.address() as AddressInfo).port;
      const project = createTestProject(tempDir("pp-safe-"), {
        toml:
          `${FAST}[safe]\nretry = "3s"\n` +
          `[channels.ntfy]\nenabled = true\nurl = "http://127.0.0.1:${port}"\ntopic = "t0pic"\n`,
      });
      project.writeScript("coordinator", { steps: [REPLY, REPLY] });
      const d = await startProjectd(project, { PP_FAULT: "reply:before_txn1:sqlite_full" });
      const client = await d.client();
      await client.call("message.send", { text: "hello", client_msg_id: "m-s" });

      await until(() => d.stderr().includes("safe mode:"), "safe mode entered", 30_000);
      expect(d.stderr()).toMatch(/projectd: safe mode: store write failed: SQLITE_FULL/);
      expect((await client.call("status", {})).mode.safe).toBe(true);
      // Pushes of the outbox (M9-1) share this topic: the direct post is the one with the `safe`-mode line.
      const direct = () => posts.filter((p) => p.includes("safe mode"));
      await until(() => direct().length >= 1, "the direct post", 10_000);
      expect(direct()[0]).toContain("/t0pic ");
      // The failed `reply` reached the model as E_STORE (a retryable tool error), not as success.
      await until(
        () =>
          readdirSync(project.paths.sessions, { recursive: true, encoding: "utf8" })
            .filter((f) => f.endsWith(".jsonl"))
            .some((f) => readFileSync(join(project.paths.sessions, f), "utf8").includes("E_STORE")),
        "E_STORE in the coordinator's session",
        20_000,
      );

      // The store takes writes again, so the next retry ends the mode; the second `reply` then lands.
      await until(
        () => rows(project, "SELECT 1 FROM audit WHERE action = 'safe_exited'").length === 1,
        "safe mode left",
        30_000,
      );
      expect((await client.call("status", {})).mode.safe).toBe(false);
      expect(rows(project, "SELECT action FROM audit WHERE action LIKE 'safe_%' ORDER BY id")).toEqual([
        { action: "safe_entered" },
        { action: "safe_exited" },
      ]);
      await sleep(500);
      expect(direct()).toHaveLength(1); // one direct post for the whole episode
      // Everything else on the wire is a content-free count from the outbox loop.
      expect(posts.filter((p) => !p.includes("safe mode")).every((p) => /^\/t0pic \d+ items need you$/u.test(p))).toBe(
        true,
      );
      d.child.kill("SIGTERM");
      expect((await d.exited).code).toBe(0);
    },
  );
});
