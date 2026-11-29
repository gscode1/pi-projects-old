// The bash env of 03 §2.1 `spawnHook`: an allowlist of pi's env, so provider variables, `PP_*`, `PI_*` and tokens
// can never reach a model's shell, whatever pi's env holds (S10).

import type { WelcomePayload } from "@pp/protocol";

export const BASH_ENV_KEYS = [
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
  "TERM",
] as const;

/**
 * The names the bash env may carry for this child. `SSH_AUTH_SOCK` only for `code` threads: projectd puts it in pi's
 * env only with `threads.ssh_agent=true` (D34, 03 §1.4), so its presence there is the operator's opt-in.
 */
export function bashEnvKeys(welcome: Pick<WelcomePayload, "role" | "thread_type">): readonly string[] {
  return welcome.role === "thread" && welcome.thread_type === "code"
    ? [...BASH_ENV_KEYS, "SSH_AUTH_SOCK"]
    : BASH_ENV_KEYS;
}

export function pickEnv(env: NodeJS.ProcessEnv, keys: readonly string[]): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const k of keys) {
    const v = env[k];
    if (v !== undefined) out[k] = v;
  }
  return out;
}
