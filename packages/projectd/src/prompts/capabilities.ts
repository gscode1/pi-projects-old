// The `<capabilities>` fence (D273, 03 §1.5): what this role can do, built by projectd from enforced settings and
// stored facts only, so no prompt text can drift from it. It names the tool allowlist of the role and of each thread
// type, the workspace each type gets, whether finished work leaves the machine by itself, web access per type and the
// operator verbs that exist. projectd cannot know what a thread's shell can reach, so that is "unverified", not "no".

import { OPERATOR_VERBS, ROLE_TOOLS, type ToolRole } from "@pp/protocol";
import type { EffectiveConfig } from "../config/load.ts";
import { sha256Hex } from "../canonical.ts";

/** The live config keys the text depends on (a change sends the coordinator a notice). */
export interface CapabilityFacts {
  deliverPush: boolean;
  pushRemote: string | null;
}

export function capabilityFacts(config: EffectiveConfig): CapabilityFacts {
  const remote = config.get("workspace.push_remote");
  return { deliverPush: config.boolean("deliver.push"), pushRemote: typeof remote === "string" ? remote : null };
}

const list = (names: readonly string[]): string => names.join(", ");

function finishedWork(f: CapabilityFacts): string {
  return f.deliverPush && f.pushRemote !== null && f.pushRemote !== "none"
    ? `When a code thread reports done, projectd pushes its branch to remote "${f.pushRemote}" (deliver.push is on).`
    : "Finished work stays on this machine: nothing is pushed unless the operator runs `pp deliver <thread>`.";
}

const THREAD_LINES = (role: ToolRole): string[] => {
  const code = role === "code";
  return [
    `- readonly thread: tools ${list(ROLE_TOOLS.readonly)}. No shell, no repository edits, no workspace (it reads the project root). ` +
      "Web: web_fetch only (public http(s) GET, no credentials, at most 256 KiB).",
    `- code thread: tools ${list(ROLE_TOOLS.code)}, plus a shell (bash) in its own git worktree on its own branch ` +
      "(the project root itself if the project is not a git repository). " +
      "Network from its shell is unverified.",
  ].filter((_, i) => (role === "coordinator" ? true : code ? i === 1 : i === 0));
};

/** The text of the fence body for a launch role. */
export function renderCapabilities(role: ToolRole, f: CapabilityFacts): string {
  const out: string[] = [];
  if (role === "coordinator") {
    out.push(
      `You (coordinator): tools ${list(ROLE_TOOLS.coordinator)}. No shell, no files of your own, no network.`,
      "Thread types you can start:",
      ...THREAD_LINES(role),
    );
  } else {
    out.push(`You (${role} thread): tools ${list(ROLE_TOOLS[role])}.`, ...THREAD_LINES(role));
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
