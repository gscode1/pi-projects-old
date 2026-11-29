// Harnesses that give the ChildHost contract suite the same handles on LocalChildHost (real processes, a fixture child
// instead of pi) and FakeChildHost (a simulated process table).

import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { onTestFinished } from "vitest";
import { realClock } from "../src/clock/index.ts";
import { LocalChildHost } from "../src/host/local.ts";
import type { ChildHost, ShellGroup, SpawnResult, SpawnSpec } from "../src/host/types.ts";
import { type KillResult, type ProcessTable, systemProcessTable } from "../src/os/proc.ts";
import { FakeChildHost } from "../src/testing/fake-child-host.ts";
import { FakeClock } from "../src/testing/clock.ts";

export const CHILD_FIXTURE = fileURLToPath(new URL("./fixtures/child.mjs", import.meta.url));

export interface SpawnOpts {
  ignoreTerm?: boolean;
  shells?: number;
  shellMode?: "fg" | "trap" | "leaderless";
}

export interface Spawned {
  res: SpawnResult;
  shells: ShellGroup[];
}

/** A signal that reached the OS (or the fake table); positive target = pid, negative = group. */
export interface SentSignal {
  sig: string;
  target: number;
}

export interface HostHarness {
  name: string;
  host: ChildHost;
  /** Leaderless groups can pass D70 (c) only where the OS reports a session id (not macOS `ps`). */
  reportsSid: boolean;
  sent: SentSignal[];
  spawn(opts?: SpawnOpts): Promise<Spawned>;
  /** Simulates a reboot: the boot id the host reads changes (`PP_BOOT_ID`, 04 §8.2). */
  setBootId(id: string): void;
  /** A live process that no child owns. */
  foreign(): Promise<number>;
  processAlive(pid: number): boolean;
  /** Wall ms "now" on the host's clock, for `lastSeenAt`. */
  now(): number;
}

function spec(runId: string, argv: string[], env: Record<string, string>): SpawnSpec {
  return {
    runId,
    role: "thread",
    threadId: "t1",
    threadType: "code",
    argv,
    cwd: process.cwd(),
    env,
    agentDir: "",
    sessionDir: "",
  };
}

let seq = 0;

export function localHarness(): HostHarness {
  let bootId = "boot-a";
  const sent: SentSignal[] = [];
  const procs: ProcessTable = {
    startResolutionMs: systemProcessTable.startResolutionMs,
    get: (pid) => systemProcessTable.get(pid),
    list: () => systemProcessTable.list(),
    kill(target, sig): KillResult {
      if (sig !== 0) sent.push({ sig, target });
      return systemProcessTable.kill(target, sig);
    },
  };
  const host = new LocalChildHost({ entry: CHILD_FIXTURE, clock: realClock, bootId: () => bootId, procs, pollMs: 25 });
  const cleanup: number[] = [];
  onTestFinished(() => {
    for (const g of cleanup) systemProcessTable.kill(-g, "SIGKILL");
  });
  return {
    name: "LocalChildHost",
    host,
    reportsSid: process.platform === "linux",
    sent,
    async spawn(o = {}) {
      const argv = [
        ...(o.ignoreTerm === true ? ["--ignore-term"] : []),
        "--shells",
        String(o.shells ?? 0),
        "--shell-mode",
        o.shellMode ?? "fg",
      ];
      const env = { PATH: process.env["PATH"] ?? "/usr/bin:/bin" };
      const res = await host.spawn(spec(`run${++seq}`, argv, env));
      cleanup.push(res.identity.pgid);
      const hello = await readHello(res);
      cleanup.push(...hello.shells);
      if (o.shellMode === "leaderless") {
        // Wait until each shell leader has exited and left its `sleep &` behind.
        for (const pgid of hello.shells) await until(() => systemProcessTable.get(pgid) === undefined);
      }
      const shells: ShellGroup[] = [];
      for (const pgid of hello.shells) {
        const g = o.shellMode === "leaderless" ? leaderlessGroup(pgid, bootId) : await host.describeGroup(pgid);
        if (g === null) throw new Error(`shell ${pgid} leads no group`);
        shells.push(g);
      }
      return { res, shells };
    },
    setBootId: (id) => (bootId = id),
    async foreign() {
      const { spawn } = await import("node:child_process");
      const c = spawn("sleep", ["1000"], { detached: true, stdio: "ignore" });
      c.unref();
      const pid = c.pid;
      if (pid === undefined) throw new Error("spawn failed");
      cleanup.push(pid);
      return pid;
    },
    processAlive: (pid) => {
      const p = systemProcessTable.get(pid);
      return p !== undefined && !p.zombie;
    },
    now: () => realClock.wallMs(),
  };
}

/** A leaderless shell group as the store would hold it: start time of a leader that has since exited. */
function leaderlessGroup(pgid: number, osBootId: string): ShellGroup {
  return { pgid, leaderPid: pgid, leaderStart: 1, osBootId };
}

export function fakeHarness(): HostHarness {
  const clock = new FakeClock();
  const host = new FakeChildHost(clock);
  host.bootId = "boot-a";
  const sent: SentSignal[] = [];
  return {
    name: "FakeChildHost",
    host,
    reportsSid: true,
    sent,
    async spawn(o = {}) {
      const runId = `run${++seq}`;
      const res = await host.spawn(spec(runId, [], {}));
      const ends = host.child(runId);
      ends.rpcIn.pipe(ends.rpcOut);
      if (o.ignoreTerm === true) host.ignoreTerm(res.identity.leaderPid);
      const shells: ShellGroup[] = [];
      for (let i = 0; i < (o.shells ?? 0); i++) {
        const g = host.addShell({ ignoresTerm: o.shellMode === "trap", members: 2 });
        if (o.shellMode === "leaderless") host.exit(g.leaderPid);
        shells.push(g);
      }
      clock.advance(1000);
      return { res, shells };
    },
    setBootId: (id) => (host.bootId = id),
    async foreign() {
      return host.foreign();
    },
    processAlive: (pid) => host.isProcessAlive(pid),
    now: () => clock.wallMs(),
  };
}

/** Signals the fake host delivered, in the harness's `SentSignal` shape. */
export function sentOf(h: HostHarness): SentSignal[] {
  if (h.host instanceof FakeChildHost) return h.host.signals.map((s) => ({ sig: s.sig, target: s.target }));
  return h.sent;
}

async function readHello(res: SpawnResult): Promise<{ pid: number; shells: number[]; env: Record<string, string> }> {
  let buf = "";
  for (;;) {
    const [chunk] = (await once(res.agent, "data")) as [Buffer];
    buf += chunk.toString("utf8");
    const nl = buf.indexOf("\n");
    if (nl >= 0) return JSON.parse(buf.slice(0, nl)) as { pid: number; shells: number[]; env: Record<string, string> };
  }
}

export { readHello };

export async function until(pred: () => boolean, timeoutMs = 5000): Promise<void> {
  const end = realClock.monotonicMs() + timeoutMs;
  while (!pred()) {
    if (realClock.monotonicMs() > end) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 10));
  }
}
