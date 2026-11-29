// Prompt texts for `welcome.sections` (04 §2) and the K1 handoff. projectd builds every text; the package places
// and fences them (pi-package/src/prompt.ts, 03 §1.5).

import type { ToolRole, WelcomePayload } from "@pp/protocol";
import { type MemoryLine, renderMemory } from "./render.ts";
import { rolePrompt } from "./role.ts";

export * from "./render.ts";
export * from "./repo-context.ts";
export * from "./role.ts";

export interface SectionInputs {
  /** The pinned `instructions.md` text (PRD §3.5); empty when there is none. */
  instructions: string;
  memory: readonly MemoryLine[];
  /** `readRepoContext(...)` for the child's cwd. */
  repoContext: string;
  nowMs: number;
}

export function welcomeSections(role: ToolRole, i: SectionInputs): WelcomePayload["sections"] {
  return {
    role_prompt: rolePrompt(role).text,
    project_instructions: i.instructions,
    project_memory: renderMemory(i.memory, i.nowMs),
    repo_context: i.repoContext,
  };
}
