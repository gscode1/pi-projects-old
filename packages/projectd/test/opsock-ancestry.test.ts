// M3-8 (T1): the ancestry check (03 §3.3, P33). Unit cases on a stubbed process table, the store query, and real
// process trees: an honest `pp/client` (the bundled probe) run under a registered child or inside a registered shell
// group gets `E_ANCESTRY` on `message.send`; the same probe run by the operator does not. The pi case (a thread's
// bash) is opsock-ancestry.t2.test.ts.

import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkAncestry, liveChildren } from "../src/opsock/ancestry.ts";
import type { ProcEntry, ProcessTable } from "../src/os/proc.ts";
import { realClock } from "../src/clock/index.ts";
import { openProjectDb } from "../src/store/db.ts";
import { tempDir } from "./helpers.ts";
import { bundleProbe, opsockFixture } from "./opsock-harness.ts";

const table = (rows: (Partial<ProcEntry> & { pid: number })[]): ProcessTable => {
  const map = new Map(
    rows.map((r) => [r.pid, { ppid: 1, pgid: r.pid, sid: undefined, startMs: 0, zombie: false, uid: 0, ...r }]),
  );
  return { startResolutionMs: 10, get: (pid) => map.get(pid), list: () => [...map.values()], kill: () => "esrch" };
};
const live = (o: { pids?: number[]; pgids?: number[]; shells?: number[] }) => ({
  pids: new Set(o.pids ?? []),
  pgids: new Set([...(o.pgids ?? []), ...(o.shells ?? [])]),
  shellPgids: new Set(o.shells ?? []),
});

describe("checkAncestry", () => {
  const procs = table([
    { pid: 900, ppid: 1 }, // the operator's terminal shell
    { pid: 901, ppid: 900, pgid: 901 }, // pp run by the operator
    { pid: 100, ppid: 50 }, // projectd
    { pid: 50, ppid: 1 },
    { pid: 200, ppid: 100, pgid: 200 }, // a thread child (group leader)
    { pid: 300, ppid: 200, pgid: 300, sid: 300 }, // its bash, a session leader (D35)
    { pid: 301, ppid: 300, pgid: 300, sid: 300 }, // pp from bash
    { pid: 302, ppid: 1, pgid: 302, sid: 300 }, // pp that left the group and was reparented, same session
    { pid: 303, ppid: 1, pgid: 300 }, // pp reparented, still in the shell group (macOS: no sid)
  ]);
  const children = live({ pids: [200], pgids: [200], shells: [300] });

  it("lets the operator's own pp through", () => {
    expect(checkAncestry(901, procs, children)).toEqual({ ok: true });
  });
  it("refuses a pid that does not exist on this host", () => {
    expect(checkAncestry(4242, procs, children)).toMatchObject({ ok: false, reason: "no_such_pid" });
  });
  it("refuses a descendant of a live child", () => {
    expect(checkAncestry(301, procs, live({ pids: [200] }))).toMatchObject({ ok: false, reason: "child_descendant" });
  });
  it("refuses a pid whose sid is a registered shell, even reparented out of the tree", () => {
    expect(checkAncestry(302, procs, children)).toMatchObject({ ok: false, reason: "shell_session" });
  });
  it("refuses a pid in a registered group, even reparented (macOS reports no sid)", () => {
    expect(checkAncestry(303, procs, children)).toMatchObject({ ok: false, reason: "child_group" });
  });
  it("terminates on a table with a ppid loop", () => {
    expect(
      checkAncestry(
        7,
        table([
          { pid: 7, ppid: 8 },
          { pid: 8, ppid: 7 },
        ]),
        children,
      ),
    ).toEqual({ ok: true });
  });
});

describe("liveChildren", () => {
  it("reads leader pids and groups of open runs and the live shell groups", () => {
    const dir = tempDir();
    const db = openProjectDb(join(dir, "project.db"), join(dir, "backups"), realClock).db;
    db.exec(`INSERT INTO daemon_boots (id, pid, pid_start, os_boot_id, pkg_version, started_at) VALUES (1, 1, 0, 'b', '0', 0);
      INSERT INTO threads (id, seq, title, type, brief, state, state_since, deadline_ms, created_at)
        VALUES ('t1', 1, 't', 'code', 'b', 'running', 0, 1000, 0), ('t2', 2, 't', 'code', 'b', 'done', 0, 1000, 0);
      INSERT INTO thread_runs (id, role, thread_id, run_state, proc_status, pid, pgid, agent_dir, daemon_boot_id, started_at)
        VALUES ('r1', 'thread', 't1', 'streaming', 'alive', 200, 200, 'a', 1, 0),
               ('r2', 'thread', 't2', 'ended', 'reaped', 210, 210, 'a', 1, 0),
               ('r3', 'coordinator', NULL, 'settled', 'alive', 220, 220, 'a', 1, 0);
      INSERT INTO child_pgids (thread_run_id, kind, pgid, leader_pid, os_boot_id, status, registered_at)
        VALUES ('r1', 'shell', 300, 300, 'b', 'alive', 0), ('r1', 'shell', 310, 310, 'b', 'exited', 0),
               ('r1', 'cgroup', NULL, NULL, 'b', 'alive', 0);`);
    const l = liveChildren(db);
    db.close();
    expect([...l.pids].sort()).toEqual([200, 220]);
    expect([...l.shellPgids]).toEqual([300]);
    expect([...l.pgids].sort()).toEqual([200, 220, 300]);
  });
});

/** Runs `sh -c <script>` (optionally in a new session, like a registered shell) and returns its pid at once. */
function sh(script: string, opts: { session?: boolean } = {}): { pid: number; done: Promise<number | null> } {
  const c = spawn("/bin/sh", ["-c", script], { stdio: "ignore", detached: opts.session === true });
  if (c.pid === undefined) throw new Error("spawn failed");
  return { pid: c.pid, done: new Promise((r) => c.once("exit", (code) => r(code))) };
}

const waitForFile = async (file: string): Promise<{ hello?: string; status?: string; send?: string }> => {
  for (let i = 0; i < 400; i++) {
    try {
      const text = readFileSync(file, "utf8");
      if (text.endsWith("\n")) return JSON.parse(text) as { hello?: string; status?: string; send?: string };
    } catch {
      // not written yet
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`probe wrote no result to ${file}`);
};

describe("ancestry with real processes (03 §3.3)", () => {
  it("a probe under a registered child is refused message.send; the operator's probe is not", async () => {
    const f = await opsockFixture();
    const probe = await bundleProbe(f.dir);
    const q = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
    const cmd = (out: string) => `${q(process.execPath)} ${q(probe)} ${q(f.socketPath)} ${q(out)}`;

    // The "child": a shell that runs the probe as its descendant. Registered before the probe can say hello.
    const inChild = join(f.dir, "in-child.json");
    const child = sh(`${cmd(inChild)}; exit 0`);
    f.live.current = { pids: new Set([child.pid]), pgids: new Set(), shellPgids: new Set() };
    expect(await waitForFile(inChild)).toMatchObject({
      hello: "ok",
      status: "ok",
      pull: "E_ANCESTRY",
      send: "E_ANCESTRY",
    });
    await child.done;

    // A registered shell group (a session leader): the probe double-forks out of the tree and is still refused.
    const inShell = join(f.dir, "in-shell.json");
    const shell = sh(`(${cmd(inShell)} &) ; exit 0`, { session: true });
    f.live.current = { pids: new Set(), pgids: new Set([shell.pid]), shellPgids: new Set([shell.pid]) };
    expect(await waitForFile(inShell)).toMatchObject({ hello: "ok", pull: "E_ANCESTRY", send: "E_ANCESTRY" });

    // The operator's own run: nothing registered above it.
    const own = join(f.dir, "own.json");
    const op = sh(`${cmd(own)}; exit 0`);
    expect(await waitForFile(own)).toMatchObject({ hello: "ok", status: "ok", pull: "ok", send: "ok" });
    await op.done;
    expect(f.db.prepare("SELECT count(*) AS n FROM messages WHERE dir = 'in'").get()).toEqual({ n: 1 });
  });
});
