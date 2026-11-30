// What the operator-verb methods share (D194-D197): the card env (store, ops, config, wake-ups) plus the live pieces
// only `main.ts` holds. Built once the workspace service and the thread scheduler exist; until then a request gets
// `E_UNAVAILABLE`.

import { PpError } from "@pp/protocol";
import type { CardEnv } from "../cards/env.ts";
import type { EffectiveConfig } from "../config/load.ts";
import type { StatePaths } from "../store/layout.ts";
import type { ThreadScheduler } from "../thread/scheduler.ts";
import type { WorkspaceService } from "../workspace/service.ts";

export interface OperatorVerbEnv extends CardEnv {
  config: EffectiveConfig;
  /** Absent for an unregistered project and in `safe` mode (no coordinator, no threads). */
  workspace?: WorkspaceService | undefined;
  threads: () => Pick<ThreadScheduler, "kick" | "actor"> | undefined;
  paths: Pick<StatePaths, "logs" | "projectdLog" | "instructions">;
  /** The effective config for these `settings` rows: files, env and flags as at startup; throws `ConfigError`. */
  buildConfig: (settings: { key: string; value: string }[]) => EffectiveConfig;
  /** Runs a post-commit task; a failure is logged (the effect records its own outcome). Tests await them. */
  background: (what: string, task: Promise<unknown>) => void;
}

/** The env, or `E_UNAVAILABLE` while projectd is still starting. */
export type EnvSource = () => OperatorVerbEnv | undefined;

export function envOf(source: EnvSource): OperatorVerbEnv {
  const env = source();
  if (env === undefined) throw new PpError("E_UNAVAILABLE", "projectd is still starting; try again");
  return env;
}

export function workspaceOf(env: OperatorVerbEnv): WorkspaceService {
  if (env.workspace === undefined) {
    throw new PpError(
      "E_UNAVAILABLE",
      "this project has no workspace service (unregistered, or projectd is in safe mode)",
    );
  }
  return env.workspace;
}
