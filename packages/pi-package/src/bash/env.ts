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

/** Never passed on, whatever the operator lists (03 §1.4): the same filter projectd applies when it builds pi's env. */
const FORBIDDEN = /^(PP_|PI_)|^(XDG_RUNTIME_DIR|NODE_OPTIONS|DBUS_SESSION_BUS_ADDRESS)$/;

/**
 * The names the bash env may carry for this child. `SSH_AUTH_SOCK` and `bash_env_passthrough` only for `code` threads:
 * projectd puts them in pi's env only for a code thread (`threads.ssh_agent`, D34/D274; `threads.bash_env_passthrough`,
 * 03 §2.1), so a name present there is the operator's grant; a readonly thread or the coordinator never gets one.
 */
export function bashEnvKeys(
  welcome: Pick<WelcomePayload, "role" | "thread_type" | "bash_env_passthrough">,
): readonly string[] {
  if (welcome.role !== "thread" || welcome.thread_type !== "code") return BASH_ENV_KEYS;
  const extra = (welcome.bash_env_passthrough ?? []).filter((k) => !FORBIDDEN.test(k));
  return [...new Set([...BASH_ENV_KEYS, "SSH_AUTH_SOCK", ...extra])];
}

export function pickEnv(env: NodeJS.ProcessEnv, keys: readonly string[]): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const k of keys) {
    const v = env[k];
    if (v !== undefined) out[k] = v;
  }
  return out;
}
