// M9-2 (T1): the unit files, the install flow behind a fake service runner, and `runCheck`'s decisions over fake
// deps. Nothing here starts a process or reaches launchctl/systemctl; every file goes to a temp dir (04 §7.4, D50).

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { makeWatchdog } from "../src/commands/watchdog.ts";
import type { Ctx } from "../src/context.ts";
import { type BootRow, type CheckDeps, type Probe, runCheck } from "../src/watchdog/check.ts";
import {
  installWatchdog,
  type InstallEnv,
  type RunResult,
  type ServiceRunner,
  uninstallWatchdog,
} from "../src/watchdog/service.ts";
import { launchdDaemonPlist, launchdWatchdogPlist, systemdFiles, type UnitInput } from "../src/watchdog/units.ts";

function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pp-wd-")));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const input: UnitInput = {
  projectId: "my-proj",
  node: "/opt/node 22/bin/node",
  projectdJs: "/pkg/dist/projectd.js",
  ppJs: "/pkg/dist/pp.js",
  intervalMs: 60_000,
  env: { PATH: "/usr/bin:/bin", XDG_DATA_HOME: "/data" },
  logFile: join(tmpdir(), "pp-wd-logs", "launchd.log"),
};

class FakeRunner implements ServiceRunner {
  readonly calls: string[] = [];
  failOn: string | undefined;
  run(cmd: string, args: readonly string[]): Promise<RunResult> {
    const line = [cmd, ...args].join(" ");
    this.calls.push(line);
    const code = this.failOn !== undefined && line.includes(this.failOn) ? 1 : 0;
    return Promise.resolve({ code, stdout: "", stderr: code === 0 ? "" : "boom" });
  }
}

describe("unit files (04 §7.4)", () => {
  const sd = systemdFiles(input);

  it("pp@.service is Type=simple with the restart policy of 04 §7.4 and no notify path", () => {
    const u = sd["pp@.service"] ?? "";
    for (const line of [
      "Type=simple",
      "Restart=on-failure",
      "RestartSec=5",
      "RestartPreventExitStatus=75 78",
      "StartLimitIntervalSec=600",
      "StartLimitBurst=5",
      "TimeoutStopSec=90",
      "KillMode=mixed",
    ]) {
      expect(u).toContain(line);
    }
    expect(u).toContain('ExecStart="/opt/node 22/bin/node" "/pkg/dist/projectd.js" --project %i');
    expect(u).toContain('Environment="PATH=/usr/bin:/bin" "XDG_DATA_HOME=/data"');
    for (const all of Object.values(sd)) expect(all).not.toMatch(/notify|WatchdogSec|NotifyAccess/i);
  });

  it("the timer repeats every watchdog.interval and the oneshot runs `pp watchdog check`", () => {
    const t = sd["pp-watchdog@.timer"] ?? "";
    expect(t).toContain("OnUnitActiveSec=60s");
    expect(t).toContain("OnActiveSec=60s");
    expect(sd["pp-watchdog@.service"]).toContain('"/pkg/dist/pp.js" watchdog check --project %i');
    expect(sd["pp-watchdog@.service"]).toContain("Type=oneshot");
  });

  it("escapes % in paths for systemd", () => {
    const u = systemdFiles({ ...input, node: "/n/100%/node" })["pp@.service"] ?? "";
    expect(u).toContain("/n/100%%/node");
  });

  it("LaunchAgent plists: KeepAlive on unsuccessful exit, ThrottleInterval 10, StartInterval for the check", () => {
    const d = launchdDaemonPlist(input);
    expect(d).toContain("<string>com.pi-projects.pp.my-proj</string>");
    expect(d).toMatch(/<key>SuccessfulExit<\/key>\s*<false\/>/);
    expect(d).toMatch(/<key>ThrottleInterval<\/key>\s*<integer>10<\/integer>/);
    expect(d).toContain("<string>/pkg/dist/projectd.js</string>");
    const w = launchdWatchdogPlist(input);
    expect(w).toContain("<string>com.pi-projects.pp.watchdog.my-proj</string>");
    expect(w).toMatch(/<key>StartInterval<\/key>\s*<integer>60<\/integer>/);
    expect(w).toMatch(
      /<string>watchdog<\/string>\s*<string>check<\/string>\s*<string>--project<\/string>\s*<string>my-proj<\/string>/,
    );
  });

  it("plist values are XML-escaped", () => {
    expect(launchdDaemonPlist({ ...input, node: "/a&b/<node>" })).toContain("/a&amp;b/&lt;node&gt;");
  });
});

describe("install and uninstall behind a fake runner", () => {
  const env = (platform: "linux" | "darwin", dir: string, runner: ServiceRunner, enable = true): InstallEnv => ({
    platform,
    dir,
    uid: 501,
    runner,
    enable,
  });

  it("Linux: writes three files, reloads and enables the instance", async () => {
    const dir = join(tempDir(), "systemd", "user");
    const r = new FakeRunner();
    const out = await installWatchdog(env("linux", dir, r), input);
    expect(readdirSync(dir).sort()).toEqual(["pp-watchdog@.service", "pp-watchdog@.timer", "pp@.service"]);
    expect(out.enabled).toBe(true);
    expect(r.calls).toEqual([
      "systemctl --user daemon-reload",
      "systemctl --user enable --now pp@my-proj.service pp-watchdog@my-proj.timer",
    ]);
  });

  it("macOS: writes both plists and bootstraps each into gui/<uid>", async () => {
    const dir = join(tempDir(), "LaunchAgents");
    const r = new FakeRunner();
    await installWatchdog(env("darwin", dir, r), input);
    expect(readdirSync(dir).sort()).toEqual([
      "com.pi-projects.pp.my-proj.plist",
      "com.pi-projects.pp.watchdog.my-proj.plist",
    ]);
    expect(r.calls.filter((c) => c.startsWith("launchctl bootstrap"))).toEqual([
      `launchctl bootstrap gui/501 ${join(dir, "com.pi-projects.pp.my-proj.plist")}`,
      `launchctl bootstrap gui/501 ${join(dir, "com.pi-projects.pp.watchdog.my-proj.plist")}`,
    ]);
  });

  it("--no-enable writes the files and calls nothing", async () => {
    const dir = join(tempDir(), "u");
    const r = new FakeRunner();
    const out = await installWatchdog(env("linux", dir, r, false), input);
    expect(r.calls).toEqual([]);
    expect(out.enabled).toBe(false);
    expect(existsSync(join(dir, "pp@.service"))).toBe(true);
  });

  it("a failing systemctl is an error that names the command", async () => {
    const r = new FakeRunner();
    r.failOn = "enable";
    await expect(installWatchdog(env("linux", join(tempDir(), "u"), r), input)).rejects.toThrow(
      /systemctl.*enable.*boom/,
    );
  });

  it("uninstall removes this project's plists and boots them out; --all also removes the Linux templates", async () => {
    const root = tempDir();
    const mac = join(root, "mac");
    const r = new FakeRunner();
    await installWatchdog(env("darwin", mac, r), input);
    r.calls.length = 0;
    const out = await uninstallWatchdog(env("darwin", mac, r), { projectIds: ["my-proj"], templates: false });
    expect(out.removed).toHaveLength(2);
    expect(readdirSync(mac)).toEqual([]);
    expect(r.calls).toEqual([
      "launchctl bootout gui/501/com.pi-projects.pp.watchdog.my-proj",
      "launchctl bootout gui/501/com.pi-projects.pp.my-proj",
    ]);

    const lin = join(root, "lin");
    await installWatchdog(env("linux", lin, r), input);
    r.calls.length = 0;
    await uninstallWatchdog(env("linux", lin, r), { projectIds: ["my-proj"], templates: true });
    expect(readdirSync(lin)).toEqual([]);
    expect(r.calls[0]).toBe("systemctl --user disable --now pp-watchdog@my-proj.timer pp@my-proj.service");
  });
});

describe("pp watchdog verb with an injected runner", () => {
  it("install --no-enable then status, without touching a service manager", async () => {
    const home = tempDir();
    mkdirSync(join(home, "data"), { recursive: true });
    const r = new FakeRunner();
    const verb = makeWatchdog(r);
    const out: string[] = [];
    const ctx = {
      env: { HOME: home, XDG_DATA_HOME: join(home, "data"), XDG_CONFIG_HOME: join(home, "config") },
      cwd: home,
      json: true,
      noStart: true,
      quiet: true,
      color: false,
      out: (t: string) => out.push(t),
      err: () => undefined,
      warn: () => undefined,
      confirm: () => Promise.resolve(false),
    } satisfies Ctx;
    // No project is registered: the verb refuses before it writes or runs anything.
    await expect(verb.run(ctx, ["install", "--no-enable"])).rejects.toThrow(/not in a project/);
    await expect(verb.run(ctx, ["bogus"])).rejects.toThrow(/usage/);
    expect(r.calls).toEqual([]);
  });
});

describe("runCheck decisions", () => {
  const BOOT: BootRow = { pid: 4242, pidStart: 1_000_000, startedAt: 1_000_000, endedAt: null, clean: false };
  const opts = { hangAfterMs: 180_000, probeTimeoutMs: 10_000, termGraceMs: 30_000 };

  function fake(o: {
    probe: Probe;
    boot?: BootRow | undefined;
    now?: number;
    beat?: number | undefined;
    /** Process table: pid -> start ms; a function lets a test model SIGTERM/SIGKILL. */
    procs?: Map<number, number>;
    dieOn?: "SIGTERM" | "SIGKILL";
  }): { deps: CheckDeps; events: string[]; clock: { t: number } } {
    const events: string[] = [];
    const clock = { t: o.now ?? 2_000_000 };
    const procs = o.procs ?? new Map([[4242, 1_000_000]]);
    const deps: CheckDeps = {
      now: () => clock.t,
      probe: () => Promise.resolve(o.probe),
      heartbeatMs: () => o.beat,
      newestBoot: () => ("boot" in o ? o.boot : BOOT),
      pidStart: (pid) => procs.get(pid),
      signal: (pid, sig) => {
        events.push(`${sig} ${pid}`);
        if (o.dieOn === sig) procs.delete(pid);
      },
      sleep: (ms) => {
        clock.t += ms;
        return Promise.resolve();
      },
      start: () => {
        events.push("start");
        return Promise.resolve();
      },
      log: (e) => events.push(`log:${e.action}`),
    };
    return { deps, events, clock };
  }

  it("an answering projectd is healthy and nothing else runs", async () => {
    const f = fake({ probe: "answered" });
    expect(await runCheck(f.deps, opts)).toEqual({ kind: "healthy" });
    expect(f.events).toEqual([]);
  });

  it("never started, or stopped cleanly: left alone", async () => {
    expect((await runCheck(fake({ probe: "unavailable", boot: undefined }).deps, opts)).kind).toBe("idle");
    const clean = fake({ probe: "unavailable", boot: { ...BOOT, clean: true, endedAt: 1_500_000 } });
    expect((await runCheck(clean.deps, opts)).kind).toBe("idle");
    expect(clean.events).toEqual([]);
  });

  it("an unclean boot whose pid is gone is started again, with no signal", async () => {
    const f = fake({ probe: "unavailable", procs: new Map() });
    expect(await runCheck(f.deps, opts)).toMatchObject({ kind: "restarted", killed: false });
    expect(f.events).toEqual(["log:restart", "start"]);
  });

  it("a reused pid (other start time) is not killed", async () => {
    const f = fake({ probe: "silent", procs: new Map([[4242, 5_000_000]]), beat: 0 });
    expect(await runCheck(f.deps, opts)).toMatchObject({ kind: "restarted", killed: false });
    expect(f.events.some((e) => e.startsWith("SIG"))).toBe(false);
  });

  it("silent but beating within hang_after: not hung", async () => {
    const f = fake({ probe: "silent", beat: 2_000_000 - 60_000 });
    expect((await runCheck(f.deps, opts)).kind).toBe("idle");
    expect(f.events).toEqual([]);
  });

  it("silent and stale: SIGTERM, then start when it exits", async () => {
    const f = fake({ probe: "silent", beat: 1_000_000, dieOn: "SIGTERM" });
    expect(await runCheck(f.deps, opts)).toMatchObject({ kind: "restarted", killed: true });
    expect(f.events).toEqual(["log:kill", "SIGTERM 4242", "log:restart", "start"]);
  });

  it("a process that ignores SIGTERM (stopped) gets SIGKILL after the grace", async () => {
    const f = fake({ probe: "silent", beat: 1_000_000, dieOn: "SIGKILL" });
    const out = await runCheck(f.deps, opts);
    expect(out).toMatchObject({ kind: "restarted", killed: true });
    expect(f.events).toEqual(["log:kill", "SIGTERM 4242", "log:sigkill", "SIGKILL 4242", "log:restart", "start"]);
    expect(f.clock.t - 2_000_000).toBeGreaterThanOrEqual(opts.termGraceMs);
  });

  it("a missing heartbeat falls back to the boot time", async () => {
    const young = fake({ probe: "silent", beat: undefined, now: 1_060_000 });
    expect((await runCheck(young.deps, opts)).kind).toBe("idle");
    const old = fake({ probe: "silent", beat: undefined, now: 1_300_000, dieOn: "SIGTERM" });
    expect((await runCheck(old.deps, opts)).kind).toBe("restarted");
  });
});

describe("no systemd-notify path anywhere in the code (D50)", () => {
  it("source files never mention notify sockets or WatchdogSec", () => {
    const root = join(import.meta.dirname, "..", "..");
    const hits: string[] = [];
    const walk = (dir: string): void => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (e.name === "node_modules" || e.name === "test") continue;
        const p = join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (
          /\.(ts|mjs)$/.test(e.name) &&
          /systemd-notify|sd_notify|NOTIFY_SOCKET|WatchdogSec|Type=notify/.test(readFileSync(p, "utf8"))
        ) {
          hits.push(p);
        }
      }
    };
    for (const pkg of readdirSync(root)) if (existsSync(join(root, pkg, "src"))) walk(join(root, pkg, "src"));
    expect(hits).toEqual([]);
  });
});
