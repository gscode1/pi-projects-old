// M3-11 (T2): the test-build `pp` end to end. `pp init` in a temp git repo, `pp send` starts projectd on demand and a
// real pi coordinator over pp-faux replies, `pp inbox` shows the reply, `pp status` shows the coordinator idle and
// `pp daemon stop` stops projectd cleanly. `pp init` runs the bundled pi's `pi auth check` against a temp agent dir,
// never the operator's ~/.pi.

import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { terminal } from "@pp/faux/script";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { FAUX_INIT, git, type Ran, sandbox } from "./sandbox.ts";

describe("pp end to end", () => {
  it("init → send → inbox shows the reply → status idle → daemon stop", { timeout: 60_000 }, async () => {
    const s = sandbox();
    await git(s.repo, "init", "-q");
    writeFileSync(
      join(s.fauxDir, "coordinator.json"),
      JSON.stringify({
        steps: [
          terminal("reply", { event_ids: "$delivered", text: "hello operator", kind: "info" }, "r0"),
          terminal("reply", { event_ids: "$delivered", text: "second answer", kind: "info" }, "r1"),
        ],
      }),
    );

    const init = await s.pp(["--json", ...FAUX_INIT]);
    expect(init.code, init.stderr).toBe(0);
    const reg = (JSON.parse(init.stdout) as { data: { project_id: string; vcs: string; config: string } }).data;
    expect(reg).toMatchObject({ project_id: "repo", vcs: "git" });
    expect(init.stderr).not.toContain("not a git repository");
    expect(init.stderr).toContain("threat model");
    expect(init.stderr).toContain("no irreversible gate");
    const stateDir = dirname(reg.config);
    expect(readFileSync(join(stateDir, "instructions.md"), "utf8")).toContain("# Project instructions");
    expect(statSync(join(stateDir, "instructions.md")).mode & 0o777).toBe(0o600);
    expect(readFileSync(reg.config, "utf8")).toMatch(/\[channels\.ntfy\]\nenabled = false\ntopic = "[0-9a-f]{32}"/);
    expect(readFileSync(reg.config, "utf8")).toContain('coordinator = "pp-faux/faux-1"');

    expect((await s.pp(["status"])).stdout).toMatch(/projectd +not running\ncoordinator +down/);
    const sent = await s.pp(["send", "hello"]);
    expect(sent.code, sent.stderr).toBe(0);
    expect(sent.stdout).toMatch(/^sent [0-9A-Z]{26}\n$/);

    let inbox: Ran = { code: null, stdout: "", stderr: "" };
    for (let i = 0; i < 100 && !inbox.stdout.includes("hello operator"); i++) {
      inbox = await s.pp(["inbox"]);
      expect(inbox.code, inbox.stderr).toBe(0);
      if (!inbox.stdout.includes("hello operator")) await new Promise((r) => setTimeout(r, 100));
    }
    expect(inbox.stdout).toMatch(/coordinator: hello operator/);
    expect((await s.pp(["inbox"])).stdout).toBe("no new posts\n");

    // `--wait` blocks until the post that acks this message; it reads without marking, so `inbox` still has it.
    const waited = await s.pp(["send", "again", "--wait", "30s"]);
    expect(waited.code, waited.stderr).toBe(0);
    expect(waited.stdout).toMatch(/coordinator: second answer/);
    expect((await s.pp(["inbox", "--no-mark"])).stdout).toMatch(/second answer/);
    expect((await s.pp(["--json", "status", "--unseen"])).stdout).toBe('{"ok":true,"data":{"unseen":1}}\n');

    let status = await s.pp(["status"]);
    for (let i = 0; i < 40 && !/coordinator +idle/.test(status.stdout); i++) {
      await new Promise((r) => setTimeout(r, 50));
      status = await s.pp(["status"]);
    }
    expect(status.stdout).toMatch(/projectd +running\ncoordinator +idle/);

    const stop = await s.pp(["daemon", "stop"]);
    expect(stop.code, stop.stderr).toBe(0);
    expect((await s.pp(["daemon", "status"])).stdout).toMatch(/not running/);
    expect((await s.pp(["--no-start", "inbox"])).code).toBe(3);
    // The read-only fallback: with projectd down, `status` still answers from `project.db` and starts nothing.
    const after = await s.pp(["--json", "status"]);
    expect(after.code, after.stderr).toBe(0);
    expect(JSON.parse(after.stdout)).toMatchObject({ ok: true, data: { running: false, unseen: 1 } });
    expect((await s.pp(["daemon", "status"])).stdout).toMatch(/not running/);
    const db = new Database(join(s.env["XDG_DATA_HOME"] ?? "", "pi-projects", "repo", "project.db"), {
      readonly: true,
    });
    try {
      expect(db.prepare("SELECT clean FROM daemon_boots").all()).toEqual([{ clean: 1 }]);
      expect(db.prepare("SELECT status FROM events").all()).toEqual([{ status: "acked" }, { status: "acked" }]);
      expect(db.prepare("SELECT run_state, proc_status, end_cause FROM thread_runs").all()).toEqual([
        { run_state: "ended", proc_status: "reaped", end_cause: "projectd_stop" },
      ]);
    } finally {
      db.close();
    }
  });
});

describe("pp init", () => {
  it("runs pi auth check per provider against the temp agent dir", { timeout: 60_000 }, async () => {
    const s = sandbox();
    const model = "anthropic/claude-sonnet-4-5";
    const notReady = await s.pp(["--json", "init", "--model-map", model]);
    expect(notReady.code, notReady.stderr).toBe(0);
    expect(JSON.parse(notReady.stdout)).toMatchObject({
      ok: true,
      data: {
        vcs: "none",
        auth: [{ provider: "anthropic", status: "not_ready", reason: "credentials_not_configured" }],
      },
    });
    expect(notReady.stderr).toContain("pi auth login anthropic");
    expect(notReady.stderr).toContain("not a git repository");
    expect(notReady.stderr).toContain("threat model");

    // Registered once; a second init of the same root is a conflict.
    expect((await s.pp(["init", "--model-map", model])).code).toBe(5);

    writeFileSync(join(s.piAgentDir, "auth.json"), JSON.stringify({ anthropic: { type: "api_key", key: "sk-test" } }));
    const other = join(s.dir, "other");
    mkdirSync(other);
    const ready = await s.pp([
      "--json",
      "init",
      other,
      "--model-map",
      model,
      "--model-map",
      "code=pp-faux/faux-1",
      "--token-cap",
      "project=100,thread=10",
    ]);
    expect(ready.code, ready.stderr).toBe(0);
    expect(JSON.parse(ready.stdout)).toMatchObject({
      data: {
        project_id: "other",
        auth: [
          { provider: "anthropic", status: "ready" },
          { provider: "pp-faux", status: "skipped" },
        ],
      },
    });
    // pi read the temp agent dir and wrote nothing there.
    expect(readdirSync(s.piAgentDir)).toEqual(["auth.json"]);
    expect((await s.pp(["status"], join(other))).stdout).toMatch(/^project +other\n/);
  });

  it("prints the human summary with the watchdog line, ntfy and instructions", { timeout: 30_000 }, async () => {
    const s = sandbox();
    const r = await s.pp(["init", "--no-watchdog", ...FAUX_INIT.slice(1)]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain("watchdog: not installed");
    expect(r.stdout).toContain("instructions");
    expect(r.stdout).toContain("ntfy");
    expect(r.stderr).toContain("no snapshot or rollback");
    expect((await s.pp(["--quiet", "init", join(s.dir, "x"), ...FAUX_INIT.slice(1)])).code).toBe(2);
  });

  it(
    "accepts an unpriced model without token caps and says no limit is set (D275); refuses a non-directory",
    {
      timeout: 30_000,
    },
    async () => {
      const s = sandbox();
      const r = await s.pp(["init", "--model-map", "pp-faux/faux-1", "--no-watchdog"]);
      expect(r.code, r.stderr).toBe(0);
      expect(r.stderr).toContain("No spending limit is set.");
      expect(r.stderr).toContain("This model has no price, so dollars read $0; use `cost.project_token_cap`.");

      expect((await s.pp(["init", join(s.dir, "missing"), "--model-map", "pp-faux/faux-1"])).code).toBe(2);
      expect((await sandbox().pp(["send", "hi"])).code).toBe(2);
    },
  );

  it(
    "pp doctor: cost checks; a subscription login warns (exit 8), no limit at all warns too (D275)",
    {
      timeout: 60_000,
    },
    async () => {
      const s = sandbox();
      const init = await s.pp(["--json", "init", ...FAUX_INIT.slice(1)]);
      expect(init.code, init.stderr).toBe(0);
      const config = (JSON.parse(init.stdout) as { data: { config: string } }).data.config;
      // The full doctor (M9-3) also warns on what a sandbox lacks (no watchdog, maybe no rg/fd): the cost checks are ok.
      const ok = await s.pp(["--json", "doctor"]);
      expect(ok.code, ok.stderr).not.toBe(9);
      const checks = (JSON.parse(ok.stdout) as { data: { checks: { name: string; status: string }[] } }).data.checks;
      expect(checks.filter((c) => c.name === "unpriced_models" || c.name === "subscription_login")).toEqual([
        expect.objectContaining({ name: "unpriced_models", status: "ok" }),
        expect.objectContaining({ name: "subscription_login", status: "ok" }),
      ]);

      writeFileSync(join(s.piAgentDir, "auth.json"), JSON.stringify({ "pp-faux": { type: "oauth", access: "x" } }));
      const warn = await s.pp(["doctor"]);
      expect(warn.code).toBe(8);
      expect(warn.stdout).toContain("subscription login");

      // Drop the token caps from the config: no spending limit is set, and the faux model has no price.
      writeFileSync(
        config,
        '[models.default]\ncoordinator = "pp-faux/faux-1"\nreadonly = "pp-faux/faux-1"\ncode = "pp-faux/faux-1"\n',
      );
      const bad = await s.pp(["doctor"]);
      expect(bad.code).toBe(8);
      expect(bad.stdout).toContain("No spending limit is set.");
      expect(bad.stdout).toContain("has no price");
    },
  );
});
