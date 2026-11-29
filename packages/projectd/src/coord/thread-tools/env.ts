// What the coordinator's thread tools share (04 §1.2-§1.3, 01 §1.3): their dependencies, the operation call of a
// coordinator tool, the acks of an ack-taking tool (first call and identical repeat) and the work a tool starts after
// its transaction commits (a worktree add, a child's end, a snapshot, a removal).

import { PpError, type ToolName } from "@pp/protocol";
import type { Clock } from "../../clock/index.ts";
import type { EffectiveConfig } from "../../config/load.ts";
import type { IdGen } from "../../ids.ts";
import { ackEvents, unackedIds, validateAcks } from "../../inbox/acks.ts";
import type { DigestLimits } from "../../inbox/digest.ts";
import type { InboxContext } from "../../inbox/events.ts";
import type { AckTool } from "../../inbox/kinds.ts";
import { type Logger, safe } from "../../log/logger.ts";
import type { Operations } from "../../ops/operations.ts";
import type { Db } from "../../store/db.ts";
import type { Txns } from "../../store/txn.ts";
import type { ThreadScheduler } from "../../thread/scheduler.ts";
import type { WorkspaceService } from "../../workspace/service.ts";
import type { ToolRun } from "../tools.ts";

/** T25's projectd card "restart t<n>?" (blocking, operator-only); the card core (M4-10) provides it. */
export type RestartCard = (
  db: Db,
  t: { threadId: string; seq: number; cause: string | null; reason: string; opId: string },
) => string;

/** What `main.ts` adds to the coordinator's deps for these tools (D116). */
export interface ThreadToolsWiring {
  workspace: WorkspaceService;
  /** Admission and the live thread actors; undefined while threads are not set up (no coordinator in safe mode). */
  threads: () => Pick<ThreadScheduler, "kick" | "actor"> | undefined;
  /** Absent until the card core lands: `thread_restart` of a `failed` thread answers `E_UNAVAILABLE`. */
  restartCard?: RestartCard;
  /** Receives every post-commit task; tests await them. Default: run it, log a failure. */
  background?: (what: string, task: Promise<unknown>) => void;
}

export interface ThreadToolsEnv extends ThreadToolsWiring {
  db: Db;
  txns: Txns;
  clock: Clock;
  ids: IdGen;
  ops: Operations;
  config: EffectiveConfig;
  onOutbound: () => void;
  log: Logger;
  /** The coordinator's run in progress; a handler that awaited re-checks it inside its transaction (D116). */
  currentRun: () => ToolRun | undefined;
}

export type Args = Readonly<Record<string, unknown>>;

export function opCall(tool: ToolName, args: Args, run: ToolRun) {
  return { scope: run.scope, tool, args, actor: "coordinator", dispatchId: run.dispatchId, runGen: run.runGen };
}

export function inboxCtx(env: ThreadToolsEnv, db: Db): InboxContext {
  return {
    db,
    clock: env.clock,
    ids: env.ids,
    push: env.config.boolean("channels.ntfy.enabled"),
    onOutbound: env.onOutbound,
  };
}

export function digestLimits(env: ThreadToolsEnv): DigestLimits {
  return { windowMs: env.config.durationMs("digest.window"), maxHints: env.config.number("digest.max_hints") };
}

/** The run fence after an await (01 §4 rule 2): the dispatch must still be the one in progress. */
export function fence(env: ThreadToolsEnv, run: ToolRun): void {
  if (env.currentRun() !== run || run.terminalAccepted) {
    throw new PpError("E_STALE_RUN", "the coordinator run ended while this call was in progress");
  }
}

export function checkAcks(db: Db, run: ToolRun, tool: AckTool, eventIds: readonly string[] | undefined): void {
  if (eventIds !== undefined) validateAcks(db, { dispatchId: run.dispatchId, tool, eventIds });
}

/** Inside the operation: acks the listed ids (04 §1.1) and returns the dispatch's unacked ids. */
export function ack(
  ctx: InboxContext,
  run: ToolRun,
  tool: AckTool,
  eventIds: readonly string[] | undefined,
  opId: string,
): string[] {
  if (eventIds === undefined) return unackedIds(ctx.db, run.dispatchId);
  return ackEvents(ctx, { dispatchId: run.dispatchId, tool, eventIds, opId }).unacked;
}

/** An identical repeat (02 §2): ids delivered again in this run are acked by the original operation. */
export function ackAgain(
  ctx: InboxContext,
  run: ToolRun,
  tool: AckTool,
  eventIds: readonly string[] | undefined,
  opId: string,
): string[] {
  const open = new Set(unackedIds(ctx.db, run.dispatchId));
  const mine = (eventIds ?? []).filter((id) => open.has(id));
  if (mine.length === 0) return [...open];
  return ackEvents(ctx, { dispatchId: run.dispatchId, tool, eventIds: mine, opId }).unacked;
}

/** Starts work that follows a commit; its failure is logged (each effect records its own outcome in the store). */
export function background(env: ThreadToolsEnv, what: string, task: () => Promise<unknown>): void {
  const p = task();
  if (env.background !== undefined) {
    env.background(what, p);
    return;
  }
  p.catch((err: unknown) => env.log.error("thread_tools.background_failed", { task: safe(what) }, err));
}
