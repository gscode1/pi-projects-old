// Installing the units of 04 §7.4: write the files, then ask the service manager to load them. Every `launchctl` and
// `systemctl` call goes through a `ServiceRunner`, so tests run the whole flow with a fake and never touch the
// operator's real service manager. The test build's default runner is inert for the same reason (see `defaultRunner`).

import { execFile } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CliError, EXIT } from "../args.ts";
import { launchdDaemonPlist, launchdLabels, launchdWatchdogPlist, systemdFiles, type UnitInput } from "./units.ts";

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface ServiceRunner {
  run(cmd: string, args: readonly string[]): Promise<RunResult>;
}

export const execRunner: ServiceRunner = {
  run: (cmd, args) =>
    new Promise((resolve) => {
      execFile(cmd, [...args], { encoding: "utf8", timeout: 30_000 }, (err, stdout, stderr) => {
        const code = err === null ? 0 : typeof err.code === "number" ? err.code : 127;
        resolve({ code, stdout, stderr: stderr === "" && err !== null ? err.message : stderr });
      });
    }),
};

/** A test build never reaches the real service manager, whatever a test forgets to inject. */
export const inertRunner: ServiceRunner = { run: () => Promise.resolve({ code: 0, stdout: "", stderr: "" }) };

export async function defaultRunner(): Promise<ServiceRunner> {
  return __PP_TEST__ ? inertRunner : execRunner;
}

export type Platform = "linux" | "darwin";

export function platformOf(p: NodeJS.Platform = process.platform): Platform {
  if (p === "linux" || p === "darwin") return p;
  throw new CliError(EXIT.error, "E_UNSUPPORTED", `pp watchdog supports Linux (systemd) and macOS (launchd), not ${p}`);
}

export interface InstallEnv {
  platform: Platform;
  /** Directory the unit or plist files go in. */
  dir: string;
  uid: number;
  runner: ServiceRunner;
  /** `--no-enable`: write the files and load nothing. */
  enable: boolean;
}

export interface InstallResult {
  files: string[];
  enabled: boolean;
  notes: string[];
}

async function must(r: ServiceRunner, cmd: string, args: readonly string[]): Promise<void> {
  const res = await r.run(cmd, args);
  if (res.code !== 0) {
    const why = (res.stderr || res.stdout).trim().split("\n")[0] ?? "";
    throw new CliError(EXIT.error, "E_WATCHDOG", `${cmd} ${args.join(" ")} failed (${res.code}): ${why}`);
  }
}

export async function installWatchdog(e: InstallEnv, u: UnitInput): Promise<InstallResult> {
  mkdirSync(e.dir, { recursive: true });
  const files: string[] = [];
  const write = (name: string, text: string): void => {
    const p = join(e.dir, name);
    writeFileSync(p, text, { mode: 0o644 });
    files.push(p);
  };
  const notes: string[] = [];
  if (e.platform === "linux") {
    for (const [name, text] of Object.entries(systemdFiles(u))) write(name, text);
    if (e.enable) {
      await must(e.runner, "systemctl", ["--user", "daemon-reload"]);
      await must(e.runner, "systemctl", [
        "--user",
        "enable",
        "--now",
        `pp@${u.projectId}.service`,
        `pp-watchdog@${u.projectId}.timer`,
      ]);
    }
    notes.push("run `loginctl enable-linger` to keep projectd supervised while you are logged out");
  } else {
    const l = launchdLabels(u.projectId);
    mkdirSync(join(u.logFile, ".."), { recursive: true });
    write(`${l.daemon}.plist`, launchdDaemonPlist(u));
    write(`${l.watchdog}.plist`, launchdWatchdogPlist(u));
    if (e.enable) {
      for (const label of [l.daemon, l.watchdog]) {
        // A reinstall replaces the loaded job; "not loaded" on the first install is expected.
        await e.runner.run("launchctl", ["bootout", `gui/${e.uid}/${label}`]);
        await must(e.runner, "launchctl", ["bootstrap", `gui/${e.uid}`, join(e.dir, `${label}.plist`)]);
      }
    }
  }
  return { files, enabled: e.enable, notes };
}

export interface UninstallOptions {
  projectIds: readonly string[];
  /** Also remove the shared `pp@.service` templates (Linux). */
  templates: boolean;
}

export async function uninstallWatchdog(e: InstallEnv, o: UninstallOptions): Promise<{ removed: string[] }> {
  const removed: string[] = [];
  const rm = (name: string): void => {
    const p = join(e.dir, name);
    if (existsSync(p)) {
      rmSync(p, { force: true });
      removed.push(p);
    }
  };
  if (e.platform === "linux") {
    if (e.enable) {
      for (const id of o.projectIds) {
        // Disabling an instance that was never enabled fails harmlessly.
        await e.runner.run("systemctl", ["--user", "disable", "--now", `pp-watchdog@${id}.timer`, `pp@${id}.service`]);
      }
    }
    if (o.templates) for (const f of Object.keys(systemdFiles(stub))) rm(f);
    if (e.enable) await e.runner.run("systemctl", ["--user", "daemon-reload"]);
  } else {
    for (const id of o.projectIds) {
      const l = launchdLabels(id);
      for (const label of [l.watchdog, l.daemon]) {
        if (e.enable) await e.runner.run("launchctl", ["bootout", `gui/${e.uid}/${label}`]);
        rm(`${label}.plist`);
      }
    }
  }
  return { removed };
}

const stub: UnitInput = { projectId: "x", node: "", projectdJs: "", ppJs: "", intervalMs: 0, env: {}, logFile: "" };

export interface ServiceState {
  installed: boolean;
  /** Loaded (macOS) or enabled (Linux) by the service manager; `undefined` when it was not asked. */
  loaded: boolean | undefined;
}

export async function watchdogState(e: InstallEnv, projectId: string): Promise<ServiceState> {
  if (e.platform === "linux") {
    const installed = existsSync(join(e.dir, "pp@.service")) && existsSync(join(e.dir, "pp-watchdog@.timer"));
    if (!installed) return { installed, loaded: undefined };
    const r = await e.runner.run("systemctl", ["--user", "is-enabled", `pp-watchdog@${projectId}.timer`]);
    return { installed, loaded: r.code === 0 };
  }
  const l = launchdLabels(projectId);
  const installed = existsSync(join(e.dir, `${l.daemon}.plist`)) && existsSync(join(e.dir, `${l.watchdog}.plist`));
  if (!installed) return { installed, loaded: undefined };
  const r = await e.runner.run("launchctl", ["print", `gui/${e.uid}/${l.watchdog}`]);
  return { installed, loaded: r.code === 0 };
}
