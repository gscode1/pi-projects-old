// `wake_me` (01 §1.5, 04 §1.2-§1.3; D76): one DB tool call that sets a timer for its caller (a thread or the
// coordinator) and returns its id at once. A call whose `target` names an open timer of the same owner re-arms that
// row (new `fire_at`, same `timer_id`, `replaced: true`). The operation identity is the target (`"none"` when absent),
// so an identical repeat in one scope replays and a changed one is `E_CONFLICT` (02 §2). The per-thread backoff floor
// (P46) and the T16 escalation are M8-1: until then `floored` is always false.

import { PpError, type ToolArgs, type ToolName } from "@pp/protocol";
import { writeAudit } from "../audit/audit.ts";
import type { Clock } from "../clock/index.ts";
import type { EffectiveConfig } from "../config/load.ts";
import type { CoordinatorToolHandler, ToolRun } from "../coord/tools.ts";
import type { IdGen } from "../ids.ts";
import type { Operations } from "../ops/operations.ts";
import type { Txns } from "../store/txn.ts";

export interface TimerEnv {
  txns: Txns;
  clock: Clock;
  ids: IdGen;
  ops: Operations;
  /** `waits.timer_max` (live). */
  config: EffectiveConfig;
}

/** A timer's owner: `coordinator` or a thread id (`timers.owner`, 02 §7). */
export type TimerOwner = "coordinator" | `t${number}`;

export interface WakeResult {
  timer_id: string;
  fire_at: number;
  floored: boolean;
  replaced: boolean;
  replayed: boolean;
}

/** `wake_me` for `owner` inside the run `run` (fenced by the caller's tool wrapper). */
export function wakeMe(env: TimerEnv, owner: TimerOwner, run: ToolRun, args: ToolArgs<"wake_me">): WakeResult {
  const maxMs = env.config.durationMs("waits.timer_max");
  const inMs = args.in_minutes * 60_000;
  if (inMs > maxMs) {
    throw new PpError("E_SCHEMA", `in_minutes is over waits.timer_max (${Math.floor(maxMs / 60_000)} min)`, {
      max_minutes: Math.floor(maxMs / 60_000),
    });
  }
  const target = args.target ?? "none";
  return env.txns.tx("tool_call", (db) => {
    const out = env.ops.runDb(
      db,
      {
        scope: run.scope,
        tool: "wake_me",
        args,
        actor: owner,
        dispatchId: run.dispatchId,
        runGen: run.runGen,
      },
      (opId) => {
        const now = env.clock.wallMs();
        const fireAt = now + inMs;
        const open = db
          .prepare("SELECT id FROM timers WHERE owner = ? AND target_key = ? AND status = 'open'")
          .get(owner, target) as { id: string } | undefined;
        let timerId: string;
        if (open !== undefined) {
          // D76: the same target re-arms the open row; its id stays the one the caller already knows.
          timerId = open.id;
          db.prepare("UPDATE timers SET fire_at = ?, op_id = ? WHERE id = ?").run(fireAt, opId, timerId);
        } else {
          timerId = env.ids();
          db.prepare(
            `INSERT INTO timers (id, owner, target_key, fire_at, status, op_id, created_at)
             VALUES (?, ?, ?, ?, 'open', ?, ?)`,
          ).run(timerId, owner, target, fireAt, opId, now);
        }
        writeAudit(db, env.clock, {
          actor: owner,
          action: "timer_set",
          subject: owner,
          runGen: run.runGen,
          opId,
          detail: { timer_id: timerId, fire_at: fireAt, replaced: open !== undefined },
        });
        return { timer_id: timerId, fire_at: fireAt, floored: false, replaced: open !== undefined };
      },
    );
    return { ...out.result, replayed: out.replayed };
  });
}

/** The coordinator's `wake_me` for `CoordinatorTools`' handler map (P45: it wakes with an `origin=timer` event). */
export function timerCoordinatorHandlers(env: TimerEnv): [ToolName, CoordinatorToolHandler][] {
  return [["wake_me", (args, run) => wakeMe(env, "coordinator", run, args as ToolArgs<"wake_me">)]];
}
