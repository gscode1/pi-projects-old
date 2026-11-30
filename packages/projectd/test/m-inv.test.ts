// The M-INV checker itself (T1, 06 §3, M5-6): each invariant fails on a store built to violate it and passes on its
// control, so "0 violations after every T2 test" cannot be vacuous. The fault-suite gate's own pass rule (`judge`) is
// covered here too.
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
// @ts-expect-error -- plain ESM script without type declarations
import { judge } from "../../../scripts/run-fs-gate.mjs";
import { processStartMs } from "../src/os/proc.ts";
import { openProjectDb } from "../src/store/db.ts";
import { FakeClock } from "../src/testing/clock.ts";
import { KILL_LEDGER_FILE } from "../src/testing/kill-ledger.ts";
import { createTestProject, type TestProject } from "../src/testing/project.ts";
import { auditStateChange } from "../src/trace/schema.ts";
import { tempDir } from "./helpers.ts";
import { checkMInv, type Invariant } from "./m-inv.ts";

type Db = ReturnType<typeof openProjectDb>["db"];

function store(): { project: TestProject; db: Db; clock: FakeClock } {
  const project = createTestProject(tempDir("pp-minv-"));
  const clock = new FakeClock({ wallMs: 1_000_000 });
  const { db } = openProjectDb(project.paths.projectDb, project.paths.backups, clock);
  onTestFinished(() => {
    db.close();
  });
  db.prepare(
    "INSERT INTO daemon_boots (id, pid, pid_start, os_boot_id, pkg_version, started_at, ended_at, clean) VALUES (1, 1, 1, 'b1', '0', 0, 1, 1)",
  ).run();
  db.prepare(
    `INSERT INTO threads (id, seq, title, type, brief, state, state_since, deadline_ms, created_at)
     VALUES ('t1', 1, 'x', 'readonly', 'b', 'running', 0, 1, 0)`,
  ).run();
  return { project, db, clock };
}

function run(db: Db, o: { id: string; state?: string; proc?: string; pid?: number; pgid?: number; start?: number }) {
  db.prepare(
    `INSERT INTO thread_runs (id, role, thread_id, run_state, proc_status, pid, pgid, pid_start, os_boot_id,
       containment, agent_dir, daemon_boot_id, started_at)
     VALUES (?, 'thread', 't1', ?, ?, ?, ?, ?, 'b1', 'pgid_only', 'd', 1, 0)`,
  ).run(o.id, o.state ?? "ended", o.proc ?? "reaped", o.pid ?? null, o.pgid ?? null, o.start ?? null);
}

const kinds = async (p: TestProject, o: Parameters<typeof checkMInv>[1] = {}): Promise<Invariant[]> =>
  (await checkMInv(p, { leakGraceMs: 200, ...o })).map((v) => v.invariant);

describe("M-INV: running + settled for longer than 1 tick + 5 s", () => {
  const seed = (overlapMs: number) => {
    const s = store();
    run(s.db, { id: "r1" });
    auditStateChange(s.db, s.clock, { machine: "thread", subject: "t1", from: "ready", to: "running", cause: "T3" });
    s.clock.advance(1000);
    auditStateChange(s.db, s.clock, { machine: "run", subject: "r1", from: "streaming", to: "settled", cause: "T9" });
    s.clock.advance(overlapMs);
    auditStateChange(s.db, s.clock, { machine: "run", subject: "r1", from: "settled", to: "ending", cause: "x" });
    return s.project;
  };
  it("fails at 40 s, passes at 20 s (bound 35 s)", async () => {
    expect(await kinds(seed(40_000))).toEqual(["running_settled"]);
    expect(await kinds(seed(20_000))).toEqual([]);
  });
});

describe("M-INV: duplicate channel send", () => {
  it("two sent outbox rows for one message, an op with two messages, a retried non-idempotent send", async () => {
    const { project, db, clock } = store();
    expect(await kinds(project)).toEqual([]);
    const msg = (id: string, op: string | null) =>
      db
        .prepare(
          "INSERT INTO messages (id, dir, channel, author, kind, text, op_id, created_at) VALUES (?, 'out', 'c', 'projectd', 'chat', 't', ?, ?)",
        )
        .run(id, op, clock.wallMs());
    msg("m1", null);
    const send = (id: string, idem: number, attempts: number) =>
      db
        .prepare(
          `INSERT INTO outbox (id, channel, message_id, body, idempotent, status, attempts, next_attempt_at, created_at)
           VALUES (?, 'c', 'm1', 'b', ?, 'sent', ?, 0, 0)`,
        )
        .run(id, idem, attempts);
    send("o1", 1, 1);
    expect(await kinds(project)).toEqual([]);
    send("o2", 1, 1);
    expect(await kinds(project)).toEqual(["duplicate_send"]);
    db.prepare("DELETE FROM outbox WHERE id = 'o2'").run();
    db.prepare("UPDATE outbox SET idempotent = 0, attempts = 2").run();
    expect(await kinds(project)).toEqual(["duplicate_send"]);
  });
});

describe("M-INV: kill of a non-owned pgid", () => {
  it("a signal to a group no registry row holds for that boot fails; a registered one passes", async () => {
    const { project, db } = store();
    run(db, { id: "r1", pid: 4242, pgid: 4242, start: 1 });
    mkdirSync(project.paths.logs, { recursive: true });
    const log = (target: number, boot: string, result = "ok") =>
      appendFileSync(
        join(project.paths.logs, KILL_LEDGER_FILE),
        `${JSON.stringify({ at: 0, boot, target, sig: "SIGKILL", result })}\n`,
      );
    log(-4242, "b1");
    log(4242, "b1");
    log(-9999, "b1", "esrch"); // nothing was there: not a kill
    expect(await kinds(project)).toEqual([]);
    log(-9999, "b1");
    log(-4242, "b-other"); // the registry row is another boot's: a reused pgid
    expect(await kinds(project)).toEqual(["foreign_kill", "foreign_kill"]);
  });
});

describe("M-INV: leaked pgid", () => {
  it("a registered group still non-empty after its run was reaped fails, and passes once it is gone", async () => {
    const { project, db } = store();
    const c = spawn("sleep", ["600"], { detached: true, stdio: "ignore" });
    c.unref();
    const pid = c.pid as number;
    onTestFinished(() => {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        // gone
      }
    });
    // Not the test's own live child (the test process spawned it, so a `proc_status = alive` run would be exempt):
    // the run claims to be reaped.
    run(db, { id: "r1", proc: "reaped", pid, pgid: pid, start: processStartMs(pid) ?? 0 });
    expect(await kinds(project)).toEqual(["leaked_pgid"]);
    const exited = new Promise((r) => c.once("exit", r));
    process.kill(-pid, "SIGKILL");
    await exited;
    expect(await kinds(project)).toEqual([]);
  });
});

describe("fault-suite gate rule", () => {
  const ok = (name: string, n: number) =>
    Array.from({ length: n }, (_, i) => ({ fullName: `${name} ${i}`, status: "passed" }));
  const report = (...rs: { fullName: string; status: string }[][]) => ({
    testResults: [{ assertionResults: rs.flat() }],
  });
  it("needs every id at 10 passing trials and nothing failed or skipped", () => {
    expect(judge(report(ok("FS-1: a", 10), ok("FS-2: b", 12)), [1, 2], 10)).toEqual([]);
    expect(judge(report(ok("FS-1: a", 9)), [1, 2], 10)).toEqual([
      "FS-1: 9 passing trials, 10 required",
      "FS-2: 0 passing trials, 10 required",
    ]);
    // FS-1 must not count FS-10's trials.
    expect(judge(report(ok("FS-10: a", 10)), [1], 10)).toEqual(["FS-1: 0 passing trials, 10 required"]);
    expect(judge(report(ok("FS-3: a", 10), [{ fullName: "FS-3: a skipped", status: "skipped" }]), [3], 10)).toEqual([
      "FS-3: skipped: FS-3: a skipped",
    ]);
  });
});
