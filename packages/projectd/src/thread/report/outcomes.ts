// The thread run-end policy (01 §1.4 O1-O7, §4; 02 §7.1 T-run-end; D61, D71): what follows `rpc.agent_settled` for
// a thread run, decided inside the T-run-end transaction. Derivation order is fixed:
//   1. A run with no accepted report that ended on a provider/transport error stop is classified first (§3.6): never
//      a miss, never counted; the child stops and the thread is `ready` after the free-resume wait (D64).
//   2. An accepted report acks every event its dispatch delivered (D61), resets the miss streak and the restart
//      budget, and takes its outcome: O1 `done`, O2 `failed`, O3 (a blocking card, asked first), O4 (continue in the
//      same child), O5 (a pending question, `ask_coordinator`, D305), O6 (only timers). Precedence: decision >
//      question > timer.
//   3. No accepted report is O7: miss 1 re-prompts in nudge mode with the run's events, miss 2 stops the child and
//      waits for the coordinator. Each miss adds 1 to `attempts` of the events it delivered.

import { decisionOutcome } from "../../cards/run-end.ts";
import type { EffectiveConfig } from "../../config/load.ts";
import { ackAllDelivered } from "../../inbox/acks.ts";
import { addHint } from "../../inbox/digest.ts";
import { selectThreadEvents } from "../../inbox/dispatch.ts";
import type { InboxContext } from "../../inbox/events.ts";
import { postOperator } from "../../inbox/posts.ts";
import { threadRecord } from "../../requests/record.ts";
import { requestQuote } from "../../requests/store.ts";
import { settleDispatch } from "../../inbox/settle.ts";
import type { Db } from "../../store/db.ts";
import { classifyProviderStop } from "../../restart/provider.ts";
import type { WorkspaceService } from "../../workspace/service.ts";
import type { RunEndDecision, RunEndInput, RunEndPolicy } from "../run-end.ts";
import { cancelObligations, markDelivered, obligationCounts } from "./obligations.ts";

export interface OutcomeEnv {
  /** Live keys: `channels.ntfy.enabled`, `workspace.push_remote`. */
  config: EffectiveConfig;
  onOutbound?: () => void;
  /**
   * Called on every run end: an outcome may leave the coordinator a hint or flush a digest, and the coordinator would
   * otherwise see it only on its next tick. Called inside the run_end transaction, so it must only schedule work
   * (`CoordinatorActor.kick` queues a step that runs after the commit).
   */
  onCoordinatorEvent?: () => void;
  /** The D67 terminal step and the after-reap snapshot/push; absent in tests that have no workspace. */
  workspace?: Pick<WorkspaceService, "terminal" | "snapshot"> & Partial<Pick<WorkspaceService, "observe">>;
}

/** O4: the 3rd consecutive idle `checkpoint` run stops the thread (D1, a count). */
export const NO_PROGRESS_RUNS = 3;

interface Report {
  id: string;
  kind: "waiting" | "done" | "failed" | "checkpoint";
  summary: string;
  next: string | null;
  op_id: string;
}

interface ThreadCounters {
  report_miss_streak: number;
  checkpoint_streak: number;
  provider_error_streak: number;
}

export function reportRunEnd(env: OutcomeEnv): RunEndPolicy {
  const decide: RunEndPolicy = (i) => {
    const ctx: InboxContext = {
      db: i.db,
      clock: i.clock,
      ids: i.ids,
      push: env.config.boolean("channels.ntfy.enabled"),
      ...(env.onOutbound === undefined ? {} : { onOutbound: env.onOutbound }),
    };
    const report = acceptedReport(i.db, i.dispatchId);
    if (report === undefined) {
      if (i.lastStop?.stopReason === "error") return providerErrorStop(i, ctx, env.config);
      return reportMiss(i, ctx);
    }
    ackAllDelivered(ctx, i.dispatchId, report.op_id);
    settleDispatch(ctx, { dispatchId: i.dispatchId, cause: "passed", deadAfterAttempts: i.deadAfterAttempts });
    markDelivered(i.db, i.threadId, i.dispatchId, i.clock.wallMs());
    // A valid report (O1-O6) resets the miss counter and the restart budget (01 §1.4, §3.6).
    i.db
      .prepare("UPDATE threads SET report_miss_streak = 0, restarts_used = 0, free_resumes = 0 WHERE id = ?")
      .run(i.threadId);
    switch (report.kind) {
      case "done":
      case "failed":
        return terminal(env, i, ctx, report, report.kind);
      case "checkpoint":
        return decisionOutcome(i.db, i.threadId, "checkpoint") ?? checkpoint(i, ctx, report);
      case "waiting":
        return decisionOutcome(i.db, i.threadId, "waiting") ?? waiting(i, ctx, report);
    }
  };
  return (i) => {
    const decision = decide(i);
    env.onCoordinatorEvent?.();
    return decision;
  };
}

/** The dispatch's accepted report (T-report linked it), if any. */
function acceptedReport(db: Db, dispatchId: string): Report | undefined {
  return db
    .prepare(
      `SELECT r.id, r.kind, r.summary, r.next, r.op_id FROM dispatches d JOIN reports r ON r.id = d.report_id
       WHERE d.id = ? AND r.accepted = 1`,
    )
    .get(dispatchId) as Report | undefined;
}

function counters(db: Db, threadId: string): ThreadCounters {
  return db
    .prepare("SELECT report_miss_streak, checkpoint_streak, provider_error_streak FROM threads WHERE id = ?")
    .get(threadId) as ThreadCounters;
}

const name = (i: RunEndInput) => `t${i.seq}`;

function hint(
  i: RunEndInput,
  ctx: InboxContext,
  text: string,
  o: { origin?: "thread" | "projectd"; flush?: "done" | "failed" | "waiting_coordinator"; data?: object } = {},
): void {
  addHint(
    ctx,
    {
      origin: o.origin ?? "projectd",
      threadId: i.threadId,
      text,
      ...(o.flush === undefined ? {} : { flush: o.flush }),
      ...(o.data === undefined ? {} : { data: o.data as Readonly<Record<string, unknown>> }),
    },
    i.digest,
  );
}

// ---- O1 / O2 ----

/**
 * O1 `done` / O2 `failed`: obligations `cancelled`, undelivered inbox events `superseded` (D71), the workspace's
 * terminal step in this transaction (D67), the digest flushed; after `int.reaped` the snapshot runs (and on `done`
 * one read-only probe of the remote, D274; projectd never pushes by itself, D280). O2 also posts "t<n> failed: summary" (D73).
 */
function terminal(
  env: OutcomeEnv,
  i: RunEndInput,
  ctx: InboxContext,
  report: Report,
  kind: "done" | "failed",
): RunEndDecision {
  const now = i.clock.wallMs();
  i.db.prepare("UPDATE threads SET checkpoint_streak = 0 WHERE id = ?").run(i.threadId);
  const cancelled = cancelObligations(i.db, i.threadId, now);
  const superseded = supersedeUndelivered(i, ctx, kind);
  const ws = env.workspace;
  ws?.terminal(i.db, i.threadId);
  const extra: string[] = [];
  const nCancelled = cancelled.tickets.length + cancelled.timers.length + cancelled.cards.length;
  if (nCancelled > 0) extra.push(`${nCancelled} open obligation(s) cancelled`);
  if (superseded.length > 0)
    extra.push(`${superseded.length} undelivered event(s) superseded: ${superseded.join(", ")}`);
  hint(i, ctx, `${name(i)} ${kind}: ${report.summary}${extra.length === 0 ? "" : ` (${extra.join("; ")})`}`, {
    origin: "thread",
    flush: kind,
    data: {
      ...requestData(i.db, i.threadId),
      report_id: report.id,
      kind,
      ...(report.next === null ? {} : { next: report.next }),
      cancelled,
      superseded,
    },
  });
  if (kind === "failed") {
    postOperator(ctx, { kind: "notice", text: `${name(i)} failed: ${report.summary}` });
  }
  const remote = env.config.get("workspace.push_remote");
  return {
    next: "stop",
    row: "T9",
    to: kind,
    cause: null,
    ...(ws === undefined
      ? {}
      : {
          afterReap: async () => {
            const snap = await ws.snapshot(i.threadId);
            // D274: what the thread pushed itself shows on the remote; projectd sees it with one read-only probe.
            if (kind === "done" && snap !== undefined && typeof remote === "string") {
              await ws.observe?.(i.threadId, remote);
            }
          },
        }),
  };
}

/**
 * D273: the operator request this thread serves, quoted, with the thread's state of record (store facts only), so the
 * coordinator reports the outcome against evidence. Empty for a thread with no request.
 */
function requestData(db: Db, threadId: string): Record<string, unknown> {
  const r = db.prepare("SELECT request_event_id AS id FROM threads WHERE id = ?").get(threadId) as
    { id: string | null } | undefined;
  if (r?.id == null) return {};
  return {
    request: { event_id: r.id, operator_said: requestQuote(db, r.id) },
    state_of_record: threadRecord(db, threadId) ?? null,
  };
}

/**
 * D71: inbox events still `queued` for a thread that reached `done`/`failed` are `superseded`; the coordinator learns
 * it from the outcome hint, and the operator gets a post for each `operator_attached` line.
 */
function supersedeUndelivered(i: RunEndInput, ctx: InboxContext, kind: "done" | "failed"): string[] {
  const rows = i.db
    .prepare(`SELECT id, kind, created_at FROM events WHERE target = ? AND status = 'queued' ORDER BY created_at, id`)
    .all(i.threadId) as { id: string; kind: string; created_at: number }[];
  const supersede = i.db.prepare("UPDATE events SET status = 'superseded' WHERE id = ? AND status = 'queued'");
  for (const r of rows) {
    supersede.run(r.id);
    if (r.kind === "operator_attached") {
      postOperator(ctx, {
        kind: "notice",
        text: `Your input to ${name(i)} (${new Date(r.created_at).toISOString()}) was not delivered: ${name(i)} is ${kind}.`,
        eventId: r.id,
      });
    }
  }
  return rows.map((r) => r.id);
}

// ---- O4 checkpoint ----

/**
 * O4 for `checkpoint`: the next run in the same child with every deliverable event coalesced, or "continue from your
 * checkpoint" when none is queued. The 3rd consecutive run that made no built-in tool call and got no inbox event
 * (only the `continue` prompt) stops the thread as `waiting_coordinator(no_progress)` (D1).
 */
function checkpoint(i: RunEndInput, ctx: InboxContext, report: Report): RunEndDecision {
  const delivered = i.db
    .prepare(`SELECT DISTINCT e.kind FROM deliveries d JOIN events e ON e.id = d.event_id WHERE d.dispatch_id = ?`)
    .all(i.dispatchId) as { kind: string }[];
  const idle = i.builtinToolEnds === 0 && delivered.every((d) => d.kind === "continue");
  const streak = idle ? counters(i.db, i.threadId).checkpoint_streak + 1 : 0;
  const pending = selectThreadEvents(i.db, i.threadId, i.clock.wallMs()).length > 0;
  if (streak >= NO_PROGRESS_RUNS && !pending) {
    i.db.prepare("UPDATE threads SET checkpoint_streak = 0 WHERE id = ?").run(i.threadId);
    hint(
      i,
      ctx,
      `${name(i)} reported ${streak} checkpoints in a row without a tool call and waits for you (no_progress). ` +
        `Last: ${report.summary}`,
      { flush: "waiting_coordinator", data: { report_id: report.id } },
    );
    return { next: "stop", row: "T9", to: "waiting_coordinator", cause: "no_progress" };
  }
  i.db.prepare("UPDATE threads SET checkpoint_streak = ? WHERE id = ?").run(streak, i.threadId);
  hint(i, ctx, `${name(i)} checkpoint: ${report.summary}`, { origin: "thread", data: { report_id: report.id } });
  return { next: "dispatch", mode: "initial" };
}

// ---- O4 / O5 / O6 waiting ----

function waiting(i: RunEndInput, ctx: InboxContext, report: Report): RunEndDecision {
  i.db.prepare("UPDATE threads SET checkpoint_streak = 0 WHERE id = ?").run(i.threadId);
  const c = obligationCounts(i.db, i.threadId);
  const pending = selectThreadEvents(i.db, i.threadId, i.clock.wallMs()).length > 0;
  // O4: an answer or a timer already landed (FS-5), or another event waits: re-prompt at once.
  if (c.satisfiedTickets + c.satisfiedTimers > 0 || pending) return { next: "dispatch", mode: "initial" };
  const asked = pendingQuestion(i.db, i.threadId);
  if (asked !== undefined) {
    // O5: the coordinator owes an answer (D305). The entry's hint carries the question and starts the wait expiry
    // when it is delivered (D108).
    const options =
      asked.options === undefined ? "" : ` Options: ${asked.options.map((o) => JSON.stringify(o)).join(", ")}.`;
    hint(
      i,
      ctx,
      `${name(i)} asks: ${JSON.stringify(asked.question)}.${options} Answer with ` +
        `thread_send(thread_id="${name(i)}", text=…); it resumes the thread.`,
      {
        origin: "thread",
        flush: "waiting_coordinator",
        data: {
          report_id: report.id,
          question: asked.question,
          ...(asked.options === undefined ? {} : { options: asked.options }),
          ...(asked.context === undefined ? {} : { context: asked.context }),
        },
      },
    );
    return { next: "stop", row: "T9", to: "waiting_coordinator", cause: "ask" };
  }
  if (c.openTimers > 0) {
    // O6: the earliest due timer governs; `tm.wake_due` makes the thread `ready` (T15).
    const next = i.db
      .prepare("SELECT min(fire_at) AS at FROM timers WHERE owner = ? AND status = 'open'")
      .get(i.threadId) as { at: number };
    hint(i, ctx, `${name(i)} waits for its timer (${new Date(next.at).toISOString()}): ${report.summary}`, {
      origin: "thread",
      data: { report_id: report.id, fire_at: next.at },
    });
    return { next: "stop", row: "T9", to: "waiting_timer", cause: null };
  }
  // The obligation the report named was resolved during the run (its answer is queued, or a card was cancelled):
  // continue, as O4 does.
  return { next: "dispatch", mode: "initial" };
}

/** The thread's open question (the newest open ticket), with the `context` its `ask_coordinator` call carried. */
function pendingQuestion(
  db: Db,
  threadId: string,
): { question: string; options?: string[]; context?: string } | undefined {
  const t = db
    .prepare(
      `SELECT k.question, k.options, o.args FROM tickets k LEFT JOIN operations o ON o.id = k.op_id
       WHERE k.thread_id = ? AND k.status = 'open' ORDER BY k.created_at DESC, k.id DESC LIMIT 1`,
    )
    .get(threadId) as { question: string; options: string | null; args: string | null } | undefined;
  if (t === undefined) return undefined;
  let context: unknown;
  try {
    context = t.args === null ? undefined : (JSON.parse(t.args) as Record<string, unknown>)["context"];
  } catch {
    context = undefined;
  }
  return {
    question: t.question,
    ...(t.options === null ? {} : { options: JSON.parse(t.options) as string[] }),
    ...(typeof context === "string" ? { context } : {}),
  };
}

// ---- O7 and the provider/transport error stop ----

/**
 * O7: miss 1 re-delivers the run's events in `nudge` mode in the same scope; miss 2 (consecutive) stops the child and
 * the thread waits for the coordinator, its events back in `queued`. Both add 1 to `attempts` (D61).
 */
function reportMiss(i: RunEndInput, ctx: InboxContext): RunEndDecision {
  const streak = counters(i.db, i.threadId).report_miss_streak + 1;
  const s = settleDispatch(ctx, {
    dispatchId: i.dispatchId,
    cause: "report_miss",
    deadAfterAttempts: i.deadAfterAttempts,
  });
  if (streak === 1 && s.requeued.length > 0) {
    i.db.prepare("UPDATE threads SET report_miss_streak = 1 WHERE id = ?").run(i.threadId);
    return { next: "dispatch", mode: "nudge", eventIds: s.requeued, continues: i.dispatchId };
  }
  i.db.prepare("UPDATE threads SET report_miss_streak = 0, checkpoint_streak = 0 WHERE id = ?").run(i.threadId);
  hint(i, ctx, `${name(i)} ended ${streak} runs without a report and waits for you (no_report).`, {
    flush: "waiting_coordinator",
  });
  return { next: "stop", row: "T9", to: "waiting_coordinator", cause: "no_report" };
}

/**
 * 01 §3.6 (D64), before O1-O7: a run without an accepted report that ended on a provider/transport error stop is not
 * a miss and never counted. The events wait the free-resume time; the child stops (a wait frees the slot) and the
 * thread is `ready` at the end of the wait. `classifyProviderStop` owns the streak, the project fault and the repeat
 * rule (D150): a child that keeps failing alone goes to `waiting_operator(provider_error)` with a card.
 */
function providerErrorStop(i: RunEndInput, ctx: InboxContext, config: EffectiveConfig): RunEndDecision {
  const plan = classifyProviderStop(ctx, config, {
    threadId: i.threadId,
    seq: i.seq,
    progress: i.progress,
    detail: i.lastStop?.errorMessage ?? null,
  });
  const readyAt = plan.to === "ready" ? plan.readyAt : i.clock.wallMs();
  settleDispatch(ctx, {
    dispatchId: i.dispatchId,
    cause: "provider_error",
    deadAfterAttempts: i.deadAfterAttempts,
    availableAt: readyAt,
  });
  if (plan.to === "waiting_operator") {
    return { next: "stop", row: "T9", to: "waiting_operator", cause: "provider_error", card: plan.card };
  }
  return { next: "stop", row: "T9", to: "ready", cause: "provider_error", readyAt };
}
