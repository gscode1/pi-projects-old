// Provider/transport error stops of a thread (01 §3.6, §2.3; D20, D64, D150). A run that ended on one with no accepted
// report is classified before O1-O7 and before any rung: it is never a miss, never a counted restart, and it never
// holds a slot while it waits. It feeds `threads.provider_error_streak` and the project fault `provider_down`:
//   - progress (a `tool_end` or assistant text) resets the streak and waits the first step (30 s);
//   - no progress grows the streak, frozen while a fault is set (probes do not raise it); two in a row, or no-progress
//     stops of two distinct children within `faults.window`, set `provider_down`;
//   - repeat rule: when `provider_down` was set by one child alone and a probe on a different child then cleared it,
//     that child's next no-progress stop does not set the fault again; the thread waits for the operator.
// The fault's author and the armed repeat rule are audit rows (append-only), so no schema change is needed.

import { writeAudit } from "../audit/audit.ts";
import type { Clock } from "../clock/index.ts";
import type { EffectiveConfig } from "../config/load.ts";
import { type InboxContext } from "../inbox/events.ts";
import { faultClass, nextProbeAt, repeatArmed, setProjectFault, useRepeat } from "../mode/fault.ts";
import type { Db } from "../store/db.ts";
import { resumeWaitMs } from "./waits.ts";

export type ProviderStopPlan =
  /** The thread is `ready` at `readyAt` (the slot is freed meanwhile). */
  | { to: "ready"; readyAt: number; faultSet: boolean }
  /** The repeat rule: `waiting_operator(provider_error)` with a projectd card. */
  | { to: "waiting_operator"; card: "provider_error" };

interface ThreadRow {
  provider_error_streak: number;
}

/** The next probe time under a fault: the ladder's next step, never in the past (01 §2.3, D64). */
export function probeAt(db: Db, clock: Clock): number {
  return Math.max(nextProbeAt(db), clock.wallMs());
}

/** Distinct children (threads and the coordinator) with a no-progress provider error stop inside the window. */
export function failingChildren(db: Db, since: number): number {
  return (
    db
      .prepare(
        `SELECT count(DISTINCT subject) AS n FROM audit
         WHERE action = 'provider_error_stop' AND at >= ? AND json_extract(detail, '$.progress') = 0`,
      )
      .get(since) as { n: number }
  ).n;
}

/**
 * Classifies one provider/transport error stop of a thread (call inside the transaction that ends or stops its run).
 * Updates the streak, may set `provider_down`, and says what the thread does next; the caller applies the state change
 * and, for a card plan, the card.
 */
export function classifyProviderStop(
  ctx: InboxContext,
  config: EffectiveConfig,
  s: { threadId: string; seq: number; progress: boolean; detail?: string | null },
): ProviderStopPlan {
  const { db, clock } = ctx;
  const t = db.prepare("SELECT provider_error_streak FROM threads WHERE id = ?").get(s.threadId) as ThreadRow;
  const faulted = faultClass(db) !== null;
  // Frozen while a fault is set (probe failures do not raise it) and reset only by progress (§2.3).
  const streak = s.progress ? 0 : faulted ? t.provider_error_streak : t.provider_error_streak + 1;
  db.prepare("UPDATE threads SET provider_error_streak = ? WHERE id = ?").run(streak, s.threadId);
  writeAudit(db, clock, {
    actor: "projectd",
    action: "provider_error_stop",
    subject: s.threadId,
    detail: { progress: s.progress, streak, faulted },
  });
  const now = clock.wallMs();
  if (s.progress) return { to: "ready", readyAt: now + resumeWaitMs(1), faultSet: false };
  if (faulted) return { to: "ready", readyAt: probeAt(db, clock), faultSet: false };
  if (repeatArmed(db, s.threadId)) {
    useRepeat(db, clock, s.threadId);
    return { to: "waiting_operator", card: "provider_error" };
  }
  const distinct = failingChildren(db, now - config.durationMs("faults.window"));
  const consecutive = streak >= config.number("faults.provider_down_consecutive");
  if (consecutive || distinct >= config.number("faults.provider_down_children")) {
    // `alone` only when the thread's own two stops are all there is: the repeat rule needs a lone author.
    setProviderDown(ctx, config, s.threadId, s.seq, distinct >= 2 ? null : s.threadId, s.detail ?? null);
    return { to: "ready", readyAt: probeAt(db, clock), faultSet: true };
  }
  return { to: "ready", readyAt: now + resumeWaitMs(streak), faultSet: false };
}

/** `int.fault_set(provider_down)`: one operator post; `alone` names the lone child whose stops set it. */
function setProviderDown(
  ctx: InboxContext,
  config: EffectiveConfig,
  threadId: string,
  seq: number,
  alone: string | null,
  detail: string | null,
): void {
  setProjectFault(ctx, config, {
    class: "provider_down",
    by: threadId,
    detail: { alone, detail },
    text:
      `The model provider keeps failing (t${seq}${detail === null ? "" : `: ${detail.slice(0, 200)}`}); ` +
      "projectd waits and retries on its own, and posts when it works again.",
  });
}

export { armRepeatRule, clearProjectFault as clearFaultOnProgress, faultClass } from "../mode/fault.ts";
