// A thread's stdin prompt for one dispatch (01 §1.4 "one event per thread run", 02 §1.1: every prompt is built from
// inbox events with ids). The event blocks are the coordinator's format (D94), so trust and origin read the same in
// both roles; the header names the run and the run-end contract (01 §4: end with `report`).

import { renderEvent, type PromptEvent } from "../coord/prompt.ts";

export interface ThreadPrompt {
  runGen: number;
  mode: "initial" | "resume" | "nudge" | "continue";
  events: readonly PromptEvent[];
  /** A resume's lines (01 §3.5): the interrupted run and the calls completed since the checkpoint. */
  resume?: readonly string[];
}

const CONTRACT = "End the run with report(kind = done, failed, waiting or checkpoint).";

export function renderThreadPrompt(p: ThreadPrompt): string {
  const n = p.events.filter((e) => e.digest === undefined).length;
  const head =
    p.mode === "nudge"
      ? `pp: run ${p.runGen} re-delivers what the last run ended without a report. ${CONTRACT}`
      : `pp: run ${p.runGen}, ${n} event${n === 1 ? "" : "s"} delivered. ${CONTRACT}`;
  return [head, ...(p.resume ?? []), ...p.events.map(renderEvent)].join("\n\n");
}
