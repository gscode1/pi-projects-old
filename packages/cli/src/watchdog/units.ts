// The service-manager files of 04 §7.4, as pure text: no file or process access, so tests read them from strings.
// One heartbeat checker on both OSes (D50): the Linux unit is `Type=simple` with no notify or watchdog-timer settings,
// and the timer or LaunchAgent only runs `pp watchdog check`.

import { join } from "node:path";
import type { Env } from "@pp/projectd";

export interface UnitInput {
  projectId: string;
  /** Absolute path of the `node` that runs both bundles: the service manager's PATH is minimal. */
  node: string;
  projectdJs: string;
  ppJs: string;
  /** `watchdog.interval` in ms; a restart-class key, so a change needs `pp watchdog install` again (04 §6). */
  intervalMs: number;
  /** Variables the units pin so a service-started projectd uses the same state dir as the installing `pp`. */
  env: Readonly<Record<string, string>>;
  /** launchd log file (macOS only). */
  logFile: string;
}

export const LAUNCHD_PREFIX = "com.pi-projects.pp";
export const launchdLabels = (id: string): { daemon: string; watchdog: string } => ({
  daemon: `${LAUNCHD_PREFIX}.${id}`,
  watchdog: `${LAUNCHD_PREFIX}.watchdog.${id}`,
});

/** The variables worth pinning in a unit: where state and config live, and where tools are found. */
export function pinnedEnv(env: Env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of ["PATH", "XDG_DATA_HOME", "XDG_CONFIG_HOME"]) {
    const v = env[k];
    if (v !== undefined && v !== "") out[k] = v;
  }
  return out;
}

const seconds = (ms: number): number => Math.max(1, Math.round(ms / 1000));

/** systemd: `%` is a specifier; double quotes group an argument and `\` escapes. */
const sdQuote = (s: string): string => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%")}"`;

const sdEnvironment = (env: Readonly<Record<string, string>>): string[] => {
  const pairs = Object.entries(env).map(([k, v]) => sdQuote(`${k}=${v}`));
  return pairs.length === 0 ? [] : [`Environment=${pairs.join(" ")}`];
};

export function systemdServiceUnit(u: UnitInput): string {
  return [
    "[Unit]",
    "Description=pi-projects projectd (%i)",
    "StartLimitIntervalSec=600",
    "StartLimitBurst=5",
    "",
    "[Service]",
    "Type=simple",
    `ExecStart=${sdQuote(u.node)} ${sdQuote(u.projectdJs)} --project %i`,
    ...sdEnvironment(u.env),
    "Restart=on-failure",
    "RestartSec=5",
    // 75: another projectd holds the lock; 78: config or state invalid. Restarting into either only repeats it.
    "RestartPreventExitStatus=75 78",
    "TimeoutStopSec=90",
    "KillMode=mixed",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

/** What the timer runs: one check, then exit. */
export function systemdWatchdogService(u: UnitInput): string {
  return [
    "[Unit]",
    "Description=pi-projects heartbeat check (%i)",
    "",
    "[Service]",
    "Type=oneshot",
    `ExecStart=${sdQuote(u.node)} ${sdQuote(u.ppJs)} watchdog check --project %i`,
    ...sdEnvironment(u.env),
    "",
  ].join("\n");
}

export function systemdWatchdogTimer(u: UnitInput): string {
  const every = `${seconds(u.intervalMs)}s`;
  return [
    "[Unit]",
    "Description=pi-projects heartbeat check timer (%i)",
    "",
    "[Timer]",
    `OnActiveSec=${every}`,
    `OnUnitActiveSec=${every}`,
    "",
    "[Install]",
    "WantedBy=timers.target",
    "",
  ].join("\n");
}

export const systemdFiles = (u: UnitInput): Record<string, string> => ({
  "pp@.service": systemdServiceUnit(u),
  "pp-watchdog@.service": systemdWatchdogService(u),
  "pp-watchdog@.timer": systemdWatchdogTimer(u),
});

const xml = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function plist(entries: readonly string[]): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    ...entries.map((e) => `  ${e}`),
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
}

const plistArgs = (args: readonly string[]): string[] => [
  "<key>ProgramArguments</key>",
  "<array>",
  ...args.map((a) => `  <string>${xml(a)}</string>`),
  "</array>",
];

const plistEnv = (env: Readonly<Record<string, string>>): string[] =>
  Object.keys(env).length === 0
    ? []
    : [
        "<key>EnvironmentVariables</key>",
        "<dict>",
        ...Object.entries(env).flatMap(([k, v]) => [`  <key>${xml(k)}</key>`, `  <string>${xml(v)}</string>`]),
        "</dict>",
      ];

const plistLogs = (file: string): string[] => [
  "<key>StandardOutPath</key>",
  `<string>${xml(file)}</string>`,
  "<key>StandardErrorPath</key>",
  `<string>${xml(file)}</string>`,
];

/** projectd itself: restarted after a crash or kill, left alone after a clean exit 0 (`pp daemon stop`). */
export function launchdDaemonPlist(u: UnitInput): string {
  return plist([
    "<key>Label</key>",
    `<string>${xml(launchdLabels(u.projectId).daemon)}</string>`,
    ...plistArgs([u.node, u.projectdJs, "--project", u.projectId]),
    ...plistEnv(u.env),
    "<key>RunAtLoad</key>",
    "<true/>",
    "<key>KeepAlive</key>",
    "<dict>",
    "  <key>SuccessfulExit</key>",
    "  <false/>",
    "</dict>",
    "<key>ThrottleInterval</key>",
    "<integer>10</integer>",
    ...plistLogs(u.logFile),
  ]);
}

export function launchdWatchdogPlist(u: UnitInput): string {
  return plist([
    "<key>Label</key>",
    `<string>${xml(launchdLabels(u.projectId).watchdog)}</string>`,
    ...plistArgs([u.node, u.ppJs, "watchdog", "check", "--project", u.projectId]),
    ...plistEnv(u.env),
    "<key>StartInterval</key>",
    `<integer>${seconds(u.intervalMs)}</integer>`,
    ...plistLogs(u.logFile),
  ]);
}

/** Where each OS keeps per-user units; `HOME` comes from the caller's env so a test points it at a temp dir. */
export function unitDir(platform: "linux" | "darwin", env: Env, home: string): string {
  if (platform === "darwin") return join(home, "Library", "LaunchAgents");
  const xdg = env["XDG_CONFIG_HOME"];
  return join(xdg !== undefined && xdg !== "" ? xdg : join(home, ".config"), "systemd", "user");
}
