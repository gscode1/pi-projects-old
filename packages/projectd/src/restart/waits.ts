// The restart budget's arithmetic (01 §3.6, P10, D64, D149): which stops are free, how long a free resume or a
// provider-error stop waits, and what counts as progress. Pure, so the actor and the run-end policy share one rule.

/** Free resumes and provider-error stops wait 30 s, 2 min, 5 min (01 §3.6); the last step repeats. */
export const RESUME_WAITS_MS = [30_000, 120_000, 300_000] as const;

/** The wait for the n-th (1-based) free resume or consecutive provider-error stop. */
export function resumeWaitMs(n: number): number {
  return RESUME_WAITS_MS[Math.min(Math.max(n - 1, 0), RESUME_WAITS_MS.length - 1)] ?? 0;
}

/** Rungs whose resume is free while the run made progress (01 §3.6): idle streaming (R4) and a span over its limit (R6). */
export const FREE_RESUME_RUNGS: readonly string[] = ["R4", "R6"];

export interface RunProgress {
  /** `rpc.tool_end` count of the run. */
  toolEnds: number;
  /** Assistant `message_end` count without an error stop: assistant text counts as progress (01 §3.6). */
  assistantMessages: number;
}

/** 01 §3.6: at least one `rpc.tool_end` or assistant text since the dispatch. */
export function madeProgress(p: RunProgress): boolean {
  return p.toolEnds > 0 || p.assistantMessages > 0;
}

export interface ResumeBudget {
  /** The rung asks for a free resume (`counted: false` on R4 or R6). */
  wantsFree: boolean;
  progress: boolean;
  /** `threads.free_resumes` before this stop and `limits.<type>.free_resumes`. */
  freeUsed: number;
  freeLimit: number;
}

/** A free resume is free only with progress and while the free budget lasts; otherwise it is counted (01 §3.6). */
export function resumeIsFree(b: ResumeBudget): boolean {
  return b.wantsFree && b.progress && b.freeUsed < b.freeLimit;
}
