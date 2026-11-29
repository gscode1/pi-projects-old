// Where `pp` finds projectd's operator socket (02 §6.1, 03 §3.3) and keeps its reply cursor (04 §3).

import { homedir } from "node:os";
import { join } from "node:path";
import { operatorSocketPath } from "@pp/protocol";

export type Env = Readonly<Record<string, string | undefined>>;

/** `--socket` / `PP_SOCKET` win (a forwarded socket, D23); else the path projectd computes for the project. */
export function socketPathFor(projectId: string, env: Env, flag?: string): string {
  if (flag !== undefined && flag !== "") return flag;
  const fromEnv = env["PP_SOCKET"];
  if (fromEnv !== undefined && fromEnv !== "") return fromEnv;
  return operatorSocketPath({ platform: process.platform, env, uid: process.getuid?.() ?? 0, projectId });
}

/** `$XDG_STATE_HOME/pi-projects/<project-id>/cursor` (default `~/.local/state`); one cursor per client host. */
export function cursorFilePath(projectId: string, env: Env): string {
  const xdg = env["XDG_STATE_HOME"];
  const base = xdg !== undefined && xdg !== "" ? xdg : join(env["HOME"] ?? homedir(), ".local", "state");
  return join(base, "pi-projects", projectId, "cursor");
}
