// The bash override (03 §2.1), for roles with `bash` only. It replaces pi's built-in `bash` by name (extensions.md
// "Overriding Built-in Tools", F6) and is a policy layer, not an exec boundary: every model `bash` call runs in a
// detached shell group that projectd has registered before the command starts (D35), with an allowlisted env and a
// clamped timeout. The groups are killed on agent-channel EOF before the factory exits the child (FB5), on
// `session_shutdown` and on `process.on("exit")`; projectd's registry kill stays authoritative (S8).

import {
  type BashToolOptions,
  createBashToolDefinition,
  getShellConfig,
  isToolCallEventType,
} from "@earendil-works/pi-coding-agent";
import type { PackageContext } from "../context.ts";
import { bashEnvKeys, pickEnv } from "./env.ts";
import { type GroupKill, ShellGroups } from "./groups.ts";
import { clampTimeout, ppBashOperations, type ShellConfig } from "./operations.ts";

export interface BashDeps {
  /** T1 substitutes a shell config (the stdin-transport refusal). */
  shellConfig?: () => ShellConfig;
  /** T1 keeps the real `process.on("exit")` free of test listeners. */
  onProcessExit?: (fn: () => void) => void;
  kill?: GroupKill;
}

/** Registers the override and its hooks when `welcome.tool_names` has `bash`; returns the shell groups it holds. */
export function installBash(ctx: PackageContext, deps: BashDeps = {}): ShellGroups | undefined {
  const { pi, channel, welcome } = ctx;
  if (!welcome.tool_names.includes("bash")) return undefined;
  const limits = welcome.limits;
  const groups = new ShellGroups(deps.kill);
  const killAll = () => groups.killAll();

  // 03 §2.1 step 4: runs before the factory's own EOF listener, which exits the process (FB5).
  channel.onEof(killAll);
  // Step 5: pi's SIGTERM handler kills only its private tracker, which these shells are not in.
  pi.on("session_shutdown", killAll);
  (deps.onProcessExit ?? ((fn) => process.on("exit", fn)))(killAll);

  const envKeys = bashEnvKeys(welcome);
  const options: BashToolOptions = {
    // No `PI_SESSION_*` in the shell, and no prompt guideline pointing the model at them.
    exposeSessionEnvironment: false,
    spawnHook: (c) => ({ ...c, env: pickEnv(c.env, envKeys) }),
  };
  const base = createBashToolDefinition(process.cwd(), options);
  pi.registerTool({
    ...base,
    // Per call (D81): `BashOperations.exec` has no tool call id, so each call gets operations bound to its own.
    async execute(toolCallId, params, signal, onUpdate, toolCtx) {
      const def = createBashToolDefinition(toolCtx.cwd, {
        ...options,
        operations: ppBashOperations(
          { channel, limits, groups, shellConfig: deps.shellConfig ?? (() => getShellConfig()) },
          toolCallId,
        ),
      });
      // The `tool_call` hook below has clamped already; this repeats it for a call that reaches execute otherwise.
      const timeout = clampTimeout(params.timeout, limits);
      const call = { ...params };
      if (timeout === undefined) delete call.timeout;
      else call.timeout = timeout;
      return def.execute(toolCallId, call, signal, onUpdate, toolCtx);
    },
  });

  // 03 §2.1 timeout clamp [spike S7], D278: an explicit `timeout` becomes `min(timeout, T_max)`; an invalid or absent
  // one is removed, so there is no default timeout. Set before pi validates and runs the call.
  pi.on("tool_call", (event) => {
    if (!isToolCallEventType("bash", event)) return undefined;
    const timeout = clampTimeout(event.input.timeout, limits);
    if (timeout === undefined) delete event.input.timeout;
    else event.input.timeout = timeout;
    return undefined;
  });
  // projectd's `shell_stop` (D278): the call whose group it names is stopped and fails with the stuck message.
  channel.on("shell_stop", (p) => {
    const { pgid, quiet_s: quietS } = p as { pgid?: unknown; quiet_s?: unknown };
    if (typeof pgid === "number") groups.stop(pgid, typeof quietS === "number" ? quietS : undefined);
  });
  return groups;
}
