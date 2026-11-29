// S17 (plan §2.2, first test of M2-2): pgid identity under pid reuse and reboot. Pass: 0 kills of non-owned processes.
// The reboot is simulated with `PP_BOOT_ID` (04 §8.2); the reused pgid after the registered group emptied between two
// polls is a stubbed process table (D70); a real pid-reuse loop runs where pid_max is small enough.

import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it, onTestFinished } from "vitest";
import { realClock } from "../src/clock/index.ts";
import { LocalChildHost } from "../src/host/local.ts";
import type { ChildIdentity, ShellGroup } from "../src/host/types.ts";
import { osBootId, type ProcEntry, type ProcessTable, systemProcessTable } from "../src/os/proc.ts";
import { readTestHooks } from "../src/testing/hooks.ts";
import { CHILD_FIXTURE, readHello } from "./host-harness.ts";

/** A process table the test writes, with every kill recorded and none delivered. */
class StubTable implements ProcessTable {
  readonly startResolutionMs = 10;
  rows: ProcEntry[] = [];
  /** false: `ps` failed, the table cannot be enumerated. */
  enumerable = true;
  kills: { target: number; sig: NodeJS.Signals | 0 }[] = [];
  get(pid: number) {
    return this.rows.find((r) => r.pid === pid);
  }
  list(): ProcEntry[] | undefined {
    return this.enumerable ? this.rows : undefined;
  }
  kill(target: number, sig: NodeJS.Signals | 0) {
    if (sig !== 0) this.kills.push({ target, sig });
    const hit = target > 0 ? this.rows.some((r) => r.pid === target) : this.rows.some((r) => r.pgid === -target);
    return hit ? ("ok" as const) : ("esrch" as const);
  }
}

const row = (pid: number, pgid: number, sid: number, startMs: number): ProcEntry => ({
  pid,
  ppid: 1,
  pgid,
  sid,
  startMs,
  zombie: false,
  uid: 501,
});

describe("S17: identity under pid reuse and reboot", () => {
  it("PP_BOOT_ID simulates a reboot: a recorded child is not signalled and stays alive", async () => {
    const env: Record<string, string | undefined> = { PP_BOOT_ID: "boot-before" };
    const host = new LocalChildHost({
      entry: CHILD_FIXTURE,
      clock: realClock,
      bootId: () => readTestHooks(env).bootId ?? osBootId(),
      pollMs: 25,
    });
    const res = await host.spawn({
      runId: "r1",
      role: "coordinator",
      argv: ["--shells", "1"],
      cwd: process.cwd(),
      env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin" },
      agentDir: "",
      sessionDir: "",
    });
    const hello = await readHello(res);
    onTestFinished(() => {
      for (const g of [res.identity.pgid, ...hello.shells]) systemProcessTable.kill(-g, "SIGKILL");
    });
    const shell = await host.describeGroup(hello.shells[0] ?? 0);
    expect(res.identity.osBootId).toBe("boot-before");
    expect(shell?.osBootId).toBe("boot-before");

    env["PP_BOOT_ID"] = "boot-after"; // the reboot
    await host.killTree(res.identity, shell === null ? [] : [shell], { graceMs: 50 });
    expect(await host.reap(res.identity, [], { timeoutMs: 50 })).toMatchObject({ confirmed: false });
    expect(systemProcessTable.get(res.identity.leaderPid)).toBeDefined();
    expect(systemProcessTable.get(hello.shells[0] ?? 0)).toBeDefined();
    expect(await host.isAlive(res.identity)).toBe(false);
  });

  describe("D70: a leaderless group whose pgid was reused between two polls (stubbed enumeration)", () => {
    const pgid = 4242;
    const id: ChildIdentity = { pgid: 100, leaderPid: 100, leaderStart: 1000, osBootId: "b", containment: "pgid_only" };
    const registered: ShellGroup = { pgid, leaderPid: pgid, leaderStart: 5000, osBootId: "b", lastSeenAt: 20_000 };
    // The stub reports a sid, as Linux does; the macOS proof (c-mac) has its own suite (d70-macos.test.ts).
    const hostOn = (t: StubTable) =>
      new LocalChildHost({ entry: "", clock: realClock, bootId: () => "b", procs: t, platform: "linux" });

    it("all members started after the last poll: no signal, identity_mismatch (row → exited, pgid_reused)", async () => {
      const t = new StubTable();
      t.rows = [row(pgid, pgid, pgid, 25_000), row(4300, pgid, pgid, 25_100)];
      expect(await hostOn(t).signal(id, "SIGKILL", { kind: "shell", group: registered })).toBe("identity_mismatch");
      t.rows = [row(4300, pgid, pgid, 25_100)]; // the new leader already gone as well
      expect(await hostOn(t).signal(id, "SIGKILL", { kind: "shell", group: registered })).toBe("identity_mismatch");
      expect(t.kills).toEqual([]);
    });

    it("a member in another session (sid != pgid): no signal", async () => {
      const t = new StubTable();
      t.rows = [row(4300, pgid, 777, 10_000)];
      expect(await hostOn(t).signal(id, "SIGKILL", { kind: "shell", group: registered })).toBe("identity_mismatch");
      expect(t.kills).toEqual([]);
    });

    it("members cannot be enumerated, or no lastSeenAt (historical): unverifiable, no signal", async () => {
      const t = new StubTable();
      t.rows = [row(4300, pgid, pgid, 10_000)];
      const blind = new StubTable();
      blind.rows = t.rows;
      blind.enumerable = false;
      expect(await hostOn(blind).signal(id, "SIGKILL", { kind: "shell", group: registered })).toBe("unverifiable");
      const historical: ShellGroup = { pgid, leaderPid: pgid, leaderStart: 5000, osBootId: "b" };
      expect(await hostOn(t).signal(id, "SIGKILL", { kind: "shell", group: historical })).toBe("unverifiable");
      expect([...t.kills, ...blind.kills]).toEqual([]);
    });

    it("the registered group, still non-empty since the last poll: signalled", async () => {
      const t = new StubTable();
      t.rows = [row(4300, pgid, pgid, 10_000)];
      expect(await hostOn(t).signal(id, "SIGKILL", { kind: "shell", group: registered })).toBe("sent");
      expect(t.kills).toEqual([{ target: -pgid, sig: "SIGKILL" }]);
    });
  });

  // The plan's real reuse loop needs a small pid space: a Linux container with a low pid_max. On a default host the
  // loop would take minutes, so the test states why it skips.
  const pidMax = (() => {
    try {
      return Number(readFileSync("/proc/sys/kernel/pid_max", "utf8"));
    } catch {
      return Infinity;
    }
  })();
  it.skipIf(pidMax > 5000)(
    `a really reused pid is never signalled (needs pid_max <= 5000; here ${pidMax})`,
    { timeout: 120_000 },
    async () => {
      const host = new LocalChildHost({ entry: CHILD_FIXTURE, clock: realClock, bootId: osBootId, pollMs: 25 });
      const res = await host.spawn({
        runId: "r2",
        role: "coordinator",
        argv: [],
        cwd: process.cwd(),
        env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin" },
        agentDir: "",
        sessionDir: "",
      });
      const recorded = res.identity;
      await host.killTree(recorded, [], { graceMs: 1000 });
      await res.exited;
      let reused: number | undefined;
      for (let i = 0; i < pidMax * 2 && reused === undefined; i++) {
        const c = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
        c.unref();
        if (c.pid === recorded.leaderPid) reused = c.pid;
        else if (c.pid !== undefined) process.kill(c.pid, "SIGKILL");
      }
      if (reused === undefined) throw new Error("pid was not reused");
      onTestFinished(() => void systemProcessTable.kill(reused, "SIGKILL"));
      expect(await host.signal(recorded, "SIGKILL", { kind: "leader" })).toBe("identity_mismatch");
      expect(await host.signal(recorded, "SIGKILL", { kind: "group" })).toBe("identity_mismatch");
      expect(systemProcessTable.get(reused)).toBeDefined();
    },
  );
});
