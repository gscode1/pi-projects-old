// M1-4 / M1-6: the `projectd` CLI (04 §5) and startup steps 1-3 (02 §4), run as a process from the test bundle.

import Database from "better-sqlite3";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runProjectd, startDaemon, testEnvironment, VALID_CONFIG } from "./helpers.ts";

const defaultsFixture = JSON.parse(
  readFileSync(new URL("./fixtures/config-defaults.json", import.meta.url), "utf8"),
) as Record<string, unknown>;

describe("projectd CLI (04 §5)", () => {
  it("--print-defaults equals the 04 §6 defaults snapshot", () => {
    const t = testEnvironment();
    const r = runProjectd(["--print-defaults"], t.env);
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual(defaultsFixture);
  });

  it("--build-info reports the test build", () => {
    const r = runProjectd(["--build-info"], testEnvironment().env);
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({
      build: "test",
      test_hooks: true,
      pkg_version: "0.0.0",
      pi_version: "1.7.0",
    });
  });

  it("unknown flags, a missing project and an unknown project exit 78", () => {
    const t = testEnvironment();
    expect(runProjectd(["--frobnicate"], t.env).status).toBe(78);
    expect(runProjectd([], t.env).status).toBe(78);
    const r = runProjectd(["--project", "nope"], t.env);
    expect(r.status).toBe(78);
    expect(r.stderr).toContain("unknown project nope");
  });

  it("invalid config exits 78 naming file, key and reason", () => {
    const t = testEnvironment({ config: `${VALID_CONFIG}\n[threads]\nmax_runing = 3\n` });
    const r = runProjectd(["--project", t.projectId], t.env);
    expect(r.status).toBe(78);
    expect(r.stderr).toContain(
      `${join(t.stateDir, "config.toml")}: threads.max_runing: unknown key; did you mean threads.max_running?`,
    );

    writeFileSync(join(t.stateDir, "config.toml"), `${VALID_CONFIG}\n[limits.code]\nidle_base = "ten minutes"\n`);
    const bad = runProjectd(["--project", t.projectId], t.env);
    expect(bad.status).toBe(78);
    expect(bad.stderr).toContain("limits.code.idle_base");

    // The global file is read too, and a later layer does not hide an invalid earlier one.
    writeFileSync(join(t.stateDir, "config.toml"), VALID_CONFIG);
    const global = join(t.env.XDG_CONFIG_HOME, "pi-projects");
    mkdirSync(global, { recursive: true });
    writeFileSync(join(global, "config.toml"), "[log]\nlevel = 7\n");
    const g = runProjectd(["--project", t.projectId], t.env);
    expect(g.status).toBe(78);
    expect(g.stderr).toContain(`${join(global, "config.toml")}: log.level:`);
  });

  it("a thread cap above the project cap is rejected at start (D275: only when both are numbers)", () => {
    const t = testEnvironment({
      config: `[models.default]\ncoordinator = "a/b"\nreadonly = "a/b"\ncode = "a/b"\n[cost]\nproject_cap = 1\nthread_cap = 2\n`,
    });
    const r = runProjectd(["--project", t.projectId], t.env);
    expect(r.status).toBe(78);
    expect(r.stderr).toContain("cost.thread_cap: must not exceed cost.project_cap");
  });

  it("a removed key starts projectd with one warning that names the decision, never exit 78 (D281)", async () => {
    const t = testEnvironment({ config: `${VALID_CONFIG}\n[bash]\ndefault_timeout = "10m"\n` });
    const d = await startDaemon(t);
    d.child.kill("SIGTERM");
    expect(await d.exited).toBe(0);
    const warns = d
      .stderr()
      .split("\n")
      .filter((l) => l.includes('"config.removed_key"'));
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain("bash.default_timeout");
    expect(warns[0]).toContain("D278");
  });

  it("a store from a newer projectd exits 78 (downgrade refused)", async () => {
    const t = testEnvironment();
    const d = await startDaemon(t);
    d.child.kill("SIGTERM");
    expect(await d.exited).toBe(0);
    const db = new Database(t.projectDb);
    db.pragma("user_version = 99");
    db.close();
    const r = runProjectd(["--project", t.projectId], t.env);
    expect(r.status).toBe(78);
    expect(r.stderr).toContain("newer than this projectd");
  });

  it("startup steps 1-3: boot row with versions, clean stop on SIGTERM, crash start after kill -9", async () => {
    const t = testEnvironment();
    const first = await startDaemon(t, { PP_BOOT_ID: "boot-a" });
    first.child.kill("SIGKILL");
    await first.exited;
    const second = await startDaemon(t, { PP_BOOT_ID: "boot-b" });
    second.child.kill("SIGTERM");
    expect(await second.exited).toBe(0);

    const db = new Database(t.projectDb, { readonly: true });
    const boots = db
      .prepare("SELECT pid, os_boot_id, pkg_version, clean, ended_at FROM daemon_boots ORDER BY id")
      .all();
    const meta = db.prepare("SELECT k, v FROM meta ORDER BY k").all();
    const audit = db.prepare("SELECT action, detail FROM audit ORDER BY id").all() as {
      action: string;
      detail: string;
    }[];
    db.close();

    expect(boots).toMatchObject([
      { pid: first.child.pid, os_boot_id: "boot-a", pkg_version: "0.0.0", clean: 0, ended_at: null },
      { pid: second.child.pid, os_boot_id: "boot-b", clean: 1 },
    ]);
    expect(meta).toEqual([
      { k: "pi_version", v: "1.7.0" },
      { k: "pkg_version", v: "0.0.0" },
    ]);
    expect(audit.map((a) => a.action)).toEqual(["daemon_start", "daemon_start"]);
    expect(JSON.parse(audit[1]?.detail ?? "{}")).toMatchObject({ crash_start: true, crash_starts_in_window: 1 });

    const log = readFileSync(join(t.stateDir, "logs", "projectd.jsonl"), "utf8")
      .trim()
      .split("\n");
    // Step 11's `opsock.listening` may or may not precede the kill -9 of the first daemon; steps 1-3 are checked here.
    const msgs = log
      .map((l) => (JSON.parse(l) as { msg: string }).msg)
      .filter((m) => !m.startsWith("opsock.") && !m.startsWith("coordinator.") && m !== "recovered");
    expect(msgs).toEqual(["started", "started", "stopping"]);
  });
});
