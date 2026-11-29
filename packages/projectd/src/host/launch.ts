// The child launch contract, local half (03 §1.1-§1.4): `<pi_root>`, argv, the pi env allowlist and the per-child
// agent dir (02 §6.3). Built here by projectd and handed to `ChildHost.spawn` as a `SpawnSpec`.

import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PI_PIN } from "../version.ts";
import type { Role, ThreadType } from "./types.ts";

export const PI_PACKAGE = "@earendil-works/pi-coding-agent";

export class PiPinError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PiPinError";
  }
}

/**
 * `<pi_root>` (03 §1.1): resolve the bundled dependency (→ `dist/index.js`; `exports` hides `package.json`), walk up
 * to the first `package.json`, and refuse unless it is pi at the pin.
 */
export function resolvePiRoot(resolve: (specifier: string) => string = (s) => import.meta.resolve(s)): string {
  let url: string;
  try {
    url = resolve(PI_PACKAGE);
  } catch (e) {
    throw new PiPinError(`cannot resolve ${PI_PACKAGE}: ${e instanceof Error ? e.message : String(e)}`);
  }
  let dir = dirname(fileURLToPath(url));
  while (!existsSync(join(dir, "package.json"))) {
    const up = dirname(dir);
    if (up === dir) throw new PiPinError(`no package.json above ${PI_PACKAGE}`);
    dir = up;
  }
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { name?: unknown; version?: unknown };
  if (pkg.name !== PI_PACKAGE || pkg.version !== PI_PIN) {
    throw new PiPinError(`${dir} is ${String(pkg.name)}@${String(pkg.version)}, expected ${PI_PACKAGE}@${PI_PIN}`);
  }
  return dir;
}

/** Never the `~/.pi/agent/bin/pi` launcher: its pid is not the node pid (F14). */
export function piEntry(piRoot: string): string {
  return join(piRoot, "dist", "bundle", "cli.js");
}

/** pi built-ins per role (03 §1.2). `bash` in `code` is the package's override (03 §2.1). */
export const BUILTIN_TOOLS = {
  coordinator: ["read", "grep", "find"],
  readonly: ["read", "grep", "find", "ls"],
  code: ["read", "grep", "find", "ls", "edit", "write", "bash"],
} as const;

/** Role tools per role (03 §2.3, 04 §1.2). */
export const ROLE_TOOLS = {
  coordinator: [
    "reply",
    "no_reply_needed",
    "decision_request",
    "decision_close",
    "thread_start",
    "thread_send",
    "thread_read",
    "thread_list",
    "thread_restart",
    "thread_cancel",
    "thread_close",
    "memory_get",
    "memory_set",
    "memory_delete",
    "files_list",
    "files_read",
    "wake_me",
    "checklist_set",
  ],
  readonly: [
    "memory_get",
    "files_list",
    "files_read",
    "files_put",
    "report",
    "ask_coordinator",
    "propose_fact",
    "wake_me",
    "checklist_set",
    "web_fetch",
  ],
  code: [
    "memory_get",
    "files_list",
    "files_read",
    "files_put",
    "report",
    "ask_coordinator",
    "propose_fact",
    "wake_me",
    "checklist_set",
  ],
} as const;

export type LaunchRole = "coordinator" | ThreadType;

export function launchRole(role: Role, threadType?: ThreadType): LaunchRole {
  if (role === "coordinator") return "coordinator";
  if (threadType === undefined) throw new RangeError("a thread needs a thread type");
  return threadType;
}

/** The exact `--tools` set; check §1.6.3 compares `ready.active_tools` with it. */
export function toolsFor(role: LaunchRole): string[] {
  return [...BUILTIN_TOOLS[role], ...ROLE_TOOLS[role]];
}

export interface ArgvInput {
  role: LaunchRole;
  /** The pi package (`-e`), loaded in every child. */
  ppPackage: string;
  /** Test builds only (`PP_TEST_EXTENSIONS`, 04 §8.2): extra `-e` extensions. */
  testExtensions?: readonly string[];
  agentDir: string;
  sessionDir: string;
  /** Resume only. */
  sessionFile?: string;
}

/** 03 §1.2: identical flags for every role; only `--tools` differs. `--offline` (D80) and `--no-mcp` (D45) always. */
export function buildArgv(i: ArgvInput): string[] {
  return [
    "--mode",
    "rpc",
    "--offline",
    "-ne",
    "-e",
    i.ppPackage,
    ...(i.testExtensions ?? []).flatMap((e) => ["-e", e]),
    "--no-mcp",
    "-nc",
    "-ns",
    "-na",
    "--agent-dir",
    i.agentDir,
    "--session-dir",
    i.sessionDir,
    ...(i.sessionFile === undefined ? [] : ["--session", i.sessionFile]),
    "--tools",
    toolsFor(i.role).join(","),
  ];
}

/** 03 §1.4: copied from projectd's env when present, nothing else. */
export const PI_ENV_KEYS = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "TMPDIR",
] as const;

/** Never in a child's env, whatever the config names (03 §1.4). */
const FORBIDDEN = /^(PP_|PI_)|^(XDG_RUNTIME_DIR|NODE_OPTIONS|DBUS_SESSION_BUS_ADDRESS)$/;

export interface EnvInput {
  /** `auth.source` (D33). With `env`, the `auth.env_keys` names are added. */
  authSource: "auth.json" | "env";
  authEnvKeys?: readonly string[];
  /** `threads.ssh_agent` for a `code` thread (D34). */
  sshAgent?: boolean;
}

/** pi's process env (03 §1.4). The bash env is a separate, narrower allowlist applied by the package (03 §2.1). */
export function buildChildEnv(env: Readonly<Record<string, string | undefined>>, i: EnvInput): Record<string, string> {
  const out: Record<string, string> = {};
  const copy = (k: string) => {
    const v = env[k];
    if (v !== undefined && !FORBIDDEN.test(k)) out[k] = v;
  };
  for (const k of PI_ENV_KEYS) copy(k);
  if (i.authSource === "env") for (const k of i.authEnvKeys ?? []) copy(k);
  if (i.sshAgent === true) copy("SSH_AUTH_SOCK");
  out["TERM"] = "dumb";
  out["NO_COLOR"] = "1";
  return out;
}

/** The operator's own pi agent dir, as pi resolves it: `PI_CODING_AGENT_DIR`, else `~/.pi/agent`. */
export function operatorPiAgentDir(env: Readonly<Record<string, string | undefined>>): string {
  const override = env["PI_CODING_AGENT_DIR"];
  if (override !== undefined && override !== "") return override;
  return join(env["HOME"] ?? homedir(), ".pi", "agent");
}

export class AgentDirError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentDirError";
  }
}

export interface AgentDirInput {
  /** `<state>/agents/<run_token>`; must not exist yet. */
  agentDir: string;
  /** The operator's pi agent dir (`operatorPiAgentDir`). */
  piAgentDir: string;
  /** Written fresh as `settings.json`, never copied from the operator's settings (03 §1.3). */
  settings: Readonly<Record<string, unknown>>;
}

/**
 * Creates the per-child agent dir (02 §6.3, 03 §1.3): `auth.json` as an absolute symlink to the operator's file (never
 * a copy, so pi's lock and OAuth refresh stay shared, D14), `models.json` and `bin` symlinked when they exist, a fresh
 * `settings.json`, and never an `mcp.json`. Throws `AgentDirError` when `auth.json` does not resolve: no spawn then.
 */
export function prepareAgentDir(i: AgentDirInput): void {
  const auth = join(i.piAgentDir, "auth.json");
  if (!existsSync(auth)) throw new AgentDirError(`${auth} does not exist (run pi auth login)`);
  mkdirSync(dirname(i.agentDir), { recursive: true, mode: 0o700 });
  mkdirSync(i.agentDir, { mode: 0o700 });
  symlinkSync(auth, join(i.agentDir, "auth.json"));
  for (const name of ["models.json", "bin"]) {
    const target = join(i.piAgentDir, name);
    if (existsSync(target)) symlinkSync(target, join(i.agentDir, name));
  }
  writeFileSync(join(i.agentDir, "settings.json"), `${JSON.stringify(i.settings, null, 2)}\n`, { mode: 0o600 });
  if (!existsSync(join(i.agentDir, "auth.json"))) throw new AgentDirError(`auth.json symlink in ${i.agentDir} dangles`);
}

/**
 * The per-role `settings.json` template (03 §1.3): the model map's default model, pi's retry settings (short in test
 * builds, D78) and `compaction.enabled: true` (D14: never toggled over RPC).
 */
export function childSettings(model: string, opts: { shortRetries: boolean }): Record<string, unknown> {
  const slash = model.indexOf("/");
  if (slash <= 0 || slash === model.length - 1) throw new RangeError(`model ${model} is not <provider>/<id>`);
  return {
    defaultProvider: model.slice(0, slash),
    defaultModel: model.slice(slash + 1),
    retry: opts.shortRetries
      ? { enabled: true, maxRetries: 1, baseDelayMs: 20, maxAgentDelayMs: 200 }
      : { enabled: true },
    compaction: { enabled: true },
  };
}
