// Shared T2 harness for the test-build `pp`: a sandbox with its own HOME, XDG dirs, runtime dir and faux dir, and a
// `pp(args)` runner that always stops its daemon when the test ends.

import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inject, onTestFinished } from "vitest";

export interface Ran {
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface Sandbox {
  dir: string;
  repo: string;
  env: Record<string, string>;
  piAgentDir: string;
  fauxDir: string;
  pp(args: string[], cwd?: string): Promise<Ran>;
}

export function sandbox(): Sandbox {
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

export const git = (cwd: string, ...args: string[]): Promise<void> =>
  new Promise((resolve, reject) => {
    const c = spawn("git", args, { cwd, stdio: "ignore" });
    c.once("close", (code) => (code === 0 ? resolve() : reject(new Error(`git ${args.join(" ")}: ${String(code)}`))));
  });

export const FAUX_INIT = ["init", "--model-map", "pp-faux/faux-1", "--token-cap", "project=10000000,thread=2000000"];
