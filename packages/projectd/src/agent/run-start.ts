// The coordinator prompt write (01 §4 "Delivered-id state in the child", 04 §2): every stdin prompt to a coordinator
// is preceded by `evt run_start{run_gen, delivered}` on its agent stream, so the package knows which delivered ids
// are unacked (the nudge, M3-3). This is the only way projectd prompts a coordinator: the dispatcher (M3-6/M3-7) calls
// it for K3 dispatches and K4b re-prompts alike.

import type { RunStartPayload } from "@pp/protocol";
import type { ChildBackend, CommandResult, StreamingBehavior } from "../backend/types.ts";
import type { AgentChannel } from "./channel.ts";

export interface CoordinatorPrompt {
  runGen: number;
  /** The ids committed as delivered at T-dispatch (02 §7.1), in dispatch order. */
  delivered: RunStartPayload["delivered"];
  text: string;
  streamingBehavior?: StreamingBehavior;
}

/**
 * Sends `run_start` and waits until the transport has taken it, then writes the prompt. A closed channel throws
 * before anything reaches stdin: the child is dying (03 §3.1), and the caller's EOF path handles the run.
 */
export async function promptCoordinator(
  channel: AgentChannel,
  backend: ChildBackend,
  p: CoordinatorPrompt,
): Promise<CommandResult> {
  const payload: RunStartPayload = { run_gen: p.runGen, delivered: p.delivered };
  await channel.sendEvent("run_start", payload);
  return p.streamingBehavior === undefined
    ? backend.prompt(p.text)
    : backend.prompt(p.text, { streamingBehavior: p.streamingBehavior });
}
