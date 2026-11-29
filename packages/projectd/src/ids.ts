// Ids (04 §0, R-E2): ULIDs for events, messages, operations, decisions and runs; `t<seq>` for threads.

import { monotonicFactory } from "ulid";
import type { Clock } from "./clock/index.ts";

export type IdGen = () => string;

/**
 * Monotonic ULIDs seeded from the injected clock, so ids sort in creation order even when the wall clock steps back
 * (the cursor pull of 04 §3 relies on this). `prng` lets tests make ids reproducible.
 */
export function createIdGen(clock: Clock, prng?: () => number): IdGen {
  const next = prng === undefined ? monotonicFactory() : monotonicFactory(prng);
  return () => next(clock.wallMs());
}

export function threadId(seq: number): string {
  if (!Number.isInteger(seq) || seq < 1) throw new RangeError(`invalid thread seq ${seq}`);
  return `t${seq}`;
}

export const ULID_PATTERN = /^[0-9A-HJKMNP-TV-Z]{26}$/;
