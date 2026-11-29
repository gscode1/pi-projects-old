// Spawns `pi --mode rpc` per the 03 §1.2 launch contract with a per-child agent dir (03 §1.3), an allowlisted env
// (03 §1.4), stdio [pipe, pipe, pipe, pipe] and its own pgid. Every probe runs under a temp root with its own HOME.
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import type net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { AgentChannel, type AgentChannelOpts, type ToolHandler } from "./agentch.ts";
import { killGroup, sleep, waitUntil, groupAlive } from "./ps.ts";
import { RpcClient } from "./rpc.ts";

const here = dirname(fileURLToPath(import.meta.url));
export const PROBES_ROOT = resolve(here, "../..");
export const PKG_EXT = join(PROBES_ROOT, "ext/probe-pkg/index.ts");
export const FAUX_EXT = join(PROBES_ROOT, "ext/pp-faux/index.ts");

export const PI_PIN = "1.7.0";

/** <pi_root> from the installed dependency, with the 03 §1.1 name/version check. */
export function piRoot(): string {
  let dir = dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent")));
  while (!existsSync(join(dir, "package.json"))) dir = dirname(dir);
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { name: string; version: string };
  if (pkg.name !== "@earendil-works/pi-coding-agent" || pkg.version !== PI_PIN)
    throw new Error(`pi pin mismatch: ${pkg.name}@${pkg.version}`);
  return dir;
}

export type Limits = {
  req_timeout_ms: number;
  gate_ack_timeout_ms: number;
  bash_default_timeout_s: number;
  bash_max_timeout_s: number;
  shell_kill_grace_ms: number;
};
export const DEFAULT_LIMITS: Limits = {
  req_timeout_ms: 30_000,
  gate_ack_timeout_ms: 10_000,
  bash_default_timeout_s: 600,
  bash_max_timeout_s: 1140,
  shell_kill_grace_ms: 2000,
};

export const ROLE_TOOLS = {
  coordinator: ["reply", "no_reply_needed", "decision_request", "thread_start", "memory_get", "files_list", "wake_me"],
  readonly: ["report", "ask_coordinator", "memory_get", "files_list", "wake_me", "web_fetch"],
  code: ["report", "ask_coordinator", "memory_get", "files_list", "wake_me"],
} as const;
export const BUILTINS = {
  coordinator: ["read", "grep", "find"],
  readonly: ["read", "grep", "find", "ls"],
  code: ["read", "grep", "find", "ls", "edit", "write", "bash"],
} as const;

export type Role = "coordinator" | "readonly" | "code";

export type SpawnOpts = {
  role: Role;
  /** Overrides the role's role-tool list (welcome.tool_names; bash is added for code). */
  roleTools?: string[];
  /** Overrides --tools. */
  tools?: string[];
  script?: unknown;
  probe?: Record<string, boolean>;
  limits?: Partial<Limits>;
  welcomeDelayMs?: number | "never";
  shellStart?: "ack" | "stall";
  toolHandlers?: Record<string, ToolHandler>;
  settings?: Record<string, unknown>;
  extraEnv?: Record<string, string>;
  root?: string;
  owner?: string;
  sessionFile?: string;
  extensions?: string[];
  noPackage?: boolean;
  cwd?: string;
  /** Agent-dir auth.json: "symlink" (default) to <home>/.pi/agent/auth.json, or "none". */
  auth?: "symlink" | "none";
  oauthStubUrl?: string;
  /** Extra files written into the agent dir. */
  agentFiles?: Record<string, string>;
};

export type PiChild = {
  child: ChildProcess;
  pid: number;
  rpc: RpcClient;
  ch: AgentChannel | undefined;
  root: string;
  home: string;
  agentDir: string;
  sessionDir: string;
  spawnedAt: number;
  stderr: () => string;
  exit: Promise<{ code: number | null; signal: NodeJS.Signals | null; t: number }>;
  exitInfo: { code: number | null; signal: NodeJS.Signals | null; t: number } | undefined;
};

export function newRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "pp-probe-"));
  const home = join(root, "home");
  mkdirSync(join(home, ".pi/agent"), { recursive: true, mode: 0o700 });
  writeFileSync(join(home, ".pi/agent/auth.json"), "{}", { mode: 0o600 });
  writeFileSync(
    join(home, ".pi/agent/settings.json"),
    `${JSON.stringify({ sentinel: "global settings of the temp HOME" })}\n`,
  );
  mkdirSync(join(root, "repo"), { recursive: true });
  writeFileSync(join(root, "repo/README.md"), "# probe repo\n");
  return root;
}

export function spawnPi(o: SpawnOpts): PiChild {
  const root = o.root ?? newRoot();
  const home = join(root, "home");
  const owner = o.owner ?? (o.role === "coordinator" ? "coordinator/1" : "threads/t1");
  const runToken = randomBytes(8).toString("hex");
  const agentDir = join(root, "state/agents", runToken);
  const sessionDir = join(root, "state/sessions", owner);
  mkdirSync(agentDir, { recursive: true, mode: 0o700 });
  mkdirSync(sessionDir, { recursive: true });
  if ((o.auth ?? "symlink") === "symlink") symlinkSync(join(home, ".pi/agent/auth.json"), join(agentDir, "auth.json"));
  writeFileSync(
    join(agentDir, "settings.json"),
    JSON.stringify({
      defaultProvider: "pp-faux",
      defaultModel: "faux-1",
      retry: { enabled: true, maxRetries: 1, baseDelayMs: 20, maxAgentDelayMs: 200 },
      compaction: { enabled: true },
      ...o.settings,
    }),
  );
  if (o.script !== undefined) {
    writeFileSync(join(agentDir, "faux-script.json"), JSON.stringify(o.script));
    const cursorDir = join(root, "state/testing/faux", owner);
    mkdirSync(cursorDir, { recursive: true });
    const cursor = join(cursorDir, "cursor");
    if (!existsSync(cursor)) writeFileSync(cursor, "0");
    symlinkSync(cursor, join(agentDir, "faux-cursor"));
  }
  if (o.oauthStubUrl) writeFileSync(join(agentDir, "oauth-stub.json"), JSON.stringify({ url: o.oauthStubUrl }));
  for (const [name, content] of Object.entries(o.agentFiles ?? {})) writeFileSync(join(agentDir, name), content);

  const roleTools = o.roleTools ?? [...ROLE_TOOLS[o.role]];
  const tools = o.tools ?? [...BUILTINS[o.role], ...roleTools];
  const exts = o.extensions ?? [FAUX_EXT];
  const argv = [
    join(piRoot(), "dist/bundle/cli.js"),
    "--mode",
    "rpc",
    "--offline",
    "-ne",
    ...(o.noPackage ? [] : ["-e", PKG_EXT]),
    ...exts.flatMap((e) => ["-e", e]),
    "--no-mcp",
    "-nc",
    "-ns",
    "-na",
    "--agent-dir",
    agentDir,
    "--session-dir",
    sessionDir,
    ...(o.sessionFile ? ["--session", o.sessionFile] : []),
    "--tools",
    tools.join(","),
  ];
  const env: Record<string, string> = {};
  for (const k of ["PATH", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TMPDIR"]) {
    const v = process.env[k];
    if (v !== undefined) env[k] = v;
  }
  Object.assign(env, { HOME: home, TERM: "dumb", NO_COLOR: "1" }, o.extraEnv);
  const child = spawn(process.execPath, argv, {
    cwd: o.cwd ?? join(root, "repo"),
    detached: true,
    stdio: ["pipe", "pipe", "pipe", "pipe"],
    env,
  });
  const spawnedAt = performance.now();
  if (child.pid === undefined) throw new Error("spawn failed");
  let err = "";
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (d: string) => {
    if (err.length < 200_000) err += d;
  });
  const rpc = new RpcClient(child.stdin!, child.stdout!);
  const isCode = o.role === "code";
  const chOpts: AgentChannelOpts = {
    welcome: {
      proto: "1.0",
      role: o.role === "coordinator" ? "coordinator" : "thread",
      thread_type: o.role === "coordinator" ? undefined : o.role,
      run_id: runToken,
      run_gen: 1,
      limits: { ...DEFAULT_LIMITS, ...o.limits },
      sections: {},
      tool_names: isCode && !roleTools.includes("bash") ? [...roleTools, "bash"] : roleTools,
      probe: o.probe ?? {},
    },
    welcomeDelayMs: o.welcomeDelayMs,
    shellStart: o.shellStart,
    tools: o.toolHandlers,
  };
  const ch = o.noPackage ? undefined : new AgentChannel(child.stdio[3] as net.Socket, chOpts);
  const pc: PiChild = {
    child,
    pid: child.pid,
    rpc,
    ch,
    root,
    home,
    agentDir,
    sessionDir,
    spawnedAt,
    stderr: () => err,
    exitInfo: undefined,
    exit: new Promise((res) => {
      child.once("exit", (code, signal) => {
        pc.exitInfo = { code, signal, t: performance.now() };
        res(pc.exitInfo);
      });
    }),
  };
  return pc;
}

/** Waits for the handshake (hello, ready) on fd 3. */
export async function ready(pc: PiChild, timeoutMs = 20_000): Promise<void> {
  if (!pc.ch) throw new Error("no agent channel");
  await pc.ch.waitFrame("ready", timeoutMs);
}

/** 03 §4.2 kill sequence: SIGTERM pi pid and every registered shell group, then SIGKILL after grace. */
export async function killTree(pc: PiChild, graceMs = 10_000, shells: number[] = pc.ch?.shells ?? []): Promise<void> {
  try {
    process.kill(pc.pid, "SIGTERM");
  } catch {
    // ESRCH: already gone
  }
  for (const g of shells) killGroup(g, "SIGTERM");
  const all = () => !groupAlive(pc.pid) && shells.every((g) => !groupAlive(g));
  if (!(await waitUntil(all, graceMs))) {
    killGroup(pc.pid, "SIGKILL");
    for (const g of shells) killGroup(g, "SIGKILL");
  }
  await waitUntil(all, 5000);
}

/** Best-effort cleanup at the end of a run. */
export async function dispose(pc: PiChild): Promise<void> {
  pc.rpc.close();
  pc.ch?.destroy();
  if (!pc.exitInfo) {
    killGroup(pc.pid, "SIGKILL");
    await Promise.race([pc.exit, sleep(3000)]);
  }
  for (const g of pc.ch?.shells ?? []) killGroup(g, "SIGKILL");
}

/** Sends a prompt and waits for agent_settled. */
export async function promptSettle(
  pc: PiChild,
  message: string,
  timeoutMs = 20_000,
): Promise<{ response: Record<string, unknown>; from: number }> {
  const from = pc.rpc.log.length;
  const response = await pc.rpc.call({ type: "prompt", message }, timeoutMs);
  if (response.success === true) await pc.rpc.waitType("agent_settled", timeoutMs, from);
  return { response, from };
}
