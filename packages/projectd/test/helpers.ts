import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inject, onTestFinished } from "vitest";

/** A temp dir removed when the test ends. */
export function tempDir(prefix = "pp-t1-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Minimal valid project config: unpriced models (no pi catalog yet) need the token caps (D7). */
export const VALID_CONFIG = `
[models.default]
coordinator = "faux/model"
readonly = "faux/model"
code = "faux/model"

[cost]
project_token_cap = 1000000
thread_token_cap = 200000
`;

export interface TestEnv extends Record<string, string> {
  PATH: string;
  HOME: string;
  XDG_DATA_HOME: string;
  XDG_CONFIG_HOME: string;
  XDG_RUNTIME_DIR: string;
  TMPDIR: string;
}

export interface TestEnvironment {
  root: string;
  env: TestEnv;
  projectId: string;
  stateDir: string;
  projectDb: string;
}

/** XDG dirs in a temp dir, plus a state dir with a valid `config.toml` (04 §6). */
export function testEnvironment(opts: { config?: string; projectId?: string } = {}): TestEnvironment {
  const root = tempDir();
  const projectId = opts.projectId ?? "p1";
  const env: TestEnv = {
    PATH: process.env["PATH"] ?? "/usr/bin:/bin",
    HOME: join(root, "home"),
    XDG_DATA_HOME: join(root, "data"),
    XDG_CONFIG_HOME: join(root, "config"),
    // The operator socket's base dir (03 §3.3): per test, never the shared /tmp/pp-<uid> fallback.
    XDG_RUNTIME_DIR: join(root, "run"),
    TMPDIR: join(root, "run"),
  };
  mkdirSync(env.XDG_RUNTIME_DIR, { mode: 0o700 });
  const stateDir = join(env.XDG_DATA_HOME, "pi-projects", projectId);
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(stateDir, "config.toml"), opts.config ?? VALID_CONFIG);
  return { root, env, projectId, stateDir, projectDb: join(stateDir, "project.db") };
}

export function projectdBin(): string {
  return inject("projectdBin");
}

export function runProjectd(args: string[], env: Record<string, string>) {
  const r = spawnSync(process.execPath, [projectdBin(), ...args], { encoding: "utf8", env, timeout: 8000 });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

export interface Daemon {
  child: ChildProcess;
  stderr: () => string;
  exited: Promise<number | null>;
}

/** Starts `projectd --project <id>` and resolves once it logged `started` (step 3 done). */
export async function startDaemon(
  t: TestEnvironment,
  extraEnv: Record<string, string> = {},
  extraArgs: string[] = [],
): Promise<Daemon> {
  const child = spawn(process.execPath, [projectdBin(), "--project", t.projectId, ...extraArgs], {
    env: { ...t.env, ...extraEnv },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let err = "";
  child.stderr?.setEncoding("utf8").on("data", (d: string) => (err += d));
  const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
  onTestFinished(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  });
  await new Promise<void>((resolve, reject) => {
    const onData = () => {
      if (err.includes('"msg":"started"')) {
        child.stderr?.off("data", onData);
        resolve();
      }
    };
    child.stderr?.on("data", onData);
    void exited.then((code) => reject(new Error(`projectd exited ${code} before start: ${err}`)));
  });
  return { child, stderr: () => err, exited };
}
