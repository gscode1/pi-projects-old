// What a `stop_run` successor commits for the thread once its process is reaped (01 §3.5 step 5, §3.6; D148, D149):
// T13/T12 for a resume (counted restarts, free-resume waits) and T13 for a `wait:<state>:<cause>` (with the projectd
// card for `waiting_operator`). One implementation for the thread actor's reap and for startup recovery, which finds a
// `stop_run` claim the previous projectd never finished (02 §4 step 9).

import { writeAudit } from "../audit/audit.ts";
import { encodeSuccessor, type WaitState } from "../actor/action.ts";
import { createProjectdCard } from "../cards/create.ts";
import type { Clock } from "../clock/index.ts";
import type { EffectiveConfig } from "../config/load.ts";
import type { IdGen } from "../ids.ts";
import { addHint } from "../inbox/digest.ts";
import { postOperator } from "../inbox/posts.ts";
import type { Operations } from "../ops/operations.ts";
import type { Db } from "../store/db.ts";
import type { Txns } from "../store/txn.ts";
import type { RunEndDecision } from "../thread/run-end.ts";
import { getThread, transitionThread } from "../thread/state.ts";
import { FREE_RESUME_RUNGS, resumeWaitMs } from "./waits.ts";

export interface SuccessorEnv {
  db: Db;
  txns: Txns;
  clock: Clock;
  ids: IdGen;
  config: EffectiveConfig;
  ops: Operations;
  onOutbound?: (() => void) | undefined;
}

export interface SuccessorThread {
  id: string;
  seq: number;
  type: "readonly" | "code";
}

const postCtx = (env: SuccessorEnv, db: Db) => ({
  db,
  clock: env.clock,
  ids: env.ids,
  push: env.config.boolean("channels.ntfy.enabled"),
  ...(env.onOutbound === undefined ? {} : { onOutbound: env.onOutbound }),
});

/** T13 `wait:ready` (respawn on the next admission) or T12 when a counted resume has no budget left (01 §3.6). */
export function applyResume(
  env: SuccessorEnv,
  db: Db,
  th: SuccessorThread,
  s: { rung: string; counted: boolean },
): void {
  const { clock, config } = env;
  const t = getThread(db, th.id);
  if (t === undefined || t.state !== "stalled") return; // a cancel or another decision got there first (D71)
  const budget = config.number(`limits.${th.type}.restart_budget`);
  if (s.counted && t.restarts_used >= budget) {
    transitionThread(db, clock, { threadId: th.id, row: "T12", to: "failed", cause: `restart_budget:${s.rung}` });
    postOperator(postCtx(env, db), {
      kind: "notice",
      text:
        `t${th.seq} failed: its process kept failing (${s.rung}; ${t.restarts_used} restarts used). ` +
        `Restart it with \`pp thread restart t${th.seq}\` or ask the coordinator.`,
    });
    addHint(
      postCtx(env, db),
      {
        origin: "projectd",
        threadId: th.id,
        text: `t${th.seq} failed: restart budget used (${s.rung}).`,
        flush: "failed",
      },
      { windowMs: config.durationMs("digest.window"), maxHints: config.number("digest.max_hints") },
    );
    return;
  }
  if (s.counted) db.prepare("UPDATE threads SET restarts_used = restarts_used + 1 WHERE id = ?").run(th.id);
  // A free resume waits 30 s, 2 min, 5 min by `free_resumes` (§3.6); the wait frees the slot.
  const free = !s.counted && FREE_RESUME_RUNGS.includes(s.rung);
  const used = (db.prepare("SELECT free_resumes AS n FROM threads WHERE id = ?").get(th.id) as { n: number }).n;
  transitionThread(db, clock, {
    threadId: th.id,
    row: "T13",
    to: "ready",
    cause: s.counted ? `resume:${s.rung}` : s.rung,
    ...(free ? { readyAt: clock.wallMs() + resumeWaitMs(used) } : {}),
  });
}

/** `wait:<state,cause>` at the reap (T13): the thread goes where the rung said, with a card for the operator. */
export function applyWait(
  env: SuccessorEnv,
  db: Db,
  th: SuccessorThread,
  s: { state: WaitState; cause: string; readyAt?: number },
): void {
  const { clock, config } = env;
  if (getThread(db, th.id)?.state !== "stalled") return; // a cancel got there first (D71)
  transitionThread(db, clock, {
    threadId: th.id,
    row: "T13",
    to: s.state,
    cause: s.cause,
    coordinatorExpiryMs: config.durationMs("waits.coordinator_expiry"),
    ...(s.readyAt === undefined ? {} : { readyAt: s.readyAt }),
  });
  if (s.state === "waiting_operator") {
    createProjectdCard(
      { db: env.db, txns: env.txns, clock, ids: env.ids, ops: env.ops, config, onOutbound: env.onOutbound },
      db,
      { threadId: th.id, cause: s.cause, since: clock.wallMs() },
    );
  }
  writeAudit(db, clock, {
    actor: "projectd",
    action: "action_done",
    subject: th.id,
    detail: { kind: "stop_run", successor: encodeSuccessor({ kind: "wait", state: s.state, cause: s.cause }) },
  });
}

/** The thread's transition for a run-end decision that stops the child (T9, or T14 for a finalized run), with its card. */
export function applyStopDecision(
  env: SuccessorEnv,
  db: Db,
  th: SuccessorThread,
  row: "T9" | "T14",
  decision: Extract<RunEndDecision, { next: "stop" }>,
): void {
  transitionThread(db, env.clock, {
    threadId: th.id,
    row,
    to: decision.to,
    cause: decision.cause,
    coordinatorExpiryMs: env.config.durationMs("waits.coordinator_expiry"),
    ...(decision.readyAt === undefined ? {} : { readyAt: decision.readyAt }),
  });
  if (decision.card !== undefined) {
    createProjectdCard(
      {
        db: env.db,
        txns: env.txns,
        clock: env.clock,
        ids: env.ids,
        ops: env.ops,
        config: env.config,
        onOutbound: env.onOutbound,
      },
      db,
      { threadId: th.id, cause: decision.card, since: env.clock.wallMs() },
    );
  }
}
