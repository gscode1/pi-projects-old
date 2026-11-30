// M9-2 (T2, M9 acceptance): `pp watchdog check` against a REAL projectd that is SIGSTOPped. The check, not the service
// manager, kills and restarts it, so this runs the same way on Linux and macOS. Nothing here installs a unit or
// LaunchAgent: `pp init` runs the test build, whose service runner is inert, and the sandbox HOME is a temp dir.

import { existsSync, readFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it, onTestFinished } from "vitest";
import { FAUX_INIT, sandbox } from "./sandbox.ts";

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function boots(dir: string): { pid: number; clean: number }[] {
  const db = new Database(join(dir, "data", "pi-projects", "repo", "project.db"), { readonly: true });
  try {
    return db.prepare("SELECT pid, clean FROM daemon_boots ORDER BY id").all() as { pid: number; clean: number }[];
  } finally {
    db.close();
  }
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("pp watchdog check (real projectd)", () => {
  it("kills a SIGSTOPped projectd and starts a new one", { timeout: 90_000 }, async () => {
    const s = sandbox();
    const init = await s.pp(["init", "--no-watchdog", ...FAUX_INIT.slice(1)]);
    expect(init.code, init.stderr).toBe(0);
    appendFileSync(join(s.dir, "data", "pi-projects", "repo", "config.toml"), '\n[watchdog]\nhang_after = "2s"\n');
    expect((await s.pp(["daemon", "start"])).code).toBe(0);
    const first = boots(s.dir)[0]?.pid ?? 0;
    expect(first).toBeGreaterThan(0);
    onTestFinished(() => {
      for (const b of boots(s.dir)) {
        try {
          process.kill(b.pid, "SIGKILL");
        } catch {
          // already gone
        }
      }
    });

    // Healthy: the status answers and nothing is logged.
    const ok = await s.pp(["--json", "watchdog", "check"]);
    expect(ok.code, ok.stderr).toBe(0);
    expect(JSON.parse(ok.stdout)).toEqual({ ok: true, data: { kind: "healthy" } });
    const beat = join(s.dir, "data", "pi-projects", "repo", "heartbeat");
    expect(existsSync(beat)).toBe(true);

    process.kill(first, "SIGSTOP");
    await sleep(3_000); // past hang_after (2 s) with no tick
    const hung = await s.pp(["--json", "watchdog", "check", "--timeout", "1s", "--kill-after", "1s"]);
    expect(hung.code, `${hung.stdout}${hung.stderr}`).toBe(0);
    expect(JSON.parse(hung.stdout)).toMatchObject({ ok: true, data: { kind: "restarted", killed: true, pid: first } });

    expect(alive(first)).toBe(false);
    const rows = boots(s.dir);
    expect(rows).toHaveLength(2);
    expect(rows[1]?.pid).not.toBe(first);
    expect(JSON.parse((await s.pp(["--json", "daemon", "status"])).stdout)).toEqual({
      ok: true,
      data: { running: true },
    });
    const log = readFileSync(join(s.dir, "data", "pi-projects", "repo", "logs", "watchdog.jsonl"), "utf8");
    expect(log).toContain('"action":"kill"');
    expect(log).toContain('"action":"sigkill"'); // a stopped process ignores SIGTERM
  });

  it("restarts a projectd that was killed, and leaves a cleanly stopped one alone", { timeout: 90_000 }, async () => {
    const s = sandbox();
    expect((await s.pp(["init", "--no-watchdog", ...FAUX_INIT.slice(1)])).code).toBe(0);
    expect((await s.pp(["daemon", "start"])).code).toBe(0);
    const pid = boots(s.dir)[0]?.pid ?? 0;
    process.kill(pid, "SIGKILL");
    while (alive(pid)) await sleep(50);
    const r = await s.pp(["--json", "watchdog", "check"]);
    expect(JSON.parse(r.stdout)).toMatchObject({ ok: true, data: { kind: "restarted", killed: false } });
    expect(boots(s.dir)).toHaveLength(2);

    expect((await s.pp(["daemon", "stop"])).code).toBe(0);
    const idle = await s.pp(["--json", "watchdog", "check"]);
    expect(JSON.parse(idle.stdout)).toMatchObject({ ok: true, data: { kind: "idle" } });
    expect(boots(s.dir)).toHaveLength(2);
  });
});

describe("pp init installs the watchdog (inert service runner in the test build)", () => {
  it(
    "prints installed, writes the unit files under the sandbox HOME and `watchdog status` reports them",
    { timeout: 60_000 },
    async () => {
      const s = sandbox();
      const init = await s.pp(["init", ...FAUX_INIT.slice(1)]);
      expect(init.code, init.stderr).toBe(0);
      expect(init.stdout).toContain("watchdog: installed");
      expect(init.stdout).not.toContain("watchdog: not installed");
      const dir =
        process.platform === "darwin"
          ? join(s.env["HOME"] ?? "", "Library", "LaunchAgents")
          : join(s.env["XDG_CONFIG_HOME"] ?? "", "systemd", "user");
      expect(existsSync(dir)).toBe(true);
      const st = JSON.parse((await s.pp(["--json", "watchdog", "status"])).stdout) as { data: { installed: boolean } };
      expect(st.data.installed).toBe(true);
      const un = await s.pp(["watchdog", "uninstall", "--all"]);
      expect(un.code, un.stderr).toBe(0);
      expect(JSON.parse((await s.pp(["--json", "watchdog", "status"])).stdout)).toMatchObject({
        data: { installed: false },
      });
    },
  );
});
