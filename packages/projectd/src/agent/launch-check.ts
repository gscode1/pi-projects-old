// The launch contract check, 03 §1.6 checks 3-5 (01 T3/K2, `run_state=launching`): after a valid `ready`, the child's
// tools, its `bash` source, its model and session and its command list must be exactly what projectd launched. The
// expected values come from the `SpawnSpec` itself (`launchContract`), so the check compares the child with the argv
// it was given, not with a second copy of the role table. The checks are pure; `checkLaunch` adds the two RPC reads
// and `launchHandshake` is the one call point the coordinator and thread actors use. A failure is
// `launch_rejected{reason}`; the caller kills (03 §4.2), audits (`launchRejectedAudit`) and takes 01 T4.

import { realpathSync } from "node:fs";
import { sep } from "node:path";
import type { ReadyPayload } from "@pp/protocol";
import type { BackendCommand, BackendState, ChildBackend } from "../backend/types.ts";
import { type LaunchRole, launchRole } from "../host/launch.ts";
import type { SpawnSpec } from "../host/types.ts";
import type { AgentChannel } from "./channel.ts";
import { type HandshakeExpect, type HandshakeResult, runHandshake, type WelcomeBody } from "./handshake.ts";

export type LaunchCheckReason =
  /** Check 3: `ready.active_tools` differs from `--tools`, a role invariant broke, or a tool has a foreign source. */
  | "tools"
  /** Check 4: `bash` is not the package's override (F6, S10b). */
  | "bash_source"
  /** Check 5: `get_state` shows another model (pi's silent fallback, S5). */
  | "model"
  /** Check 5: the child is streaming, has no session file, or one outside the session dir (or `get_state` failed). */
  | "state"
  /** Check 5: `get_commands` lists a skill or prompt template (or failed). */
  | "commands";

export interface LaunchRejection {
  reason: LaunchCheckReason;
  detail: string;
}

/** What one child must show before its first prompt. */
export interface LaunchContract {
  role: LaunchRole;
  /** The exact `--tools` set. */
  tools: readonly string[];
  /** The pi package (`-e`), as passed and resolved: pi reports an extension tool's `sourceInfo.path` as one of them. */
  packageSources: readonly string[];
  /** Test builds only: the declared test extensions (`PP_TEST_EXTENSIONS`), also as passed and resolved. */
  testExtensionSources: readonly string[];
  /** `<provider>/<id>` from the model map. */
  model: string;
  /** The session dir, as passed and resolved. */
  sessionDirs: readonly string[];
}

/** Built-ins per role that are never active outside `code` (03 §1.6 check 3). */
const WRITE_TOOLS = ["bash", "edit", "write"] as const;
const BUILTIN_SOURCE = /^<?builtin:[a-z_]+>?$/;

function argValue(argv: readonly string[], flag: string): string | undefined {
  const at = argv.indexOf(flag);
  return at < 0 ? undefined : argv[at + 1];
}

function withReal(path: string): string[] {
  try {
    const real = realpathSync(path);
    return real === path ? [path] : [path, real];
  } catch {
    return [path];
  }
}

/** The contract of a spawned child, read from its own argv (03 §1.2: the first `-e` is the package, the rest are test extensions). */
export function launchContract(spec: SpawnSpec, model: string): LaunchContract {
  const tools = argValue(spec.argv, "--tools");
  if (tools === undefined) throw new RangeError("spawn spec has no --tools");
  const extensions = spec.argv.flatMap((a, i) =>
    a === "-e" && i + 1 < spec.argv.length ? [spec.argv[i + 1] ?? ""] : [],
  );
  const [pkg, ...test] = extensions;
  if (pkg === undefined) throw new RangeError("spawn spec loads no package (-e)");
  return {
    role: launchRole(spec.role, spec.threadType),
    tools: tools.split(","),
    packageSources: withReal(pkg),
    testExtensionSources: test.flatMap(withReal),
    model,
    sessionDirs: withReal(spec.sessionDir),
  };
}

const sameSet = (a: readonly string[], b: readonly string[]): boolean =>
  new Set(a).size === a.length && new Set(a).size === new Set(b).size && a.every((x) => b.includes(x));

/** Checks 3 and 4 on the `ready` frame. Null when it passes. */
export function checkReady(ready: ReadyPayload, c: LaunchContract): LaunchRejection | null {
  const active = ready.active_tools;
  if (!sameSet(active, c.tools)) {
    const missing = c.tools.filter((t) => !active.includes(t));
    const extra = active.filter((t) => !c.tools.includes(t));
    return {
      reason: "tools",
      detail: `active tools differ from --tools: missing [${missing.join(",")}], extra [${extra.join(",")}]`,
    };
  }
  const mcp = active.find((t) => t.startsWith("mcp__"));
  if (mcp !== undefined) return { reason: "tools", detail: `${mcp} is active; no role has MCP tools` };
  if (c.role !== "code") {
    const w = active.find((t) => (WRITE_TOOLS as readonly string[]).includes(t));
    if (w !== undefined) return { reason: "tools", detail: `${w} is active in a ${c.role} child` };
  }
  // Every registered tool, active or not, is pi's own, the package's or a declared test extension's (plan M3-5).
  const known = [...c.packageSources, ...c.testExtensionSources];
  const foreign = ready.tools.find((t) => !BUILTIN_SOURCE.test(t.source) && !known.includes(t.source));
  if (foreign !== undefined) {
    return { reason: "tools", detail: `tool ${foreign.name} comes from ${foreign.source}, not pi or the package` };
  }
  if (active.includes("bash")) {
    const bash = ready.tools.filter((t) => t.name === "bash");
    if (bash.length !== 1 || !c.packageSources.includes(bash[0]?.source ?? "")) {
      return {
        reason: "bash_source",
        detail: `bash comes from ${bash.map((t) => t.source).join(", ") || "nowhere"}, not the package`,
      };
    }
  }
  return null;
}

const under = (file: string, dirs: readonly string[]): boolean =>
  dirs.some((d) => file.startsWith(d.endsWith(sep) ? d : d + sep));

/** Check 5 on RPC `get_state` and `get_commands`. Null when both pass. */
export function checkState(
  state: BackendState,
  commands: readonly BackendCommand[],
  c: LaunchContract,
): LaunchRejection | null {
  if (state.model !== c.model) {
    return { reason: "model", detail: `get_state model ${String(state.model)}, expected ${c.model}` };
  }
  if (state.isStreaming) return { reason: "state", detail: "child is streaming before its first prompt" };
  if (state.sessionFile === null || !under(state.sessionFile, c.sessionDirs)) {
    return {
      reason: "state",
      detail: `session file ${String(state.sessionFile)} is not under ${c.sessionDirs[0] ?? "?"}`,
    };
  }
  const bad = commands.find((x) => x.source === "skill" || x.source === "prompt");
  if (bad !== undefined) return { reason: "commands", detail: `get_commands lists ${bad.source} ${bad.name}` };
  return null;
}

export type LaunchCheckResult = { ok: true } | ({ ok: false } & LaunchRejection);

/** Checks 3-5: the `ready` frame, then `get_state` and `get_commands` over RPC. */
export async function checkLaunch(
  backend: Pick<ChildBackend, "getState" | "getCommands">,
  ready: ReadyPayload,
  c: LaunchContract,
): Promise<LaunchCheckResult> {
  const r = checkReady(ready, c);
  if (r !== null) return { ok: false, ...r };
  let state: BackendState;
  let commands: BackendCommand[];
  try {
    state = await backend.getState();
  } catch (e) {
    return { ok: false, reason: "state", detail: e instanceof Error ? e.message : String(e) };
  }
  try {
    commands = await backend.getCommands();
  } catch (e) {
    return { ok: false, reason: "commands", detail: e instanceof Error ? e.message : String(e) };
  }
  const s = checkState(state, commands, c);
  return s === null ? { ok: true } : { ok: false, ...s };
}

/**
 * The whole pre-first-prompt guard (03 §1.6 checks 1-5): the D60 handshake, then the launch contract check. Only an
 * `ok` result lets the caller dispatch (01 T3 `launching` → `dispatching`, coordinator K2). `signal` is the start
 * window (R0); it bounds the handshake, and the RPC reads answer at once from an idle child.
 */
export async function launchHandshake(
  channel: AgentChannel,
  backend: Pick<ChildBackend, "getState" | "getCommands">,
  expect: HandshakeExpect,
  welcome: WelcomeBody,
  contract: LaunchContract,
  opts: { signal?: AbortSignal } = {},
): Promise<HandshakeResult> {
  const hs = await runHandshake(channel, expect, welcome, opts);
  if (!hs.ok) return hs;
  const check = await checkLaunch(backend, hs.ready, contract);
  return check.ok ? hs : { ok: false, reason: check.reason, detail: check.detail };
}
