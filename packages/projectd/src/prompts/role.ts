// Role prompts (03 §7, PRD §3.5). The texts live in `packages/projectd/prompts/*.md` and are inlined into the
// projectd bundle (`?raw`), because projectd is what sends them (`welcome.sections.role_prompt`, 04 §2) and stamps
// them (`run_stamp`, 04 §7.3); the package never reads files (AGENTS.md). One file per role plus `shared.md`.

import type { ToolRole } from "@pp/protocol";
import coordinatorMd from "../../prompts/coordinator.md?raw";
import sharedMd from "../../prompts/shared.md?raw";
import threadCodeMd from "../../prompts/thread-code.md?raw";
import threadReadonlyMd from "../../prompts/thread-readonly.md?raw";
import { sha256Hex } from "../canonical.ts";

/** Every prompt file by its `prompt_hashes` key (the file name under `packages/projectd/prompts/`). */
export const PROMPT_FILES: Readonly<Record<string, string>> = {
  "coordinator.md": coordinatorMd,
  "thread-code.md": threadCodeMd,
  "thread-readonly.md": threadReadonlyMd,
  "shared.md": sharedMd,
};

/** The files each launch role's prompt is assembled from, in order. */
export const ROLE_PROMPT_FILES: Readonly<Record<ToolRole, readonly string[]>> = {
  coordinator: ["coordinator.md", "shared.md"],
  code: ["thread-code.md", "shared.md"],
  readonly: ["thread-readonly.md", "shared.md"],
};

export interface RolePrompt {
  text: string;
  /** sha256 of `text`: `run_stamp.role_prompt_hash`. */
  hash: string;
  /** sha256 per file used: `run_stamp.prompt_hashes`. */
  fileHashes: Record<string, string>;
}

export function rolePrompt(role: ToolRole): RolePrompt {
  const parts: string[] = [];
  const fileHashes: Record<string, string> = {};
  for (const name of ROLE_PROMPT_FILES[role]) {
    const body = PROMPT_FILES[name];
    if (body === undefined) throw new Error(`no prompt file ${name}`);
    parts.push(body.trim());
    fileHashes[name] = sha256Hex(body);
  }
  const text = parts.join("\n\n") + "\n";
  return { text, hash: sha256Hex(text), fileHashes };
}

/** The `writeRunStamp` inputs for a role's prompt (04 §7.3, D84). */
export function promptStamp(role: ToolRole): { rolePromptHash: string; promptHashes: Record<string, string> } {
  const p = rolePrompt(role);
  return { rolePromptHash: p.hash, promptHashes: p.fileHashes };
}
