// The one way projectd runs git (02 §5): every call sets `core.hooksPath=/dev/null`, so no repository hook runs in
// projectd's environment, and inherits no `GIT_*` variable, so an outer git process (a hook, a CI checkout) cannot
// redirect it to another repository. Prompts are off: a push that needs credentials fails instead of hanging.

import { execFile } from "node:child_process";

export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

export class GitError extends Error {
  readonly result: GitResult;
  constructor(args: readonly string[], result: GitResult) {
    super(`git ${args.join(" ")} exited ${result.code}: ${result.stderr.trim() || result.stdout.trim()}`);
    this.name = "GitError";
    this.result = result;
  }
}

function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.startsWith("GIT_")) env[k] = v;
  }
  env["GIT_TERMINAL_PROMPT"] = "0";
  env["GIT_OPTIONAL_LOCKS"] = "0";
  return env;
}

const TIMEOUT_MS = 120_000;

/** Runs `git -C <cwd> -c core.hooksPath=/dev/null <args>`; resolves with the exit code, never rejects on non-zero. */
export function git(cwd: string, args: readonly string[]): Promise<GitResult> {
  const argv = ["-C", cwd, "-c", "core.hooksPath=/dev/null", ...args];
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      argv,
      { env: gitEnv(), encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: TIMEOUT_MS },
      (err, stdout, stderr) => {
        if (err !== null && typeof err.code !== "number") {
          reject(err);
          return;
        }
        resolve({ code: err === null ? 0 : Number(err.code), stdout, stderr });
      },
    );
  });
}

/** `git(...)` that rejects with `GitError` on a non-zero exit. */
export async function gitOk(cwd: string, args: readonly string[]): Promise<string> {
  const r = await git(cwd, args);
  if (r.code !== 0) throw new GitError(args, r);
  return r.stdout;
}
