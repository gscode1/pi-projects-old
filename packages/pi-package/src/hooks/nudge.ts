// The one-line nudge (01 §4, D1): appended as a hidden `custom_message` before settle when the run is unfinished.
// Guidance only; projectd's settle check is the authority (K4b re-prompt, O7).

import type { DeliveredEvent } from "../run.ts";

/** At most this many operator ids are named; the rest are counted. */
export const NUDGE_MAX_IDS = 20;

export type NudgeInput = { role: "thread" } | { role: "coordinator"; delivered: readonly DeliveredEvent[] };

export function nudgeText(i: NudgeInput): string {
  if (i.role === "thread") {
    return "pp: this run has no accepted report yet. End it with one report call (done, failed, waiting or checkpoint).";
  }
  const operator = i.delivered.filter((d) => d.origin === "operator").map((d) => d.event_id);
  const named = operator.slice(0, NUDGE_MAX_IDS).join(", ");
  const more = operator.length > NUDGE_MAX_IDS ? ` and ${operator.length - NUDGE_MAX_IDS} more` : "";
  return operator.length === 0
    ? "pp: this run has not ended yet. End it with reply or no_reply_needed; either acks every delivered event."
    : `pp: this run has not ended yet. The operator wrote (${named}${more}): end it with reply, which acks every ` +
        "delivered event.";
}
