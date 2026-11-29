// Linux cgroup containment (03 §4.3, D6): with a reachable systemd user manager each child runs in a transient scope,
// so `setsid`/double-fork escapees that leave the pgid are still killed with the scope. Else `pgid_only`.

import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { promisify } from "node:util";

const run = promisify(execFile);

/** Env keys `systemd-run` needs to reach the user manager; the scope command drops them again (03 §1.4). */
const BUS_ENV = ["XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"] as const;

export interface ScopeProbe {
  available: boolean;
  /** Why the scope is not used, for `pp doctor` and the log. */
  reason?: string;
}

/**
 * `systemctl --user is-system-running` reaches the user manager. `running` and `degraded` (one failed unit somewhere)
 * both mean transient scopes work; anything else, or no systemd at all, means `pgid_only`.
 */
export async function probeUserScope(env: Readonly<Record<string, string | undefined>>): Promise<ScopeProbe> {
  if (process.platform !== "linux") return { available: false, reason: "not Linux" };
  let state: string;
  try {
    state = (await run("systemctl", ["--user", "is-system-running"], { env: busEnv(env), timeout: 5000 })).stdout;
  } catch (e) {
    const out = (e as { stdout?: unknown }).stdout;
    state = typeof out === "string" ? out : "";
    if (state.trim() === "") return { available: false, reason: `no systemd user manager (${errText(e)})` };
  }
  state = state.trim();
  if (state === "running" || state === "degraded") return { available: true };
  return { available: false, reason: `systemd user manager is ${state}` };
}

/**
 * `pp-<project>-<run8>.scope`. `run8` is the run token's last 8 characters: a ULID's first characters are its time
 * prefix, so two runs started within the same ~quarter second would share them.
 */
export function scopeUnit(projectId: string, runId: string): string {
  return `pp-${projectId}-${runId.slice(-8).toLowerCase()}.scope`;
}

/**
 * The command that runs `node <args>` inside the scope. `systemd-run --scope` execs the command in place, so the pid
 * is still the node pid and inherited fds (fd 3) survive (S8b); `env -u` drops the bus variables again before node.
 */
export function wrapInScope(unit: string, node: string, args: readonly string[]): { file: string; args: string[] } {
  return {
    file: "systemd-run",
    args: [
      "--user",
      "--scope",
      "--collect",
      "--quiet",
      `--unit=${unit}`,
      "-p",
      "KillMode=control-group",
      "--",
      "env",
      ...BUS_ENV.flatMap((k) => ["-u", k]),
      node,
      ...args,
    ],
  };
}

/** The env for `systemd-run`: the child env plus the bus variables from projectd's own env. */
export function scopeSpawnEnv(
  childEnv: Readonly<Record<string, string>>,
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  return { ...childEnv, ...busEnv(env) };
}

/** `systemctl --user kill -s <sig> <unit>`; a unit that is already gone is not an error. */
export async function killScope(
  unit: string,
  sig: "SIGTERM" | "SIGKILL",
  env: Readonly<Record<string, string | undefined>>,
): Promise<void> {
  try {
    await run("systemctl", ["--user", "kill", "-s", sig, unit], { env: busEnv(env), timeout: 5000 });
  } catch {
    // Not loaded: the scope was collected, which is the goal.
  }
}

/** Loaded `pp-<project>-*` scopes, for the startup sweep of 03 §4.3. */
export async function listScopes(
  projectId: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<string[]> {
  try {
    const { stdout } = await run(
      "systemctl",
      ["--user", "list-units", "--type=scope", "--all", "--plain", "--no-legend", `pp-${projectId}-*`],
      { env: busEnv(env), timeout: 5000 },
    );
    return stdout
      .split("\n")
      .map((l) => l.trim().split(/\s+/)[0] ?? "")
      .filter((u) => u.endsWith(".scope"));
  } catch {
    return [];
  }
}

/** The cgroup path of `pid` (cgroup v2 `0::` line), or undefined. */
export function cgroupOf(pid: number): string | undefined {
  try {
    const line = readFileSync(`/proc/${pid}/cgroup`, "utf8")
      .split("\n")
      .find((l) => l.startsWith("0::"));
    return line?.slice(3);
  } catch {
    return undefined;
  }
}

function busEnv(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const out: Record<string, string> = { PATH: env["PATH"] ?? "/usr/bin:/bin" };
  for (const k of BUS_ENV) {
    const v = env[k];
    if (v !== undefined) out[k] = v;
  }
  return out;
}

function errText(e: unknown): string {
  return e instanceof Error ? (e.message.split("\n")[0] ?? e.message) : String(e);
}
