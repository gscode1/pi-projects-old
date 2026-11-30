// `pp watchdog install|uninstall|status|check` (04 §5, §7.4, D50). `check` is the one hang detector the timer or
// LaunchAgent runs; the rest manage those units. Service-manager calls go through a `ServiceRunner` (`makeWatchdog`),
// so tests inject a fake and nothing here reaches the operator's launchctl or systemctl.

import { appendFileSync, mkdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { OperatorClient } from "@pp/cli/client";
import {
  type EffectiveConfig,
  ConfigError,
  globalConfigFile,
  loadConfig,
  openIndexDb,
  PI_CATALOG_PRICES,
  processStartMs,
  readWatchdogBoot,
  realClock,
  settingsReadOnly,
} from "@pp/projectd";
import { PpError } from "@pp/protocol";
import { parseDuration, parseFlags, usage } from "../args.ts";
import type { Ctx, Result } from "../context.ts";
import { connectOrStart, socketFor } from "../daemon.ts";
import type { ResolvedProject } from "../project.ts";
import { projectOf } from "../session.ts";
import { type CheckOutcome, type Probe, runCheck } from "../watchdog/check.ts";
import {
  defaultRunner,
  type InstallEnv,
  installWatchdog,
  platformOf,
  type ServiceRunner,
  uninstallWatchdog,
  watchdogState,
} from "../watchdog/service.ts";
import { pinnedEnv, type UnitInput, unitDir } from "../watchdog/units.ts";
import type { Command } from "./command.ts";

const DEFAULT_INTERVAL_MS = 60_000;
const DEFAULT_HANG_AFTER_MS = 180_000;

const ppBin = (): string => fileURLToPath(new URL("./pp.js", import.meta.url));
const projectdJs = (): string => fileURLToPath(new URL("./projectd.js", import.meta.url));

function watchdogConfig(ctx: Ctx, p: ResolvedProject): { intervalMs: number; hangAfterMs: number } {
  try {
    const c: EffectiveConfig = loadConfig({
      globalFile: globalConfigFile(ctx.env),
      projectFile: p.paths.configToml,
      settings: settingsReadOnly(p.paths.projectDb),
      env: ctx.env,
      prices: PI_CATALOG_PRICES,
    });
    return { intervalMs: c.durationMs("watchdog.interval"), hangAfterMs: c.durationMs("watchdog.hang_after") };
  } catch (e) {
    // A broken config is `pp doctor`'s to report; the watchdog keeps watching on the defaults.
    if (!(e instanceof ConfigError)) throw e;
    return { intervalMs: DEFAULT_INTERVAL_MS, hangAfterMs: DEFAULT_HANG_AFTER_MS };
  }
}

function installEnv(ctx: Ctx, runner: ServiceRunner, enable: boolean): InstallEnv {
  const platform = platformOf();
  const home = ctx.env["HOME"] ?? homedir();
  return { platform, dir: unitDir(platform, ctx.env, home), uid: process.getuid?.() ?? 0, runner, enable };
}

function unitInput(ctx: Ctx, p: ResolvedProject, intervalMs: number): UnitInput {
  return {
    projectId: p.id,
    node: process.execPath,
    projectdJs: projectdJs(),
    ppJs: ppBin(),
    intervalMs,
    env: pinnedEnv(ctx.env),
    logFile: `${p.paths.logs}/launchd.log`,
  };
}

/** Used by `pp init` (04 §5): install for one project; the result is the `watchdog` line of init's summary. */
export async function installForProject(
  ctx: Ctx,
  p: ResolvedProject,
  runner?: ServiceRunner,
): Promise<{ files: string[]; enabled: boolean; notes: string[] }> {
  const r = runner ?? (await defaultRunner());
  return installWatchdog(installEnv(ctx, r, true), unitInput(ctx, p, watchdogConfig(ctx, p).intervalMs));
}

const heartbeatMs = (path: string): number | undefined => {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return undefined;
  }
};

async function probeStatus(ctx: Ctx, p: ResolvedProject, timeoutMs: number): Promise<Probe> {
  let client: OperatorClient | undefined;
  try {
    client = await OperatorClient.connect({
      socketPath: socketFor(ctx, p),
      client: `pp/${__PP_PKG_VERSION__}`,
      timeoutMs,
    });
    await client.call("status", {}, { timeoutMs });
    return "answered";
  } catch (e) {
    if (e instanceof PpError && e.code === "E_UNAVAILABLE") return "unavailable";
    if (e instanceof PpError && e.code === "E_TIMEOUT") return "silent";
    throw e;
  } finally {
    client?.close();
  }
}

function describe(o: CheckOutcome): string {
  if (o.kind === "healthy") return "projectd is healthy";
  if (o.kind === "idle") return `nothing to do: ${o.why}`;
  return `${o.why}${o.killed ? " and was killed" : ""}; projectd restarted`;
}

async function check(ctx: Ctx, argv: readonly string[]): Promise<Result> {
  const p = parseFlags(argv, { value: ["--timeout", "--kill-after"] });
  if (p.positionals.length > 0) throw usage("usage: pp watchdog check [--timeout <dur>] [--kill-after <dur>]");
  const project = projectOf(ctx);
  const cfg = watchdogConfig(ctx, project);
  const timeoutArg = p.values.get("--timeout")?.at(-1);
  const killArg = p.values.get("--kill-after")?.at(-1);
  const outcome = await runCheck(
    {
      now: () => Date.now(),
      probe: (t) => probeStatus(ctx, project, t),
      heartbeatMs: () => heartbeatMs(project.paths.heartbeat),
      newestBoot: () => readWatchdogBoot(project.paths.projectDb),
      pidStart: (pid) => processStartMs(pid),
      signal: (pid, sig) => {
        try {
          process.kill(pid, sig);
        } catch {
          // Gone between the check and the signal: the wait loop sees it.
        }
      },
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      start: async () => (await connectOrStart({ ...ctx, noStart: false }, project)).close(),
      log: (entry) => {
        // Every action is logged; the next start's crash-start notice (02 §4 step 10) tells the operator.
        try {
          mkdirSync(dirname(project.paths.watchdogLog), { recursive: true });
          appendFileSync(project.paths.watchdogLog, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + "\n");
        } catch {
          // The log is a diagnosis aid; failing to write it must not stop the restart.
        }
      },
    },
    {
      hangAfterMs: cfg.hangAfterMs,
      probeTimeoutMs: timeoutArg === undefined ? 10_000 : parseDuration(timeoutArg),
      termGraceMs: killArg === undefined ? 30_000 : parseDuration(killArg),
    },
  );
  return { data: outcome, lines: [describe(outcome)] };
}

async function status(ctx: Ctx, runner: ServiceRunner): Promise<Result> {
  const project = projectOf(ctx);
  const env = installEnv(ctx, runner, true);
  const state = await watchdogState(env, project.id);
  const beat = heartbeatMs(project.paths.heartbeat);
  const ageMs = beat === undefined ? undefined : Math.max(0, Date.now() - beat);
  const where = env.platform === "linux" ? "systemd" : "launchd";
  return {
    data: {
      installed: state.installed,
      loaded: state.loaded ?? false,
      manager: where,
      heartbeat_age_ms: ageMs ?? null,
    },
    lines: [
      state.installed
        ? `watchdog: installed (${where}${state.loaded === true ? ", loaded" : ", not loaded"})`
        : "watchdog: not installed",
      ageMs === undefined ? "heartbeat: none yet" : `heartbeat: ${Math.round(ageMs / 1000)} s ago`,
    ],
  };
}

async function install(ctx: Ctx, argv: readonly string[], runner: ServiceRunner): Promise<Result> {
  const p = parseFlags(argv, { bool: ["--no-enable"] });
  if (p.positionals.length > 0) throw usage("usage: pp watchdog install [--no-enable]");
  const project = projectOf(ctx);
  const enable = !p.bools.has("--no-enable");
  const r = await installWatchdog(
    installEnv(ctx, runner, enable),
    unitInput(ctx, project, watchdogConfig(ctx, project).intervalMs),
  );
  return {
    data: { installed: true, enabled: r.enabled, files: r.files },
    lines: [
      `watchdog: installed for ${project.id}${r.enabled ? "" : " (files written, not loaded)"}`,
      ...r.files.map((f) => `  ${f}`),
      ...r.notes,
    ],
  };
}

async function uninstall(ctx: Ctx, argv: readonly string[], runner: ServiceRunner): Promise<Result> {
  const p = parseFlags(argv, { bool: ["--all", "--no-enable"] });
  if (p.positionals.length > 0) throw usage("usage: pp watchdog uninstall [--all]");
  const all = p.bools.has("--all");
  let ids: string[];
  if (all) {
    const index = openIndexDb(projectOf(ctx).paths.indexDb, realClock);
    try {
      ids = (index.prepare("SELECT id FROM projects").all() as { id: string }[]).map((r) => r.id);
    } finally {
      index.close();
    }
  } else {
    ids = [projectOf(ctx).id];
  }
  const r = await uninstallWatchdog(installEnv(ctx, runner, !p.bools.has("--no-enable")), {
    projectIds: ids,
    templates: all,
  });
  return {
    data: { removed: r.removed },
    lines: [
      `watchdog: uninstalled for ${all ? "all projects" : ids.join(", ")}`,
      ...r.removed.map((f) => `  removed ${f}`),
    ],
  };
}

export function makeWatchdog(injected?: ServiceRunner): Command {
  return {
    name: "watchdog",
    summary: "heartbeat watchdog: install or check projectd supervision",
    usage: [
      "watchdog install [--no-enable] | uninstall [--all] | status | check [--timeout <dur>] [--kill-after <dur>]",
    ],
    async run(ctx, argv) {
      const [sub, ...rest] = argv;
      if (sub === "check") return check(ctx, rest);
      if (sub !== "install" && sub !== "uninstall" && sub !== "status") {
        throw usage("usage: pp watchdog install | uninstall | status | check");
      }
      const runner = injected ?? (await defaultRunner());
      if (sub === "install") return install(ctx, rest, runner);
      if (sub === "uninstall") return uninstall(ctx, rest, runner);
      if (rest.length > 0) throw usage("usage: pp watchdog status");
      return status(ctx, runner);
    },
  };
}

export const watchdog: Command = makeWatchdog();
