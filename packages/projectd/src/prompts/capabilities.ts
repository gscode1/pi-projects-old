// The `<capabilities>` fence (D273, 03 §1.5): what this role can do, built by projectd from enforced settings and
// stored facts only, so no prompt text can drift from it. It names the tool allowlist of the role and of each thread
// type, the workspace each type gets, whether finished work leaves the machine by itself, web access per type and the
// operator verbs that exist. projectd cannot know what a thread's shell can reach, so that is "unverified", not "no".

import { OPERATOR_VERBS, ROLE_TOOLS, type ToolRole } from "@pp/protocol";
import type { EffectiveConfig } from "../config/load.ts";
import { sha256Hex } from "../canonical.ts";

/** The live config keys the text depends on (a change sends the coordinator a notice). */
export interface CapabilityFacts {
  pushRemote: string | null;
  /** `threads.ssh_agent`: the agent socket reaches a code thread's shell (D274). */
  sshAgent: boolean;
  /** `threads.bash_env_passthrough`: names only, never values (D274). */
  passthrough: readonly string[];
}

export function capabilityFacts(config: EffectiveConfig): CapabilityFacts {
  const remote = config.get("workspace.push_remote");
  return {
    pushRemote: typeof remote === "string" ? remote : null,
    sshAgent: config.boolean("threads.ssh_agent"),
    passthrough: [...(config.get("threads.bash_env_passthrough") as string[])].sort(),
  };
}

/** The env a `code` thread's shell gets beyond the fixed list (D274); the launch applies it to code threads only. */
export function codeEnvOf(config: EffectiveConfig): { sshAgent: boolean; bashPassthrough: readonly string[] } {
  return {
    sshAgent: config.boolean("threads.ssh_agent"),
    bashPassthrough: config.get("threads.bash_env_passthrough") as string[],
  };
}

const list = (names: readonly string[]): string => names.join(", ");

function finishedWork(f: CapabilityFacts): string {
  const remote = f.pushRemote !== null && f.pushRemote !== "none" ? f.pushRemote : null;
  return (
    "projectd pushes nothing by itself; the operator can run `pp deliver <thread>` to push a done thread's branch. " +
    "A code thread may change state outside its worktree (push, open a pull request, deploy, post) in its own shell " +
    "when asked. projectd checks only that its branch is on the remote" +
    (remote === null ? "" : ` (\`git ls-remote ${remote}\`, read-only, when the thread is done)`) +
    "; a URL or ID a thread reports is cited, not verified."
  );
}

const THREAD_LINES = (role: ToolRole, f: CapabilityFacts): string[] => {
  const code = role === "code";
  return [
    `- readonly thread: tools ${list(ROLE_TOOLS.readonly)}. No shell, no repository edits, no workspace (it reads the project root). ` +
      "Web: web_fetch only (public http(s) GET, no credentials, at most 256 KiB).",
    `- code thread: tools ${list(ROLE_TOOLS.code)}, plus a shell (bash) in its own git worktree on its own branch ` +
      "(the project root itself if the project is not a git repository). " +
      "Its shell runs as the operator's OS user, so what that user can reach is reachable: files, the network, and the " +
      "credentials in HOME (for example `gh` auth and git credential helpers). " +
      (f.sshAgent ? "The operator's SSH agent socket is passed to it. " : "No SSH agent socket is passed to it. ") +
      (f.passthrough.length === 0
        ? "No extra environment variables are passed."
        : `Environment variables passed by the operator: ${f.passthrough.join(", ")}.`) +
      " Whether a given remote or service accepts it is unverified until a thread tries.",
  ].filter((_, i) => (role === "coordinator" ? true : code ? i === 1 : i === 0));
};

/** The text of the fence body for a launch role. */
export function renderCapabilities(role: ToolRole, f: CapabilityFacts): string {
  const out: string[] = [];
  if (role === "coordinator") {
    out.push(
      `You (coordinator): tools ${list(ROLE_TOOLS.coordinator)}. No shell, no files of your own, no network.`,
      "Thread types you can start:",
      ...THREAD_LINES(role, f),
    );
  } else {
    out.push(`You (${role} thread): tools ${list(ROLE_TOOLS[role])}.`, ...THREAD_LINES(role, f));
  }
  out.push(
    finishedWork(f),
    "Operator verbs that exist: " + OPERATOR_VERBS.map((v) => `\`${v.usage}\` (${v.purpose})`).join("; ") + ".",
    "Anything not listed here is unverified: have a thread check and report, or ask the operator.",
  );
  return out.join("\n");
}

export function capabilitiesHash(role: ToolRole, f: CapabilityFacts): string {
  return sha256Hex(renderCapabilities(role, f));
}
