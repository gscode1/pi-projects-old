// The thread state machine of 01 §1.1-§1.3 as data: the 11 states, the run states, and one entry per transition row
// T1-T31. Every thread state write goes through `transitionThread` (state.ts), which checks the row named by the
// caller against this table, so an illegal transition is `E_STATE` in code, not a convention. The table is compared
// with the doc's own table by a test (docs are the contract).

export const THREAD_STATES = [
  "queued",
  "ready",
  "running",
  "stalled",
  "waiting_timer",
  "waiting_coordinator",
  "waiting_operator",
  "done",
  "failed",
  "cancelled",
  "closed",
] as const;
export type ThreadState = (typeof THREAD_STATES)[number];

/** 01 §1.2; `thread_runs.run_state`. */
export const RUN_STATES = ["launching", "dispatching", "streaming", "settled", "ending", "ended"] as const;
export type RunState = (typeof RUN_STATES)[number];

export const TERMINAL_STATES: readonly ThreadState[] = ["done", "failed", "cancelled", "closed"];
/** States with a process and a slot (01 §1.1). */
export const LIVE_STATES: readonly ThreadState[] = ["running", "stalled"];
const NON_TERMINAL: readonly ThreadState[] = THREAD_STATES.filter((s) => !TERMINAL_STATES.includes(s));

export type Owner = "pd" | "co" | "op" | "wd";

export interface TransitionRow {
  id: TransitionId;
  /** States the row applies to; empty for T1, which creates the thread. */
  from: readonly ThreadState[];
  event: string;
  /** Every state the row may commit. A row that leaves the state as it is lists its `from` states. */
  to: readonly ThreadState[];
  owner: readonly Owner[];
}

const row = (
  id: TransitionId,
  from: readonly ThreadState[],
  event: string,
  to: readonly ThreadState[] | "unchanged",
  owner: readonly Owner[],
): TransitionRow => ({ id, from, event, to: to === "unchanged" ? from : to, owner });

/** §1.4 outcomes O1-O7 plus a run that ends under a project fault (`ready`, D64). */
const RUN_END: readonly ThreadState[] = [
  "done",
  "failed",
  "waiting_operator",
  "running",
  "waiting_coordinator",
  "waiting_timer",
  "ready",
];

export const TRANSITION_IDS = [
  "T1", "T2", "T3", "T4", "T5", "T6", "T7", "T8", "T9", "T10", "T11", "T12", "T13", "T14", "T15", "T16", "T17",
  "T18", "T19", "T20", "T21", "T21b", "T22", "T23", "T24", "T25", "T26", "T27", "T28", "T29", "T30", "T31",
] as const; // prettier-ignore
export type TransitionId = (typeof TRANSITION_IDS)[number];

export const TRANSITIONS: Readonly<Record<TransitionId, TransitionRow>> = {
  T1: row("T1", [], "cmd.thread_start", ["queued"], ["co"]),
  T2: row("T2", ["queued", "ready"], "int.slot_free", ["running"], ["pd"]),
  T3: row("T3", ["running"], "rpc.ready", "unchanged", ["pd"]),
  T4: row("T4", ["running"], "rpc.hello/rpc.ready mismatch, spawn ENOENT/EACCES", ["ready"], ["pd"]),
  T5: row("T5", ["running"], "rpc.prompt_failed (fault class)", ["ready"], ["pd"]),
  T6: row("T6", ["running"], "rpc.prompt_failed (busy or unknown)", ["stalled"], ["wd"]),
  T7: row("T7", ["running"], "rpc.agent_start", "unchanged", ["pd"]),
  T8: row("T8", ["running"], "tool.report", "unchanged", ["pd"]),
  T9: row("T9", ["running"], "rpc.agent_settled(aborted=false)", RUN_END, ["pd"]),
  T10: row("T10", ["running"], "wd.R0-R8", ["stalled"], ["wd"]),
  T11: row("T11", ["stalled"], "int.action_done(resume)", ["running"], ["wd"]),
  T12: row("T12", ["stalled"], "int.action_done(resume), budget exhausted", ["failed"], ["wd"]),
  T13: row(
    "T13",
    ["stalled"],
    "int.action_done(wait:<state,cause>)",
    ["ready", "waiting_timer", "waiting_coordinator", "waiting_operator"],
    ["wd"],
  ),
  T14: row("T14", ["stalled"], "int.action_done(finalize)", RUN_END, ["wd"]),
  T15: row("T15", ["waiting_timer"], "tm.wake_due", ["ready"], ["pd"]),
  T16: row("T16", ["waiting_timer"], "tm.wake_due (4th consecutive)", ["waiting_coordinator"], ["pd"]),
  T17: row("T17", ["waiting_coordinator"], "cmd.thread_send/cmd.thread_restart", ["ready"], ["co"]),
  T18: row("T18", ["waiting_coordinator"], "tm.wait_expiry", ["waiting_operator"], ["pd"]),
  T19: row("T19", ["waiting_operator"], "op.decision_answer", ["ready"], ["op"]),
  T20: row("T20", ["waiting_operator"], "late cmd.thread_send(ticket_id)", ["ready"], ["co"]),
  T21: row("T21", ["waiting_timer", "waiting_coordinator"], "cmd.thread_send/op.attach_input", ["ready"], ["co", "op"]),
  T21b: row("T21b", ["queued", "ready", "running", "stalled"], "cmd.thread_send/op.attach_input", "unchanged", [
    "co",
    "op",
  ]),
  T22: row(
    "T22",
    ["queued", "ready", "waiting_timer", "waiting_coordinator"],
    "cmd.decision_request",
    ["waiting_operator"],
    ["co"],
  ),
  T23: row("T23", ["running", "stalled"], "cmd.decision_request", "unchanged", ["co"]),
  T24: row("T24", NON_TERMINAL, "cmd.thread_cancel/op.thread_cancel", ["cancelled"], ["co", "op"]),
  T25: row("T25", ["failed"], "cmd.thread_restart", "unchanged", ["co"]),
  T26: row("T26", ["failed"], "restart card yes/op.thread_restart", ["ready"], ["op"]),
  T27: row(
    "T27",
    ["done", "failed", "cancelled"],
    "cmd.thread_close/op.thread_close/tm.retention",
    ["closed"],
    ["co", "op"],
  ),
  T28: row("T28", ["done", "failed", "cancelled", "closed"], "cmd.thread_send", "unchanged", ["co"]),
  T29: row("T29", ["waiting_operator"], "cmd.thread_send (deadline/thread_cost)", "unchanged", ["co"]),
  T30: row("T30", ["queued"], "int.workspace_failed", ["failed"], ["pd"]),
  T31: row("T31", ["queued"], "int.workspace_ready", "unchanged", ["pd"]),
};

export function isThreadState(s: string): s is ThreadState {
  return (THREAD_STATES as readonly string[]).includes(s);
}

/** Why `row` cannot take a thread from `from` to `to`, or null when it can. */
export function transitionError(id: TransitionId, from: ThreadState, to: ThreadState): string | null {
  const r = TRANSITIONS[id];
  if (!r.from.includes(from)) {
    return r.from.length === 0
      ? `${id} creates a thread; it does not apply to a thread in ${from}`
      : `${id} applies to ${r.from.join("/")}, not ${from}`;
  }
  if (!r.to.includes(to)) return `${id} leads to ${r.to.join("/")}, not ${to}`;
  return null;
}
