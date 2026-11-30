// Prompt texts for `welcome.sections` (04 §2) and the K1 handoff. projectd builds every text; the package places
// and fences them (pi-package/src/prompt.ts, 03 §1.5).

import type { ToolRole, WelcomePayload } from "@pp/protocol";
import { type CapabilityFacts, renderCapabilities } from "./capabilities.ts";
import { type MemoryLine, renderMemory } from "./render.ts";
import { rolePrompt } from "./role.ts";

export * from "./capabilities.ts";
export * from "./render.ts";
export * from "./repo-context.ts";
export * from "./role.ts";

export interface SectionInputs {
  /** The pinned `instructions.md` text (PRD §3.5); empty when there is none. */
  instructions: string;
  /** Hash of an unconfirmed on-disk change (`pinnedInstructions().pending_hash`); null when there is none. */
  instructionsPending?: string | null;
  memory: readonly MemoryLine[];
  /** `readRepoContext(...)` for a thread's cwd; the coordinator writes no code and gets none (D302). */
  repoContext?: string;
  /** A thread's pinned brief and a follow-up's parent context (`threadBriefSections`, D300/D301). */
  brief?: string;
  parentThread?: string;
  nowMs: number;
  /** The live facts `<capabilities>` is built from (D273); absent in tests that do not care. */
  capabilities?: CapabilityFacts;
}

/**
 * The pinned text, plus one projectd line when a newer file awaits `pp instructions confirm` (D212). The line carries
 * the hash prefix only, never the pending text, so an unconfirmed edit cannot reach a prompt through it.
 */
export function renderInstructions(text: string, pending: string | null | undefined): string {
  if (pending == null) return text;
  const note = `[projectd: instructions.md changed on disk (${pending.slice(0, 12)}) and is not confirmed; the text above is the confirmed version.]`;
  return text.trim() === "" ? note : `${text.trimEnd()}\n\n${note}`;
}

export function welcomeSections(role: ToolRole, i: SectionInputs): WelcomePayload["sections"] {
  const thread = role !== "coordinator";
  return {
    role_prompt: rolePrompt(role).text,
    project_instructions: renderInstructions(i.instructions, i.instructionsPending),
    project_memory: renderMemory(i.memory, i.nowMs),
    // D302: the coordinator gets no repository context, whatever the caller passes.
    repo_context: thread ? (i.repoContext ?? "") : "",
    ...(i.capabilities === undefined ? {} : { capabilities: renderCapabilities(role, i.capabilities) }),
    ...(thread && i.brief !== undefined ? { brief: i.brief } : {}),
    ...(thread && i.parentThread !== undefined && i.parentThread !== "" ? { parent_thread: i.parentThread } : {}),
  };
}
