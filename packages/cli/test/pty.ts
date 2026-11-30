// Dev-only PTY harness (M6-4): runs the test-build `pp` under a real pseudo-terminal with `node-pty`, drains its output
// continuously (a full pty buffer would block the child), and lets a test wait for text, type, and read the exit code.
// `node-pty` is a root devDependency and is never part of a release bundle.

import { chmodSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { inject, onTestFinished } from "vitest";
import type * as NodePty from "node-pty";

const require = createRequire(import.meta.url);

/** pnpm unpacks the prebuilt `spawn-helper` without its exec bit on some installs; `posix_spawnp` then fails. */
export function ensureHelperExecutable(): void {
  const root = dirname(require.resolve("node-pty/package.json"));
  for (const dir of [`${process.platform}-${process.arch}`]) {
    const helper = join(root, "prebuilds", dir, "spawn-helper");
    if (existsSync(helper)) chmodSync(helper, 0o755);
  }
}

export interface PtyRun {
  /** Everything the program wrote to its terminal so far, raw. */
  output(): string;
  write(text: string): void;
  waitFor(needle: string | RegExp, ms?: number): Promise<void>;
  exit: Promise<{ exitCode: number; signal: number | undefined }>;
}

export function runPty(args: string[], env: Record<string, string>, cwd: string): PtyRun {
  ensureHelperExecutable();
  const pty = require("node-pty") as typeof NodePty;
  const term: NodePty.IPty = pty.spawn(process.execPath, [inject("ppBin"), ...args], {
    name: "xterm-256color",
    cols: 120,
    rows: 40,
    cwd,
    env,
  });
  let out = "";
  term.onData((d) => (out += d));
  const exit = new Promise<{ exitCode: number; signal: number | undefined }>((resolve) =>
    term.onExit((e) => resolve({ exitCode: e.exitCode, signal: e.signal })),
  );
  onTestFinished(() => {
    try {
      term.kill();
    } catch {
      // Already gone.
    }
  });
  return {
    output: () => out,
    write: (t) => term.write(t),
    exit,
    async waitFor(needle, ms = 20_000) {
      const hit = (): boolean => (typeof needle === "string" ? out.includes(needle) : needle.test(out));
      const until = Date.now() + ms;
      while (!hit()) {
        if (Date.now() > until) throw new Error(`pty: no ${String(needle)} within ${ms} ms; output so far:\n${out}`);
        await new Promise((r) => setTimeout(r, 25));
      }
    },
  };
}
