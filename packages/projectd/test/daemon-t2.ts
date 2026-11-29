// Harness for T2 tests that run a real test-build projectd as a child process, kill it and start it again over the
// same state dir (the fault suite FS-3/7/15/16, M5-5): start, wait for the socket, read the store read-only, poll.

import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { OperatorClient, socketPathFor } from "@pp/cli/client";
import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { inject, onTestFinished } from "vitest";
import { realClock } from "../src/clock/index.ts";
import { createTestProject, type TestProject, type TestProjectConfig } from "../src/testing/project.ts";
import { tempDir } from "./helpers.ts";

/**
 * A throwaway project with its own id: the operator socket path is keyed by it (macOS: under TMPDIR), so two test
 * files that each run a daemon at the same time would otherwise share `t2` and collide.
 */
export function daemonProject(prefix: string, config: TestProjectConfig = {}): TestProject {
  return createTestProject(tempDir(prefix), { ...config, projectId: `d${randomUUID().slice(0, 8)}` });
}

export interface DaemonRun {
  child: ChildProcess;
  env: Record<string, string>;
  stderr: () => string;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  /** A fresh operator-socket client (the caller closes nothing: the socket ends with the daemon). */
  client(): Promise<OperatorClient>;
}

export function daemonEnv(project: TestProject, extra: Record<string, string> = {}): Record<string, string> {
  const env = { ...project.env, XDG_RUNTIME_DIR: join(project.dir, "run"), ...extra };
  mkdirSync(env["XDG_RUNTIME_DIR"] as string, { recursive: true, mode: 0o700 });
  return env;
}

/** Starts `projectd --project <id>` and resolves once the operator socket listens (step 11), or once it died. */
export async function startProjectd(project: TestProject, extra: Record<string, string> = {}): Promise<DaemonRun> {
  const env = daemonEnv(project, extra);
  const child = spawn(process.execPath, [inject("projectdBin"), "--project", project.projectId], {
    env,
    stdio: ["ignore", "ignore", "pipe"],
  });
  let err = "";
  child.stderr?.setEncoding("utf8").on("data", (d: string) => (err += d));
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((r) =>
    child.once("exit", (code, signal) => r({ code, signal })),
  );
  onTestFinished(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  });
  const deadline = realClock.wallMs() + 20_000;
  while (!err.includes('"msg":"opsock.listening"') && child.exitCode === null && realClock.wallMs() < deadline) {
    await sleep(20);
  }
  return {
    child,
    env,
    stderr: () => err,
    exited,
    client: () => OperatorClient.connect({ socketPath: socketPathFor(project.projectId, env) }),
  };
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Runs `fn` over project.db opened read-only; the daemon's own connection is never disturbed. */
export function query<T>(project: TestProject, fn: (db: Database.Database) => T): T {
  const db = new Database(project.paths.projectDb, { readonly: true, fileMustExist: true, timeout: 2000 });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

export function rows<T = Record<string, unknown>>(project: TestProject, sql: string, ...args: unknown[]): T[] {
  return query(project, (db) => db.prepare(sql).all(...args) as T[]);
}

export async function until(pred: () => boolean, what: string, timeoutMs = 30_000): Promise<void> {
  const deadline = realClock.wallMs() + timeoutMs;
  for (;;) {
    try {
      if (pred()) return;
    } catch {
      // the store may be mid-write or not created yet
    }
    if (realClock.wallMs() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
