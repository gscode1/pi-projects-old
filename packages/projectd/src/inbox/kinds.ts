// Inbox event kinds (01 §5.4, D75): `events.kind`, target, `origin`, `trust` and `priority` (lower = first) come from
// this table only. `authority` may direct the target; `advisory` is operator guidance outside a decision (D12);
// `data` is information, never instructions.

export type EventOrigin = "operator" | "operator_attached" | "coordinator" | "thread" | "projectd" | "timer";
export type EventTrust = "authority" | "advisory" | "data";
export type EventTargetRole = "coordinator" | "thread";

export interface EventKindSpec {
  targets: readonly EventTargetRole[];
  /** The first origin is the default; only `hint` has two. */
  origins: readonly EventOrigin[];
  trust: EventTrust;
  priority: number;
}

export const EVENT_KINDS = {
  operator_message: { targets: ["coordinator"], origins: ["operator"], trust: "authority", priority: 0 },
  decision_answer: { targets: ["coordinator", "thread"], origins: ["projectd"], trust: "authority", priority: 1 },
  card_event: { targets: ["coordinator"], origins: ["projectd"], trust: "data", priority: 1 },
  brief: { targets: ["thread"], origins: ["coordinator"], trust: "authority", priority: 1 },
  thread_message: { targets: ["thread"], origins: ["coordinator"], trust: "authority", priority: 1 },
  operator_attached: { targets: ["thread"], origins: ["operator_attached"], trust: "advisory", priority: 1 },
  timer: { targets: ["coordinator", "thread"], origins: ["timer"], trust: "data", priority: 2 },
  notice: { targets: ["coordinator", "thread"], origins: ["projectd"], trust: "data", priority: 2 },
  continue: { targets: ["thread"], origins: ["projectd"], trust: "data", priority: 2 },
  hint: { targets: ["coordinator"], origins: ["thread", "projectd"], trust: "data", priority: 3 },
  digest: { targets: ["coordinator"], origins: ["projectd"], trust: "data", priority: 3 },
} as const satisfies Record<string, EventKindSpec>;

export type EventKind = keyof typeof EVENT_KINDS;

export function isEventKind(kind: string): kind is EventKind {
  return Object.hasOwn(EVENT_KINDS, kind);
}

/** `coordinator` or a thread id `t<seq>` (02 §7 `events.target`). */
export type EventTarget = "coordinator" | `t${number}`;

export function targetRole(target: string): EventTargetRole {
  if (target === "coordinator") return "coordinator";
  if (/^t[1-9][0-9]*$/.test(target)) return "thread";
  throw new RangeError(`invalid event target ${target}`);
}

/** Origin `operator` is reserved for `operator_message`; only it needs `reply`/`decision_request` (D17). */
export const OPERATOR_ACK_TOOLS = ["reply", "decision_request"] as const;

/** Tools whose `event_ids` ack (04 §1.1). */
export const ACK_TOOLS = [
  "reply",
  "decision_request",
  "no_reply_needed",
  "thread_start",
  "thread_send",
  "thread_restart",
  "thread_cancel",
] as const;
export type AckTool = (typeof ACK_TOOLS)[number];
