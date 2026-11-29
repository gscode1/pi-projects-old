// The run-end seam of the thread actor (01 §1.4, §4; T9): on `rpc.agent_settled(aborted=false)` the actor asks the
// policy what follows, inside the T-run-end transaction. The policy settles the dispatch (acks for an accepted report,
// D61) and answers either "dispatch again in the same child" (O4, O7 miss 1) or "stop the child, thread to state X"
// (O1-O3, O5, O6, O7 miss 2). The report outcomes O1-O7 are M4-4's policy; `interimRunEnd` holds until then.

import type { Clock } from "../clock/index.ts";
import type { IdGen } from "../ids.ts";
import { addHint, type DigestLimits } from "../inbox/digest.ts";
import type { DispatchMode } from "../inbox/dispatch.ts";
import { settleDispatch } from "../inbox/settle.ts";
import type { Db } from "../store/db.ts";
import type { ThreadState, TransitionId } from "./machine.ts";

export interface RunEndInput {
  db: Db;
  clock: Clock;
  ids: IdGen;
  threadId: string;
  runId: string;
  dispatchId: string;
  runGen: number;
  /** `rpc.tool_end` count of the run (01 §3.6 progress; O4's built-in tool count). */
  toolEnds: number;
  /** The last assistant `message_end` (a provider/transport error stop is classified before O1-O7). */
  lastStop: { stopReason: string | null; errorMessage: string | null } | null;
  /** `events.dead_after_attempts`. */
  deadAfterAttempts: number;
  /** `digest.window` / `digest.max_hints`, for the hint a state change leaves the coordinator (D106). */
  digest: DigestLimits;
  /** The thread's `t<n>` name, for operator and hint text. */
  seq: number;
}

export type RunEndDecision =
  /** Next run in the same child. `eventIds` defaults to every deliverable inbox event (O4 coalescing). */
  | { next: "dispatch"; mode: DispatchMode; eventIds?: readonly string[]; continues?: string }
  /** Stop the child; the thread commits `to` by `row` now, the slot is released only after reap (01 §1.3). */
  | { next: "stop"; row: TransitionId; to: ThreadState; cause: string | null; readyAt?: number };

/** Called inside `txns.tx("run_end", …)`; it must settle `dispatchId`. */
export type RunEndPolicy = (input: RunEndInput) => RunEndDecision;

/**
 * Until M4-4 lands O1-O7 there is no accepted `report`, so every run is a miss. This interim policy takes the
 * conservative end of O7 at once: the unacked events go back to `queued` (counted, D61), the child stops, and the
 * thread waits for the coordinator as `waiting_coordinator(no_report)` (D97).
 */
export const interimRunEnd: RunEndPolicy = (i) => {
  settleDispatch(
    { db: i.db, clock: i.clock, ids: i.ids },
    { dispatchId: i.dispatchId, cause: "report_miss", deadAfterAttempts: i.deadAfterAttempts },
  );
  // The entry's hint flushes the digest; its delivery starts the wait expiry (D106, D108).
  addHint(
    { db: i.db, clock: i.clock, ids: i.ids },
    {
      origin: "projectd",
      threadId: i.threadId,
      text: `t${i.seq} ended a run without a report and waits for you (no_report).`,
      flush: "waiting_coordinator",
    },
    i.digest,
  );
  return { next: "stop", row: "T9", to: "waiting_coordinator", cause: "no_report" };
};
