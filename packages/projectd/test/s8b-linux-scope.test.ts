// S8b (plan §2.2, first test of M2-3): `systemd-run --user --scope` around the spawn keeps the node pid, keeps fd 3
// usable, holds a `setsid` escapee in the scope, and the scope kill takes it down. Linux with a systemd user manager
// only; elsewhere the test is skipped with the reason.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { realClock } from "../src/clock/index.ts";
import { cgroupOf, probeUserScope, scopeUnit, wrapInScope } from "../src/host/linux-scope.ts";
import { LocalChildHost } from "../src/host/local.ts";
import { commandOf, systemProcessTable } from "../src/os/proc.ts";
import { tempDir } from "./helpers.ts";
import { CHILD_FIXTURE, readHello, until } from "./host-harness.ts";

const probe = await probeUserScope(process.env);
const RUNS = 5;

describe("linux-scope helpers", () => {
  it("unit names use the run token's random tail, so runs started together do not collide", () => {
    expect(scopeUnit("p1", "01JDX3K5T0AAAAAAAAAAAAAAAB")).toBe("pp-p1-aaaaaaab.scope");
    expect(scopeUnit("p1", "01JDX3K5T0AAAAAAAAAAAAAAAB")).not.toBe(scopeUnit("p1", "01JDX3K5T0AAAAAAAAAAAAAAAC"));
  });

  it("the wrapper execs node in place and drops the bus variables before it", () => {
    const w = wrapInScope("pp-p1-x.scope", "/usr/bin/node", ["/pi/cli.js", "--mode", "rpc"]);
    expect(w.file).toBe("systemd-run");
    expect(w.args).toEqual([
      "--user",
      "--scope",
      "--collect",
      "--quiet",
      "--unit=pp-p1-x.scope",
      "-p",
      "KillMode=control-group",
      "--",
      "env",
      "-u",
      "XDG_RUNTIME_DIR",
      "-u",
      "DBUS_SESSION_BUS_ADDRESS",
      "/usr/bin/node",
      "/pi/cli.js",
      "--mode",
      "rpc",
    ]);
  });
});

describe("S8b: cgroup scope containment (03 §4.3)", () => {
  it.skipIf(!probe.available)(
    `pid kept, fd 3 usable, setsid escapee contained and killed (scope: ${probe.reason ?? "available"})`,
    { timeout: 60_000 },
    async () => {
      for (let run = 0; run < RUNS; run++) {
        const dir = tempDir();
        const host = new LocalChildHost({
          entry: CHILD_FIXTURE,
          clock: realClock,
          scope: { projectId: "s8b", env: process.env },
          pollMs: 25,
        });
        const escapeeFile = join(dir, "escapee");
        const res = await host.spawn({
          runId: `01S8BRUN000000000000000${run}X${run}`,
          role: "thread",
          threadId: "t1",
          threadType: "code",
          argv: ["--shells", "1", "--shell-mode", "setsid", "--escapee-file", escapeeFile],
          cwd: dir,
          env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: dir },
          agentDir: dir,
          sessionDir: dir,
        });
        const id = res.identity;
        onTestFinished(() => {
          systemProcessTable.kill(-id.pgid, "SIGKILL");
        });
        expect(id.containment).toBe("scope");
        const unit = id.scope ?? "";

        // fd 3 survived systemd-run and env: the fixture's hello arrives on the agent stream.
        const hello = await readHello(res);
        // The pid is the node pid: systemd-run and env exec in place.
        expect(hello.pid).toBe(id.leaderPid);
        expect(commandOf(id.leaderPid)).toContain(CHILD_FIXTURE);
        expect(systemProcessTable.get(id.leaderPid)?.pgid).toBe(id.leaderPid);
        // The bus variables did not reach the child.
        expect(Object.keys(hello.env).filter((k) => /XDG_RUNTIME_DIR|DBUS/.test(k))).toEqual([]);

        // The escapee: a process in the scope that left both recorded groups and leads its own session. Polled,
        // because `$!` is known before the background job has run setsid(2).
        const shellPgid = hello.shells[0] ?? 0;
        let escapee = 0;
        await until(() => {
          const hit = (systemProcessTable.list() ?? []).find(
            (p) =>
              !p.zombie &&
              p.pgid !== id.pgid &&
              p.pgid !== shellPgid &&
              p.sid === p.pid &&
              (cgroupOf(p.pid) ?? "").endsWith(`/${unit}`),
          );
          escapee = hit?.pid ?? 0;
          return hit !== undefined;
        });
        onTestFinished(() => {
          systemProcessTable.kill(escapee, "SIGKILL");
          systemProcessTable.kill(-shellPgid, "SIGKILL");
        });
        // The fixture's shell writes `$!` only after the fork, and the escapee can call setsid(2) before the shell runs
        // again, so the poll above may find it while the file is still empty (#76). Wait for the whole line; it must
        // name the very process the poll found.
        await until(() => readFileOr(escapeeFile).endsWith("\n"));
        expect(Number(readFileOr(escapeeFile).trim())).toBe(escapee);
        for (const pid of [id.leaderPid, shellPgid, escapee]) expect(cgroupOf(pid)).toMatch(new RegExp(`/${unit}$`));

        const shell = await host.describeGroup(shellPgid);
        await host.killTree(id, shell === null ? [] : [shell], { graceMs: 500 });
        expect(await host.reap(id, shell === null ? [] : [shell], { timeoutMs: 5000 })).toMatchObject({
          confirmed: true,
        });
        await until(
          () => systemProcessTable.get(escapee) === undefined || systemProcessTable.get(escapee)?.zombie === true,
        );
      }
    },
  );

  // CI's Linux job starts a user manager (ci.yml), so there S8b must run, not skip.
  it.runIf(process.platform === "linux" && process.env["CI"] === "true")("CI Linux has a user manager", () => {
    expect(probe).toEqual({ available: true });
  });

  it.skipIf(process.platform === "linux")("off Linux the probe reports why there is no scope", async () => {
    expect(probe).toEqual({ available: false, reason: "not Linux" });
  });
});

function readFileOr(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}
