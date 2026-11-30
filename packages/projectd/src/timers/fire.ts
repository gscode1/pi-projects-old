// `tm.wake_due` on the tick (01 §1.3 T15, §1.5, §6; 02 §4 step 8, §7.1 T-satisfy). Every due open timer fires once:
// one transaction per owner (coalesced, so one owner's timers wake it once) sets each timer `satisfied` with its
// `timer` inbox event. A `waiting_timer` thread becomes `ready` (T15); a running or stalled thread gets the event at
// its run end (O4 re-prompts at once, FS-5); a thread waiting for the coordinator or the operator keeps waiting and
// gets it with its next dispatch. The coordinator has no obligations: its timer is `delivered` with the event, which
// K3 dispatches like any other. Each owner's fire is one wake of that thread (D216): the 4th consecutive wake
// (`waits.wake_escalate_after`) of a `waiting_timer` thread is T16 instead of T15. A gap changes nothing here: the
// timers due during it fire in one transaction per owner, so a thread wakes once and gets one dispatch (D163, D217).

import { writeAudit } from "../audit/audit.ts";
import type { Clock } from "../clock/index.ts";
import type { EffectiveConfig } from "../config/load.ts";
import { addHint } from "../inbox/digest.ts";
import type { IdGen } from "../ids.ts";
import { enqueueEvent, type InboxContext } from "../inbox/events.ts";
import type { EventTarget } from "../inbox/kinds.ts";
import type { Db } from "../store/db.ts";
import type { Txns } from "../store/txn.ts";
import { TERMINAL_STATES } from "../thread/machine.ts";
import { getThread, transitionThread } from "../thread/state.ts";

export interface TimerFireEnv {
  db: Db;
  txns: Txns;
  clock: Clock;
  ids: IdGen;
  /** `waits.wake_escalate_after`, `digest.*`, `channels.ntfy.enabled` (live). */
  config: EffectiveConfig;
  /** A thread became `ready` (T15): admission may take it now. */
  onReady?: () => void;
  /** A coordinator `timer` event is queued: K3 may deliver it now. */
  onCoordinatorEvent?: () => void;
}

interface Due {
  id: string;
  owner: string;
  target_key: string;
  fire_at: number;
  op_id: string | null;
}

export interface FireSummary {
  fired: string[];
  /** Threads T15 made `ready`. */
  woke: string[];
}

/** Fires every open timer due by now; returns what fired. */
export function fireDueTimers(env: TimerFireEnv): FireSummary {
  const now = env.clock.wallMs();
  const due = env.db
    .prepare(
      `SELECT id, owner, target_key, fire_at, op_id FROM timers WHERE status = 'open' AND fire_at <= ?
       ORDER BY fire_at, id`,
    )
    .all(now) as Due[];
  const byOwner = new Map<string, Due[]>();
  for (const t of due) byOwner.set(t.owner, [...(byOwner.get(t.owner) ?? []), t]);
  const out: FireSummary = { fired: [], woke: [] };
  let coordinator = false;
  for (const [owner, timers] of byOwner) {
    const r = env.txns.tx("satisfy", (db) => fireOwner(env, db, owner, timers));
    out.fired.push(...r.fired);
    if (r.woke) out.woke.push(owner);
    if (owner === "coordinator" && r.fired.length > 0) coordinator = true;
  }
  if (out.woke.length > 0) env.onReady?.();
  if (coordinator) env.onCoordinatorEvent?.();
  return out;
}

/** The reason the caller gave (`wake_me.reason`): it is in the operation's args, not in the timer row. */
function reasonOf(db: Db, opId: string | null): string | undefined {
  if (opId === null) return undefined;
  const row = db.prepare("SELECT args FROM operations WHERE id = ?").get(opId) as { args: string } | undefined;
  if (row === undefined) return undefined;
  const args = JSON.parse(row.args) as { reason?: unknown };
  return typeof args.reason === "string" ? args.reason : undefined;
}

/** Fallback start of a streak whose first `wake_me` predates the column: the earliest timer now due. */
const t0 = (timers: readonly Due[]): number => Math.min(...timers.map((t) => t.fire_at));

function fireOwner(
  env: TimerFireEnv,
  db: Db,
  owner: string,
  timers: readonly Due[],
): { fired: string[]; woke: boolean } {
  const ctx: InboxContext = { db, clock: env.clock, ids: env.ids, push: env.config.boolean("channels.ntfy.enabled") };
  const isCoordinator = owner === "coordinator";
  const thread = isCoordinator ? undefined : getThread(db, owner);
  if (!isCoordinator && (thread === undefined || TERMINAL_STATES.includes(thread.state))) {
    // A finished thread's timers were cancelled with it (O1/O2, T24); a leftover never wakes anything.
    db.prepare("UPDATE timers SET status = 'cancelled' WHERE owner = ? AND status = 'open'").run(owner);
    return { fired: [], woke: false };
  }
  const fired: string[] = [];
  const mark = db.prepare(
    "UPDATE timers SET status = ?, fired_event_id = ? WHERE id = ? AND status = 'open' AND fire_at <= ?",
  );
  for (const t of timers) {
    const reason = reasonOf(db, t.op_id);
    const eventId = enqueueEvent(ctx, {
      kind: "timer",
      target: owner as EventTarget,
      payload: {
        timer_id: t.id,
        fire_at: t.fire_at,
        ...(t.target_key === "none" ? {} : { target: t.target_key }),
        ...(reason === undefined ? {} : { reason }),
      },
    });
    if (mark.run(isCoordinator ? "delivered" : "satisfied", eventId, t.id, env.clock.wallMs()).changes !== 1) {
      throw new RangeError(`timer ${t.id} is no longer open`);
    }
    writeAudit(db, env.clock, {
      actor: "projectd",
      origin: "timer",
      action: "timer_fired",
      subject: owner,
      eventId,
      detail: { timer_id: t.id },
    });
    fired.push(t.id);
  }
  if (thread === undefined) return { fired, woke: false };
  // One fire is one wake, however many timers were due (a gap coalesces them, D217).
  const row = db
    .prepare(`UPDATE threads SET wake_streak = wake_streak + 1 WHERE id = ? RETURNING wake_streak, wake_streak_since`)
    .get(owner) as { wake_streak: number; wake_streak_since: number | null };
  // T15: the timer wakes a thread that waits for it. 01 §1.3: any other waiting state only gets the event.
  if (thread.state !== "waiting_timer") return { fired, woke: false };
  if (row.wake_streak >= env.config.number("waits.wake_escalate_after")) {
    // T16: the thread keeps waking and keeps waiting; the coordinator decides (D1: no target-state detection).
    const waited = Math.max(1, Math.round((env.clock.wallMs() - (row.wake_streak_since ?? t0(timers))) / 60_000));
    addHint(
      ctx,
      {
        origin: "projectd",
        threadId: owner,
        text: `t${thread.seq} waited ${waited} min over ${row.wake_streak} timer wakes with no other report (wait_escalation).`,
        flush: "waiting_coordinator",
        data: { wakes: row.wake_streak },
      },
      { windowMs: env.config.durationMs("digest.window"), maxHints: env.config.number("digest.max_hints") },
    );
    // The escalation ends the streak: what the coordinator decides starts the next count (D216).
    db.prepare("UPDATE threads SET wake_streak = 0, wake_streak_since = NULL WHERE id = ?").run(owner);
    transitionThread(db, env.clock, {
      threadId: owner,
      row: "T16",
      to: "waiting_coordinator",
      cause: "wait_escalation",
    });
    return { fired, woke: false };
  }
  transitionThread(db, env.clock, { threadId: owner, row: "T15", to: "ready", cause: null });
  return { fired, woke: true };
}
