// M3-11 (T2): the test-build `pp` end to end. `pp init` in a temp git repo, `pp send` starts projectd on demand and a
// real pi coordinator over pp-faux replies, `pp inbox` shows the reply, `pp status` shows the coordinator idle and
// `pp daemon stop` stops projectd cleanly. `pp init` runs the bundled pi's `pi auth check` against a temp agent dir,
// never the operator's ~/.pi.

import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { terminal } from "@pp/faux/script";
import Database from "better-sqlite3";
import { describe, expect, inject, it, onTestFinished } from "vitest";

interface Ran {
  code: number | null;
  stdout: string;
  stderr: string;
}

interface Sandbox {
  dir: string;
  repo: string;
  env: Record<string, string>;
  piAgentDir: string;
  fauxDir: string;
  pp(args: string[], cwd?: string): Promise<Ran>;
}

function sandbox(): Sandbox {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pp-e2e-")));
  const home = join(dir, "home");
  const piAgentDir = join(home, ".pi", "agent");
  mkdirSync(piAgentDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(piAgentDir, "auth.json"), "{}\n", { mode: 0o600 });
  const repo = join(dir, "repo");
  mkdirSync(repo);
  const fauxDir = join(dir, "faux");
  mkdirSync(fauxDir);
  const run = join(dir, "run");
  mkdirSync(run, { mode: 0o700 });
  const env: Record<string, string> = {
    HOME: home,
    XDG_DATA_HOME: join(dir, "data"),
    XDG_CONFIG_HOME: join(dir, "config"),
    XDG_STATE_HOME: join(dir, "state"),
    XDG_RUNTIME_DIR: run,
    // macOS keeps the operator socket under TMPDIR, so it needs the per-test dir too (#93).
    TMPDIR: run,
    PP_TEST_FAUX_DIR: fauxDir,
    PP_TEST_EXTENSIONS: "pp-faux",
  };
  for (const k of ["PATH", "LANG"]) {
    const v = process.env[k];
    if (v !== undefined) env[k] = v;
  }
  const s: Sandbox = {
    dir,
    repo,
    env,
    piAgentDir,
    fauxDir,
    pp: (args, cwd = repo) =>
      new Promise((resolve) => {
        const child = spawn(process.execPath, [inject("ppBin"), ...args], {
          cwd,
          env,
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
        child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
        child.once("close", (code) => resolve({ code, stdout, stderr }));
      }),
  };
  onTestFinished(async () => {
    // Never leave a daemon behind, even when an assertion failed before `pp daemon stop`.
    await s.pp(["daemon", "stop"]);
    rmSync(dir, { recursive: true, force: true });
  });
  return s;
}

const git = (cwd: string, ...args: string[]): Promise<void> =>
  new Promise((resolve, reject) => {
    const c = spawn("git", args, { cwd, stdio: "ignore" });
    c.once("close", (code) => (code === 0 ? resolve() : reject(new Error(`git ${args.join(" ")}: ${String(code)}`))));
  });

const FAUX_INIT = ["init", "--model-map", "pp-faux/faux-1", "--token-cap", "project=10000000,thread=2000000"];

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

  it("refuses an unpriced model without token caps and a non-directory", { timeout: 30_000 }, async () => {
    const s = sandbox();
    const r = await s.pp(["init", "--model-map", "pp-faux/faux-1"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("--token-cap");
    expect((await s.pp(["init", join(s.dir, "missing"), "--model-map", "pp-faux/faux-1"])).code).toBe(2);
    expect((await s.pp(["send", "hi"])).code).toBe(2);
  });
});
