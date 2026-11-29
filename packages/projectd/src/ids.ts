// Ids (04 §0, R-E2): ULIDs for events, messages, operations, decisions and runs; `t<seq>` for threads.

import { decodeTime, monotonicFactory } from "ulid";
import type { Clock } from "./clock/index.ts";

export type IdGen = () => string;

/**
 * Monotonic ULIDs seeded from the injected clock, so ids sort in creation order even when the wall clock steps back
 * (the cursor pull of 04 §3 relies on this). `prng` lets tests make ids reproducible. `after` is the largest id
 * already stored: every new id sorts after it even when the wall clock is behind it at startup (a restart after a
 * clock step back would otherwise put new posts behind a client's cursor).
 */
export function createIdGen(clock: Clock, prng?: () => number, opts: { after?: string } = {}): IdGen {
  const next = prng === undefined ? monotonicFactory() : monotonicFactory(prng);
  const floor = opts.after === undefined ? 0 : decodeTime(opts.after) + 1;
  return () => next(Math.max(clock.wallMs(), floor));
}

export function threadId(seq: number): string {
  if (!Number.isInteger(seq) || seq < 1) throw new RangeError(`invalid thread seq ${seq}`);
  return `t${seq}`;
}

export const ULID_PATTERN = /^[0-9A-HJKMNP-TV-Z]{26}$/;
