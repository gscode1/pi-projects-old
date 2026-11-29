// Repository context files (03 §1.5, D36, P25). pi's own loader is off (`-nc`); projectd reads the same files in
// pi's order and sends them raw in `welcome.sections.repo_context`, and the package fences them. Unlike pi, only
// directories from the repo root down to cwd are read (never the user's agent dir or anything above the repo), and
// a symlink is skipped, so a planted `AGENTS.md -> ~/.pi/agent/auth.json` cannot pull a secret into a prompt.

import { lstatSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

/** pi 1.7.0's candidates per directory, first match wins (resource-loader.js `loadContextFileFromDir`). */
export const CONTEXT_FILE_NAMES = ["AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"] as const;

function isWithin(root: string, p: string): boolean {
  return p === root || p.startsWith(root.endsWith(sep) ? root : root + sep);
}

function contextFileIn(dir: string): string | undefined {
  for (const name of CONTEXT_FILE_NAMES) {
    const p = join(dir, name);
    try {
      if (lstatSync(p).isFile()) return p;
    } catch {
      // missing or unreadable: try the next candidate, as pi does
    }
  }
  return undefined;
}

/** Truncates to at most `maxBytes` of UTF-8 without splitting a character. */
function capUtf8(s: string, maxBytes: number): { text: string; cut: boolean } {
  const buf = Buffer.from(s, "utf8");
  if (buf.length <= maxBytes) return { text: s, cut: false };
  let end = maxBytes;
  // Step back over continuation bytes (10xxxxxx) so the cut lands on a character boundary.
  while (end > 0 && ((buf[end] ?? 0) & 0xc0) === 0x80) end--;
  return { text: buf.subarray(0, end).toString("utf8"), cut: true };
}

/**
 * The context files from `root` down to `cwd`, outermost first (pi's order), each under a `## <path>` heading
 * relative to `root`, capped at `maxBytes` in total (`threads.repo_context_max`, 32 KiB). A `cwd` outside `root` reads
 * `cwd` only. Empty when there is none.
 */
export function readRepoContext(cwd: string, root: string, maxBytes: number): string {
  const top = resolve(root);
  let dir = resolve(cwd);
  const dirs: string[] = [];
  if (!isWithin(top, dir)) dirs.push(dir);
  else {
    for (;;) {
      dirs.unshift(dir);
      if (dir === top) break;
      const up = dirname(dir);
      if (up === dir) break;
      dir = up;
    }
  }
  const parts: string[] = [];
  for (const d of dirs) {
    const p = contextFileIn(d);
    if (p === undefined) continue;
    let content: string;
    try {
      content = readFileSync(p, "utf8");
    } catch {
      continue;
    }
    if (content.charCodeAt(0) === 0xfeff) content = content.slice(1); // BOM, as pi strips it
    parts.push(`## ${relative(top, p) || p}\n${content.trimEnd()}`);
  }
  if (parts.length === 0) return "";
  const { text, cut } = capUtf8(parts.join("\n\n"), maxBytes);
  return cut ? `${text}\n[truncated: repository context is capped at ${maxBytes} bytes]` : text;
}
