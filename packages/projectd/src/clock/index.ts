// The only place in projectd that reads the real clock (04 §8.1, R-E1); a lint rule bans direct reads elsewhere.

/** Monotonic ms for timeouts and deltas; wall ms (UTC epoch) for everything persisted (01 §6). */
export interface Clock {
  monotonicMs(): number;
  wallMs(): number;
}

export const realClock: Clock = {
  monotonicMs: () => performance.now(),
  wallMs: () => Date.now(),
};
