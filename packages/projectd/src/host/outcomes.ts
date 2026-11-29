// Per-shell-group signal outcomes of `ChildHost.killTree` (D70): which groups were ours and which failed the proofs.

import type { ShellGroup, SignalOutcome } from "./types.ts";

/** Whether a signal outcome means the group was ours (it was signalled or already gone). */
export function signalled(o: SignalOutcome | undefined): boolean {
  return o === undefined || o === "sent" || o === "gone";
}

/** Keeps the most informative outcome per shell group: a refusal (D70) is never overwritten by `sent`/`gone`. */
export function noteShell(outcomes: Map<number, SignalOutcome>, g: ShellGroup, o: SignalOutcome): void {
  const prev = outcomes.get(g.pgid);
  if (prev === undefined || signalled(prev)) outcomes.set(g.pgid, o);
}
