// The one-line nudge (01 §4, D1): appended as a hidden `custom_message` before settle when the run is unfinished.
// Guidance only; projectd's settle check is the authority (K4b re-prompt, O7).

import type { DeliveredEvent } from "../run.ts";

/** At most this many ids are named; the rest are counted. */
export const NUDGE_MAX_IDS = 20;

export type NudgeInput =
  { role: "thread" } | { role: "coordinator"; unacked: readonly string[]; delivered: readonly DeliveredEvent[] };

export function nudgeText(i: NudgeInput): string {
  if (i.role === "thread") {
    return "pp: this run has no accepted report yet. End it with one report call (done, failed, waiting or checkpoint).";
  }
  const operator = new Set(i.delivered.filter((d) => d.origin === "operator").map((d) => d.event_id));
  const named = i.unacked.slice(0, NUDGE_MAX_IDS).map((id) => (operator.has(id) ? `${id} (operator)` : id));
  const more = i.unacked.length > NUDGE_MAX_IDS ? ` and ${i.unacked.length - NUDGE_MAX_IDS} more` : "";
  return (
    `pp: delivered events not acked yet: ${named.join(", ")}${more}. Ack each before the run ends; ` +
    "an operator event only with reply or decision_request."
  );
}
