// State layout (02 §6.1). Tests point XDG_DATA_HOME / XDG_CONFIG_HOME at a temp dir (AGENTS.md), so both are
// honoured on every OS; without them the platform defaults apply.

import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type Env = Readonly<Record<string, string | undefined>>;

const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export function isProjectId(id: string): boolean {
  return PROJECT_ID.test(id);
}

/** `$XDG_DATA_HOME/pi-projects` (macOS without XDG_DATA_HOME: `~/Library/Application Support/pi-projects`). */
export function dataRoot(env: Env): string {
  const xdg = env["XDG_DATA_HOME"];
  if (xdg !== undefined && xdg !== "") return join(xdg, "pi-projects");
  const home = env["HOME"] ?? homedir();
  if (process.platform === "darwin") return join(home, "Library", "Application Support", "pi-projects");
  return join(home, ".local", "share", "pi-projects");
}

/** `$XDG_CONFIG_HOME/pi-projects/config.toml`, the global config file of 04 §6. */
export function globalConfigFile(env: Env): string {
  const xdg = env["XDG_CONFIG_HOME"];
  const base = xdg !== undefined && xdg !== "" ? xdg : join(env["HOME"] ?? homedir(), ".config");
  return join(base, "pi-projects", "config.toml");
}

export interface StatePaths {
  dataRoot: string;
  indexDb: string;
  stateDir: string;
  projectDb: string;
  configToml: string;
  instructions: string;
  files: string;
  sessions: string;
  agents: string;
  backups: string;
  logs: string;
  projectdLog: string;
  /** Touched on every on-time tick; `pp watchdog check` reads its mtime (04 §7.4). */
  heartbeat: string;
  /** One JSON line per action `pp watchdog check` took (04 §7.4). */
  watchdogLog: string;
}

export function statePaths(root: string, projectId: string): StatePaths {
  if (!isProjectId(projectId)) throw new RangeError(`invalid project id ${JSON.stringify(projectId)}`);
  const stateDir = join(root, projectId);
  const logs = join(stateDir, "logs");
  return {
    dataRoot: root,
    indexDb: join(root, "index.db"),
    stateDir,
    projectDb: join(stateDir, "project.db"),
    configToml: join(stateDir, "config.toml"),
    instructions: join(stateDir, "instructions.md"),
    files: join(stateDir, "files"),
    sessions: join(stateDir, "sessions"),
    agents: join(stateDir, "agents"),
    backups: join(stateDir, "backups"),
    logs,
    projectdLog: join(logs, "projectd.jsonl"),
    heartbeat: join(stateDir, "heartbeat"),
    watchdogLog: join(logs, "watchdog.jsonl"),
  };
}

/** Creates the state dir tree with the 0700 mode of 02 §6.1. */
export function ensureStateDirs(p: StatePaths): void {
  mkdirSync(p.dataRoot, { recursive: true, mode: 0o700 });
  for (const dir of [p.stateDir, p.files, p.sessions, p.agents, p.backups, p.logs]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
}
