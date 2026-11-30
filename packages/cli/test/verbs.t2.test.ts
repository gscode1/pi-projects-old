// M6-6 (T2): the verbs against the test-build `pp` and a real projectd process: the wiring in `main.ts` (the methods
// exist in the daemon, `config set` reaches the config every component reads), `pp daemon restart`, and the read-only
// fallbacks with the daemon down. No model call: the coordinator never gets a message.

import { join } from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { FAUX_INIT, git, sandbox } from "./sandbox.ts";

describe("pp verbs end to end", () => {
  it("threads, config, logs, trace, daemon restart and the error paths", { timeout: 90_000 }, async () => {
    const s = sandbox();
    await git(s.repo, "init", "-q");
    const init = await s.pp(["--json", ...FAUX_INIT]);
    expect(init.code, init.stderr).toBe(0);

    // Down: the read-only verbs answer from the files; nothing starts projectd.
    const idle = await s.pp(["--json", "threads"]);
    expect(JSON.parse(idle.stdout)).toEqual({ ok: true, data: { threads: [] } });
    expect((await s.pp(["daemon", "status"])).stdout).toMatch(/not running/);

    // The first writer starts projectd on demand.
    const set = await s.pp(["--json", "config", "set", "threads.max_running", "3"]);
    expect(set.code, set.stderr).toBe(0);
    expect(JSON.parse(set.stdout)).toEqual({
      ok: true,
      data: { key: "threads.max_running", revision: 1, reload: "live" },
    });
    expect((await s.pp(["config", "get", "threads.max_running"])).stdout).toBe("3\n");
    expect((await s.pp(["config", "reload"])).stdout).toBe("config reloaded; nothing changed\n");

    const logs = await s.pp(["logs", "--level", "info"]);
    expect(logs.code, logs.stderr).toBe(0);
    expect(logs.stdout).toContain("opsock.listening");
    const trace = await s.pp(["trace", "export"]);
    expect(trace.code, trace.stderr).toBe(0);
    const names = trace.stdout
      .trimEnd()
      .split("\n")
      .map((l) => (JSON.parse(l) as { name: string }).name);
    expect(names.length).toBeGreaterThan(0);
    expect(names.some((n) => n.startsWith("audit."))).toBe(true);

    // Errors reach the exit codes of 04 §5.
    expect((await s.pp(["thread", "show", "t1"])).code).toBe(4);
    expect((await s.pp(["op", "resolve", "0".repeat(26), "--done"])).code).toBe(4);
    expect((await s.pp(["run", "forget", "r9", "--reason", "x", "--yes"])).code).toBe(4);
    // The dry run finds the problem before any question is asked.
    expect((await s.pp(["run", "forget", "r9", "--reason", "x"])).code).toBe(4);
    expect((await s.pp(["deliver", "t1", "--yes"])).code).toBe(6);

    // Restart: a clean stop and a fresh start; the setting survived in the store.
    const restart = await s.pp(["daemon", "restart"]);
    expect(restart.code, restart.stderr).toBe(0);
    expect(restart.stdout).toBe("projectd restarted for repo\n");
    expect((await s.pp(["daemon", "status"])).stdout).toMatch(/ running /);
    expect((await s.pp(["config", "get", "threads.max_running"])).stdout).toBe("3\n");
    expect((await s.pp(["--json", "config", "show", "--source"])).stdout).toContain('"source":"settings"');
    await s.pp(["daemon", "stop"]);
    expect((await s.pp(["daemon", "restart"])).stdout).toBe("projectd started for repo\n");
    expect((await s.pp(["daemon", "stop"])).code).toBe(0);

    const db = new Database(join(s.env["XDG_DATA_HOME"] ?? "", "pi-projects", "repo", "project.db"), {
      readonly: true,
    });
    try {
      expect(db.prepare("SELECT clean FROM daemon_boots ORDER BY id").all()).toEqual([
        { clean: 1 },
        { clean: 1 },
        { clean: 1 },
      ]);
      expect(db.prepare("SELECT action FROM audit WHERE action = 'config_set'").all()).toHaveLength(1);
    } finally {
      db.close();
    }
  });
});
