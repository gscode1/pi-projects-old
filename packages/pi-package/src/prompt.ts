// The system prompt of every child (03 §1.5, §7; PRD §3.5). projectd builds the texts and sends them in
// `welcome.sections`; here, in `before_agent_start`, the role prompt replaces pi's coding-assistant preamble and the
// others become fenced sections, highest authority first. Everything pi would add from disk is cleared on every
// run, so nothing enters the prompt unfenced [code]; what the fence makes the model do is guidance.

import type { NormalizedBuildSystemPromptOptions } from "@earendil-works/pi-coding-agent";
import { type FenceName, fencedSectionContent, type WelcomePayload } from "@pp/protocol";
import type { PackageContext } from "./context.ts";

/**
 * Section order is precedence order (PRD §3.5, D300): instructions > memory > a thread's brief (coordinator-written)
 * > repo context > the parent thread (thread data); capabilities are code-built facts and carry no authority.
 */
const SECTIONS: readonly (readonly [FenceName, keyof WelcomePayload["sections"]])[] = [
  ["capabilities", "capabilities"],
  ["project-instructions", "project_instructions"],
  ["project-memory", "project_memory"],
  ["brief", "brief"],
  ["repo-context", "repo_context"],
  ["parent-thread", "parent_thread"],
];

/** Applies `welcome.sections` to pi's mutable prompt options (exported for the fence snapshot test). */
export function applySections(o: NormalizedBuildSystemPromptOptions, s: WelcomePayload["sections"]): void {
  // `-nc`, `-ns` and the per-child agent dir already keep these empty (03 §1.2); clearing them here keeps that true
  // even if a flag is lost.
  o.contextFiles = [];
  o.skills = [];
  o.appendSystemPrompt = "";
  delete o.forceSystemPrompt;
  if (s.role_prompt !== "") o.customPrompt = s.role_prompt;
  const ours = new Set<string>(SECTIONS.map(([name]) => name));
  const sections = Object.fromEntries(Object.entries(o.sections).filter(([name]) => !ours.has(name)));
  for (const [name, key] of SECTIONS) {
    const content = fencedSectionContent(name, s[key] ?? "");
    if (content !== "") sections[name] = content;
  }
  o.sections = sections;
}

export function installPrompt(ctx: PackageContext): void {
  ctx.pi.on("before_agent_start", (e) => {
    applySections(e.systemPromptOptions, ctx.welcome.sections);
  });
}
