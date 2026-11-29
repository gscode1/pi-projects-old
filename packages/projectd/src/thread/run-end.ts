// The run-end seam of the thread actor (01 §1.4, §4; T9): on `rpc.agent_settled(aborted=false)` the actor asks the
// policy what follows, inside the T-run-end transaction. The policy settles the dispatch (acks for an accepted report,
// D61) and answers either "dispatch again in the same child" (O4, O7 miss 1) or "stop the child, thread to state X"
// (O1-O3, O5, O6, O7 miss 2). The report outcomes O1-O7 are `reportRunEnd` (report/outcomes.ts).

import type { Clock } from "../clock/index.ts";
import type { IdGen } from "../ids.ts";
import type { DigestLimits } from "../inbox/digest.ts";
import type { DispatchMode } from "../inbox/dispatch.ts";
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
  /** `rpc.tool_end` count of the run (01 §3.6 progress). */
  toolEnds: number;
  /** `rpc.tool_end` count of pi's built-in tools (role tools excluded): O4's no-progress count (D1). */
  builtinToolEnds: number;
  /** The run made progress (01 §3.6): at least one `rpc.tool_end` or assistant text; a provider-error stop is classified by it. */
  progress: boolean;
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
  | {
      next: "stop";
      row: TransitionId;
      to: ThreadState;
      cause: string | null;
      readyAt?: number;
      /** `waiting_operator`: the projectd card to create with the transition (cause as in `cards/options.ts`). */
      card?: string;
      /** Work that must follow `int.reaped` (D67: the terminal snapshot, then a push); run only after a confirmed reap. */
      afterReap?: () => Promise<unknown>;
    };

/** Called inside `txns.tx("run_end", …)`; it must settle `dispatchId`. */
export type RunEndPolicy = (input: RunEndInput) => RunEndDecision;
