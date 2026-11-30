// Fills a `DoctorInput` (`checks.ts`) from the machine. Every probe that leaves the process (git, pi, the service
// manager, the socket, the free-space call) is a member of `Probes`, so tests inject fixtures and the default ones are
// the only code here that touches the real system. Nothing in this file writes except `--fix-perms` (a chmod).

import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, statfsSync } from "node:fs";
import { accessSync, constants } from "node:fs";
import { connect } from "node:net";
import { delimiter, join } from "node:path";
import { homedir } from "node:os";
import {
  BUILD,
  type EffectiveConfig,
  PI_PIN,
  PKG_VERSION,
  PiPinError,
  type DoctorStore,
  operatorPiAgentDir,
  processStartMs,
  readDoctorStore,
  readInstructionsFile,
  resolvePiRoot,
} from "@pp/projectd";
import type { Ctx } from "../context.ts";
import { socketFor } from "../daemon.ts";
import type { ResolvedProject } from "../project.ts";
import { type ServiceRunner, platformOf, watchdogState } from "../watchdog/service.ts";
import { unitDir } from "../watchdog/units.ts";
import type { DoctorInput, PathMode } from "./checks.ts";

export interface AuthProbeResult {
  provider: string;
  status: "ready" | "not_ready" | "invalid" | "skipped";
  reason?: string;
}

export interface Probes {
  now(): number;
  /** `git --version`'s version, or undefined when git is not runnable. */
  gitVersion(env: Readonly<Record<string, string | undefined>>): string | undefined;
  /** `pi auth check` for one provider (offline, writes nothing). */
  authCheck(provider: string, env: Readonly<Record<string, string | undefined>>): AuthProbeResult;
  /** Start time of a pid (ms), undefined when it does not exist. */
  pidStart(pid: number): number | undefined;
  socketState(path: string): Promise<DoctorInput["socket"]["state"]>;
  freeBytes(path: string): number | undefined;
  serviceRunner(): Promise<ServiceRunner>;
}

const SAME_PROCESS_SLACK_MS = 2_000;

export function realGitVersion(env: Readonly<Record<string, string | undefined>>): string | undefined {
  try {
    const out = execFileSync("git", ["--version"], {
      encoding: "utf8",
      timeout: 10_000,
      env: { PATH: env["PATH"] ?? "", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
    });
    return /(\d+\.\d+[\w.]*)/.exec(out)?.[1] ?? out.trim();
  } catch {
    return undefined;
  }
}

export function realSocketState(path: string): Promise<DoctorInput["socket"]["state"]> {
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(path);
  } catch {
    return Promise.resolve("absent");
  }
  if (!st.isSocket()) return Promise.resolve("not_a_socket");
  return new Promise((resolve) => {
    const s = connect(path);
    const timer = setTimeout(() => {
      s.destroy();
      resolve("live"); // accepted by the kernel but slow: something holds it
    }, 2_000);
    s.once("connect", () => {
      clearTimeout(timer);
      s.destroy();
      resolve("live");
    });
    s.once("error", () => {
      clearTimeout(timer);
      resolve("stale");
    });
  });
}

export function realFreeBytes(path: string): number | undefined {
  try {
    const s = statfsSync(path);
    return Number(s.bavail) * Number(s.bsize);
  } catch {
    return undefined;
  }
}

/** First executable `name` in `dirs`, in order. */
export function which(name: string, dirs: readonly string[]): string | undefined {
  for (const d of dirs) {
    const p = join(d, name);
    try {
      accessSync(p, constants.X_OK);
      return p;
    } catch {
      // next
    }
  }
  return undefined;
}

/** Children resolve `rg` and `fd` from `<agentDir>/bin` (a link to `~/.pi/agent/bin`), then PATH (03 §1.3, D80). */
export function searchTools(env: Readonly<Record<string, string | undefined>>): DoctorInput["tools"] {
  const dirs = [join(operatorPiAgentDir(env), "bin"), ...(env["PATH"] ?? "").split(delimiter).filter((d) => d !== "")];
  const rg = which("rg", dirs);
  const fd = which("fd", dirs);
  return { ...(rg === undefined ? {} : { rg }), ...(fd === undefined ? {} : { fd }) };
}

function modeOf(what: string, path: string, expected: number): PathMode {
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(path);
  } catch {
    return { what, path, expected, ownedByMe: true };
  }
  const mine = !st.isSymbolicLink() && (process.getuid === undefined || st.uid === process.getuid());
  return { what, path, expected, actual: st.mode & 0o777, ownedByMe: mine };
}

/** Modes of 02 §6.1 and 03 §3.3. With `fix`, a wrong mode on a path of ours is chmod-ed (never through a symlink). */
export function pathModes(project: ResolvedProject, socket: string, fix: boolean): PathMode[] {
  const p = project.paths;
  const dir = (await_: string): string => await_.slice(0, await_.lastIndexOf("/"));
  const modes = [
    modeOf("data dir", p.dataRoot, 0o700),
    modeOf("state dir", p.stateDir, 0o700),
    modeOf("store", p.projectDb, 0o600),
    modeOf("store wal", `${p.projectDb}-wal`, 0o600),
    modeOf("store shm", `${p.projectDb}-shm`, 0o600),
    modeOf("socket dir", dir(socket), 0o700),
    modeOf("socket", socket, 0o600),
  ];
  if (!fix) return modes;
  return modes.map((m) => {
    if (m.actual === undefined || !m.ownedByMe || m.actual === m.expected) return m;
    try {
      chmodSync(m.path, m.expected);
      return { ...m, actual: m.expected, fixed: true };
    } catch {
      return m;
    }
  });
}

export interface GatherArgs {
  ctx: Ctx;
  project: ResolvedProject;
  config: EffectiveConfig | undefined;
  /** Mapped providers (from the config), for `pi auth check`; empty when the config does not load. */
  providers: readonly string[];
  fixPerms: boolean;
  probes: Probes;
  /** Providers that need no login (the faux provider of a test build). */
  skipAuth: ReadonlySet<string>;
}

export async function gatherInput(g: GatherArgs): Promise<{ input: Omit<DoctorInput, "cost">; present: Set<string> }> {
  const { ctx, project, config, probes } = g;
  const now = probes.now();
  const store: DoctorStore | undefined = readDoctorStore(project.paths.projectDb, now);
  const socketPath = socketFor(ctx, project);
  const socket = await probes.socketState(socketPath);

  let pi: DoctorInput["pi"];
  try {
    resolvePiRoot();
    pi = { ok: true, version: PI_PIN };
  } catch (e) {
    pi = { ok: false, message: e instanceof PiPinError ? e.message : String(e) };
  }

  const boot = store?.lastBoot ?? null;
  const start = boot === null ? undefined : probes.pidStart(boot.pid);
  const lockHolder: DoctorInput["lockHolder"] =
    boot === null || boot.endedAt !== null
      ? "none"
      : start !== undefined && Math.abs(start - boot.pidStart) <= SAME_PROCESS_SLACK_MS
        ? "alive"
        : "dead";

  let wd: DoctorInput["watchdog"] = {
    installed: false,
    loaded: false,
    manager: "service manager",
    heartbeatAgeMs: null,
    hangAfterMs: config?.durationMs("watchdog.hang_after") ?? 180_000,
    daemonExpected: boot !== null && boot.endedAt === null,
  };
  try {
    const platform = platformOf();
    const home = ctx.env["HOME"] ?? homedir();
    const state = await watchdogState(
      {
        platform,
        dir: unitDir(platform, ctx.env, home),
        uid: process.getuid?.() ?? 0,
        runner: await probes.serviceRunner(),
        enable: true,
      },
      project.id,
    );
    wd = {
      ...wd,
      installed: state.installed,
      loaded: state.loaded ?? false,
      manager: platform === "linux" ? "systemd" : "launchd",
    };
  } catch {
    // An unsupported platform: `installed: false` already says so.
  }
  try {
    wd.heartbeatAgeMs = Math.max(0, now - lstatSync(project.paths.heartbeat).mtimeMs);
  } catch {
    // no heartbeat yet
  }

  const tokenFile = config?.string("channels.ntfy.token_file") ?? "";
  let tokenReadable = true;
  if (tokenFile !== "") {
    try {
      accessSync(tokenFile, constants.R_OK);
    } catch {
      tokenReadable = false;
    }
  }
  const file = readInstructionsFile(project.paths.instructions);
  const present = new Set((store?.workspaces.live ?? []).map((w) => w.path).filter((p) => existsSync(p)));

  return {
    present,
    input: {
      now,
      node: process.versions.node,
      pi,
      git: (() => {
        const v = probes.gitVersion(ctx.env);
        return v === undefined ? {} : { version: v };
      })(),
      tools: searchTools(ctx.env),
      build: { build: BUILD, pkgVersion: PKG_VERSION, piPin: PI_PIN },
      auth: g.providers.map((provider) =>
        g.skipAuth.has(provider) ? { provider, status: "skipped" as const } : probes.authCheck(provider, ctx.env),
      ),
      ...(store === undefined ? {} : { store }),
      modes: pathModes(project, socketPath, g.fixPerms),
      socket: { path: socketPath, state: socket },
      lockHolder,
      watchdog: wd,
      ntfy: {
        enabled: config?.get("channels.ntfy.enabled") === true,
        url: config?.string("channels.ntfy.url") ?? "",
        topic: config?.get("channels.ntfy.topic") as string | undefined,
        tokenFile,
        tokenFileReadable: tokenReadable,
      },
      freeBytes: probes.freeBytes(project.paths.stateDir),
      instructions: { fileExists: existsSync(project.paths.instructions), fileHash: file.hash },
      sshAgent: config?.get("threads.ssh_agent") === true,
    },
  };
}

export const realProbes = (serviceRunner: () => Promise<ServiceRunner>, authCheck: Probes["authCheck"]): Probes => ({
  now: () => Date.now(),
  gitVersion: realGitVersion,
  authCheck,
  pidStart: (pid) => {
    try {
      return processStartMs(pid);
    } catch {
      return undefined;
    }
  },
  socketState: realSocketState,
  freeBytes: realFreeBytes,
  serviceRunner,
});
