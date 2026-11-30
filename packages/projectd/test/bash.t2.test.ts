// M3-4 (T2): the bash override (03 §2.1) in a real pi 1.7.0 `code` thread over pp-faux, with projectd's agent channel
// and shell registry (`child_pgids`) on the other end. Spike probes as regressions (plan §2):
//   S7:   the hook-set clamp kills a `sleep 3600` whose explicit timeout exceeds the cap, at the cap ± 2 s (D278);
//   S8:   after `kill -9` of pi, projectd's registry kill takes down foreground and `&` shells;
//   S8c:  a supervisor that never acks `shell_start` → the command never runs and the group is killed;
//   S15b: fd 3 in the override's shell is not the agent socket (closed before the command runs);
//   EOF:  the agent channel's parent end closed → the child and its shells are gone within 5 s (FB5).
// S8d (the gate on EOF or a wrong line) is packages/pi-package/test/gate.t2.test.ts.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type Script, text, tool } from "@pp/faux/script";
import type { WelcomeLimits } from "@pp/protocol";
import { errorBody } from "@pp/protocol";
import { describe, expect, it } from "vitest";
import type { RequestOutcome } from "../src/agent/channel.ts";
import { runHandshake, type WelcomeBody } from "../src/agent/handshake.ts";
import { ShellRegistry } from "../src/agent/shells.ts";
import type { BackendEvent } from "../src/backend/types.ts";
import { realClock } from "../src/clock/index.ts";
import { BUILTIN_TOOLS } from "../src/host/launch.ts";
import { openProjectDb } from "../src/store/db.ts";
import { Txns } from "../src/store/txn.ts";
import { BUILD, PI_PIN, PKG_VERSION } from "../src/version.ts";
import { tempDir } from "./helpers.ts";
import { type PiChild, spawnPi, waitEvent } from "./pi-harness.ts";

const LIMITS: WelcomeLimits = {
  req_timeout_ms: 30_000,
  req_timeout_ms_by_method: {},
  gate_ack_timeout_ms: 10_000,

  bash_max_timeout_s: 1140,
  shell_kill_grace_ms: 2000,
  log_max_per_run: 64,
  log_max_bytes: 4096,
  repo_context_max_bytes: 32_768,
  summary_max_bytes: 1024,
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const groupGone = (pgid: number) => {
  try {
    process.kill(-pgid, 0);
    return false;
  } catch {
    return true;
  }
};
async function until(pred: () => boolean, ms: number): Promise<number> {
  const t0 = realClock.monotonicMs();
  while (!pred()) {
    if (realClock.monotonicMs() - t0 > ms) throw new Error(`condition not met within ${ms} ms`);
    await sleep(25);
  }
  return realClock.monotonicMs();
}

interface Rig {
  pc: PiChild;
  reg: ShellRegistry;
  /** Every pgid the child asked to register, in order (also the refused or unanswered ones). */
  started: number[];
}

/**
 * A `code` thread with the real package and `bash`, its run row in a fresh project DB, and the registry answering
 * `shell_start` (or `stall` it: S8c). The prompt is sent once `ready` has arrived.
 */
async function rig(script: Script, o: { limits?: Partial<WelcomeLimits>; stall?: boolean } = {}): Promise<Rig> {
  const pc = await spawnPi({ codeThread: true, tools: BUILTIN_TOOLS.code, script });
  const dir = tempDir("pp-t2-db-");
  const { db } = openProjectDb(join(dir, "project.db"), join(dir, "backups"), realClock);
  db.prepare(
    "INSERT INTO daemon_boots (id, pid, pid_start, os_boot_id, pkg_version, started_at) VALUES (1, 1, 1, 'b', '0', 0)",
  ).run();
  // The registry reads only the run's state, so a bare run row stands in for the thread's (no `threads` row needed).
  db.prepare(
    `INSERT INTO thread_runs (id, role, run_state, proc_status, agent_dir, daemon_boot_id, started_at)
     VALUES (?, 'coordinator', 'streaming', 'alive', ?, 1, 0)`,
  ).run(pc.runId, pc.agentDir);
  const reg = new ShellRegistry({ db, txns: new Txns(db), clock: realClock, host: pc.host });
  const started: number[] = [];
  pc.channel.setRequestHandler((req): Promise<RequestOutcome> | RequestOutcome => {
    if (req.m !== "shell_start") return { ok: false, e: errorBody("E_UNKNOWN_METHOD", req.m) };
    started.push(Number(req.p["pgid"]));
    return o.stall === true ? new Promise(() => undefined) : reg.shellStart(pc.runId, req.p);
  });
  pc.channel.onEvent((m, p) => {
    if (m === "shell_exit") void reg.shellExit(pc.runId, p);
  });
  const welcome: WelcomeBody = {
    role: "thread",
    thread_type: "code",
    run_id: pc.runId,
    run_gen: 1,
    limits: { ...LIMITS, ...o.limits },
    sections: { role_prompt: "", project_instructions: "", project_memory: "", repo_context: "" },
    tool_names: ["bash"],
  };
  const hs = await runHandshake(pc.channel, { pkgVersion: PKG_VERSION, piVersion: PI_PIN, build: BUILD }, welcome);
  if (!hs.ok) throw new Error(`handshake: ${hs.reason} ${hs.detail}; ${pc.backend.stderrTail()}`);
  expect(hs.ready.tools.find((t) => t.name === "bash")?.source).not.toMatch(/^<builtin/);
  expect(await pc.backend.prompt("go")).toEqual({ ok: true });
  return { pc, reg, started };
}

const toolEnd = (id: string) => (e: BackendEvent) => e.type === "tool_end" && e.toolCallId === id;
const toolStart = (id: string) => (e: BackendEvent) => e.type === "tool_start" && e.toolCallId === id;
const endOf = (pc: PiChild, id: string) =>
  pc.events.find((x) => x.e.type === "tool_end" && x.e.toolCallId === id)?.e as
    Extract<BackendEvent, { type: "tool_end" }> | undefined;

describe("bash override with a real pi child", () => {
  it(
    "S7: an explicit timeout above the cap is killed at the clamp ± 2 s (no default timeout, D278)",
    { timeout: 30_000 },
    async () => {
      const CLAMP_S = 4;
      const r = await rig(
        { steps: [tool("bash", { command: "sleep 3600", timeout: 3000 }, "s7"), text("done")] },
        {
          limits: { bash_max_timeout_s: CLAMP_S },
        },
      );
      const startAt = await waitEvent(r.pc, toolStart("s7"), 10_000);
      const endAt = await waitEvent(r.pc, toolEnd("s7"), 15_000);
      expect(endOf(r.pc, "s7")?.isError).toBe(true);
      expect(Math.abs(endAt - startAt - CLAMP_S * 1000)).toBeLessThan(2000);
      expect(r.started).toHaveLength(1);
      await until(() => groupGone(r.started[0] ?? 0), 3000);
      await waitEvent(r.pc, (e) => e.type === "agent_settled", 10_000);
    },
  );

  it("S8: after kill -9 of pi, the registry kill takes down a foreground shell", { timeout: 40_000 }, async () => {
    const r = await rig({ steps: [tool("bash", { command: "sleep 3600" }, "fg")] });
    await until(() => r.reg.groups(r.pc.runId).length === 1, 10_000);
    const [g] = r.reg.groups(r.pc.runId);
    if (g === undefined) throw new Error("no shell row");
    await sleep(300);
    process.kill(r.pc.res.identity.leaderPid, "SIGKILL");
    await r.pc.exit;
    // pi's death does not take its shells along: only the registry kill does (D6).
    await sleep(300);
    expect(groupGone(g.pgid)).toBe(false);
    const groups = r.reg.groups(r.pc.runId);
    await r.pc.host.killTree(r.pc.res.identity, groups, { graceMs: 2000 });
    expect(await r.pc.host.reap(r.pc.res.identity, groups, { timeoutMs: 5000 })).toEqual({
      confirmed: true,
      survivors: [],
    });
    expect(groupGone(g.pgid)).toBe(true);
  });

  it(
    "S8: after kill -9 of pi, the registry kill takes down a leaderless `&` group via the D70 proofs",
    { timeout: 40_000 },
    async () => {
      const r = await rig({ steps: [tool("bash", { command: "sleep 3600 >/dev/null 2>&1 & sleep 2" }, "bg")] });
      await until(() => r.reg.groups(r.pc.runId).length === 1, 10_000);
      // The tick poll while the shell still leads its group: on macOS it records the `&` sleep as a trusted member
      // (D70 c-mac); everywhere it moves `last_seen_at` (D70 a).
      while (endOf(r.pc, "bg") === undefined) {
        await r.reg.poll();
        await sleep(250);
      }
      await r.reg.poll();
      const [g] = r.reg.groups(r.pc.runId);
      if (g === undefined) throw new Error("the `&` group was not kept");
      expect(g.lastSeenAt).toBeDefined();
      expect(groupGone(g.pgid)).toBe(false);
      process.kill(r.pc.res.identity.leaderPid, "SIGKILL");
      await r.pc.exit;
      await r.reg.poll();
      const groups = r.reg.groups(r.pc.runId);
      await r.pc.host.killTree(r.pc.res.identity, groups, { graceMs: 2000 });
      expect(await r.pc.host.reap(r.pc.res.identity, groups, { timeoutMs: 5000 })).toEqual({
        confirmed: true,
        survivors: [],
      });
      await r.reg.poll();
      expect(r.reg.groups(r.pc.runId)).toEqual([]);
    },
  );

  it("S8c: no shell_start ack → the command never runs and the group is killed", { timeout: 30_000 }, async () => {
    const marker = join(tempDir("pp-t2-s8c-"), "marker");
    const r = await rig(
      { steps: [tool("bash", { command: `touch ${marker}` }, "s8c"), text("done")] },
      {
        stall: true,
        limits: { gate_ack_timeout_ms: 1500 },
      },
    );
    const startAt = await waitEvent(r.pc, toolStart("s8c"), 10_000);
    const endAt = await waitEvent(r.pc, toolEnd("s8c"), 10_000);
    expect(endOf(r.pc, "s8c")?.isError).toBe(true);
    expect(endAt - startAt).toBeGreaterThanOrEqual(1400);
    expect(r.started).toHaveLength(1);
    await until(() => groupGone(r.started[0] ?? 0), 3000);
    await sleep(200);
    expect(existsSync(marker)).toBe(false);
  });

  it("S15b: the agent socket is not at fd 3 in the shell the command runs in", { timeout: 30_000 }, async () => {
    const out = tempDir("pp-t2-s15b-");
    const list =
      process.platform === "linux" ? `ls -l /proc/$$/fd > ${out}/fds` : `lsof -a -p $$ -d 0-31 -F f > ${out}/fds`;
    const command = `${list}; if { true >&3; } 2>/dev/null; then echo open; else echo closed; fi > ${out}/fd3`;
    const r = await rig({ steps: [tool("bash", { command }, "s15b"), text("done")] });
    await waitEvent(r.pc, toolEnd("s15b"), 15_000);
    expect(endOf(r.pc, "s15b")?.isError).toBe(false);
    expect(readFileSync(join(out, "fd3"), "utf8")).toBe("closed\n");
    const fds = readFileSync(join(out, "fds"), "utf8");
    const open =
      process.platform === "linux"
        ? fds.split("\n").flatMap((l) => /\s(\d+) -> /.exec(l)?.[1] ?? [])
        : fds.split("\n").flatMap((l) => /^f(\d+)$/.exec(l)?.[1] ?? []);
    expect(open.length).toBeGreaterThan(0);
    expect(open).not.toContain("3");
  });

  it(
    "channel EOF: the child and its shells (foreground and `&`) are gone within 5 s",
    { timeout: 30_000 },
    async () => {
      const r = await rig({ steps: [tool("bash", { command: "sleep 3600 & sleep 3600" }, "eof")] });
      await until(() => r.reg.groups(r.pc.runId).length === 1, 10_000);
      const [g] = r.reg.groups(r.pc.runId);
      if (g === undefined) throw new Error("no shell row");
      await sleep(300);
      const closedAt = realClock.monotonicMs();
      r.pc.channel.close();
      const exited = await Promise.race([r.pc.exit, sleep(8000).then(() => undefined)]);
      expect(exited).toBeDefined();
      expect((exited?.t ?? Number.POSITIVE_INFINITY) - closedAt).toBeLessThan(5000);
      const goneAt = await until(() => groupGone(g.pgid), 8000);
      expect(goneAt - closedAt).toBeLessThan(5000);
    },
  );
});
