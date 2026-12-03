// The best-effort `tool_call` path guard (03 §2.2, #56): `read`/`edit`/`write` of the project state dir or `~/.pi`, and
// `bash` text naming `pp`, the operator socket (`op.sock`) or the state dir, are blocked. It is a speed bump for a
// misled model, not a control: `bash` can reach any path by another spelling, and the threat model does not rely on
// it (03 §5). Children reach the store only through the agent channel; this keeps the obvious paths obvious.
//
// The state dir is not in `welcome`: it is the grandparent of the child's agent dir (`<state>/agents/<run_token>`,
// 02 §6.1), which pi exports as `getAgentDir()`. Any other agent dir layout (a dev run) protects `~/.pi` only.
// Paths are compared lexically, as pi resolves them (`resolveToCwd`): the package does not touch the filesystem
// (AGENTS.md), so a symlink into a protected dir evades the guard like any `bash` spelling does.

import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";

export interface GuardRoots {
  /** Protected dirs; compared case-insensitively on macOS (APFS default). */
  dirs: readonly string[];
  /** Literal state-dir paths that `bash` text must not contain. */
  bashPaths: readonly string[];
}

export const PATH_GUARD_REASON =
  "E_PROTECTED_PATH: the project state dir, the operator socket, pp and ~/.pi are off limits. Use the project tools " +
  "(files_read, memory_get) instead; if the task needs this path, say so.";

/**
 * `pp` as a word that is not part of a longer name (`pp-faux`, `app.pp`, a `pp-<uid>` temp dir), and the operator
 * socket's file name (its dir varies by OS, 02 §6.1). Not `\bpp\b`, which also matches `pp-x` (D91).
 */
const BASH_PATTERNS: readonly RegExp[] = [/(?<![\w.-])pp(?![\w.-])/, /\bop\.sock\b/];

const PATH_TOOLS = new Set(["read", "edit", "write"]);

/**
 * macOS links `/var`, `/tmp` and `/etc` to `/private/...`, and pi's cwd is the resolved form, so a relative path can
 * resolve to either spelling of a root. A lexical stand-in for `realpath`, which the package may not call.
 */
function aliases(path: string): string[] {
  const m = /^\/private(\/(?:var|tmp|etc)(?:\/.*)?)$/.exec(path);
  if (m?.[1] !== undefined) return [path, m[1]];
  return /^\/(?:var|tmp|etc)(?:\/|$)/.test(path) ? [path, `/private${path}`] : [path];
}

/** The roots for a child whose agent dir is `agentDir` and whose home is `home`. */
export function guardRoots(agentDir: string, home: string): GuardRoots {
  const dirs = aliases(resolve(home, ".pi"));
  const bashPaths: string[] = [];
  if (basename(dirname(agentDir)) === "agents") {
    const state = aliases(resolve(dirname(dirname(agentDir))));
    dirs.push(...state);
    bashPaths.push(...state);
  }
  return { dirs, bashPaths };
}

const fold = (p: string, caseless: boolean): string => (caseless ? p.toLowerCase() : p);

function isUnder(path: string, dir: string, caseless: boolean): boolean {
  const p = fold(path, caseless);
  const d = fold(dir, caseless);
  return p === d || p.startsWith(d.endsWith(sep) ? d : d + sep);
}

/** pi's own resolution (`resolveToCwd`): a leading `@` is dropped, `~` is the home dir, relative is against cwd. */
export function resolveToolPath(raw: string, cwd: string, home: string): string {
  let p = raw.startsWith("@") ? raw.slice(1) : raw;
  if (p === "~") p = home;
  else if (p.startsWith("~/")) p = join(home, p.slice(2));
  return isAbsolute(p) ? resolve(p) : resolve(cwd, p);
}

export interface GuardInput {
  toolName: string;
  input: unknown;
  cwd: string;
  home: string;
  /** Defaults to the host: macOS file systems are case-insensitive by default. */
  caseless?: boolean;
}

/** True when the call must be blocked. */
export function isProtectedCall(g: GuardInput, roots: GuardRoots): boolean {
  const caseless = g.caseless ?? process.platform === "darwin";
  const input = typeof g.input === "object" && g.input !== null ? (g.input as Record<string, unknown>) : {};
  if (PATH_TOOLS.has(g.toolName)) {
    const raw = input["path"];
    if (typeof raw !== "string" || raw === "") return false;
    const abs = resolveToolPath(raw, g.cwd, g.home);
    return roots.dirs.some((d) => isUnder(abs, d, caseless));
  }
  if (g.toolName === "bash") {
    const command = input["command"];
    if (typeof command !== "string") return false;
    if (BASH_PATTERNS.some((re) => re.test(command))) return true;
    const text = fold(command, caseless);
    return roots.bashPaths.some((p) => text.includes(fold(p, caseless)));
  }
  return false;
}
