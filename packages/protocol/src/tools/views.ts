// Views (04 §1.3): the read shapes shared by the role tools, the operator-socket results (04 §3) and `--json` CLI
// output (04 §5). State and status enums copy 01-runtime (final) through 02's CHECKs; a change there changes these.

import Type, { type Static } from "typebox";
import { Count, Enum, EpochMs, Int, Str, Tid, Ulid, Usd } from "./common.ts";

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
export const ThreadState = Enum(THREAD_STATES);
export type ThreadState = Static<typeof ThreadState>;

/** 01 §2.1: the eight coordinator states. */
export const COORD_STATES = [
  "down",
  "launching",
  "idle",
  "dispatching",
  "streaming",
  "settled",
  "stopping",
  "backoff",
] as const;
export const CoordState = Enum(COORD_STATES);
export type CoordState = Static<typeof CoordState>;

export const ThreadType = Enum(["readonly", "code"] as const);
export type ThreadType = Static<typeof ThreadType>;
export const ReportKind = Enum(["waiting", "done", "failed", "checkpoint"] as const);
export type ReportKind = Static<typeof ReportKind>;
export const WorkspaceKind = Enum(["worktree", "shared", "none"] as const);
export const WorkspaceStatus = Enum(["creating", "active", "kept", "superseded", "removed", "orphaned"] as const);
/** Tickets and timers use the first five (01); cards use `open | resolved | cancelled`. */
export const ObligationStatus = Enum(["open", "satisfied", "delivered", "expired", "cancelled", "resolved"] as const);
export const DecisionStatus = Enum(["open", "resolved", "cancelled"] as const);
/** `messages.kind` (04 §0): inbound `chat | command`; coordinator `outcome | info | question | ack`; projectd rest. */
export const MessageKind = Enum([
  "chat",
  "command",
  "outcome",
  "info",
  "question",
  "ack",
  "notice",
  "catch_up",
  "card",
] as const);
export type MessageKind = Static<typeof MessageKind>;

export const ThreadView = Type.Object({
  thread_id: Tid,
  seq: Int(1),
  title: Type.String(),
  type: ThreadType,
  state: ThreadState,
  state_cause: Type.Optional(Type.String()),
  state_since: EpochMs,
  parent_thread_id: Type.Optional(Tid),
  active_ms: Count,
  deadline_ms: Count,
  restarts_used: Count,
  extensions: Count,
  cap_raises: Count,
  cost_usd: Usd,
  created_at: EpochMs,
  terminal_at: Type.Optional(EpochMs),
});
export type ThreadView = Static<typeof ThreadView>;

export const ReportView = Type.Object({
  report_id: Ulid,
  kind: ReportKind,
  summary: Type.String(),
  next: Type.Optional(Type.String()),
  head_sha: Type.Optional(Type.String()),
  created_at: EpochMs,
});
export type ReportView = Static<typeof ReportView>;

export const ObligationView = Type.Object({
  kind: Enum(["ticket", "timer", "decision"] as const),
  id: Str(64),
  status: ObligationStatus,
  question: Type.Optional(Type.String()),
  fire_at: Type.Optional(EpochMs),
  decision_id: Type.Optional(Ulid),
  created_at: EpochMs,
});
export type ObligationView = Static<typeof ObligationView>;

export const WorkspaceView = Type.Object({
  kind: WorkspaceKind,
  status: WorkspaceStatus,
  branch: Type.Optional(Type.String()),
  base_sha: Type.Optional(Type.String()),
  base_dirty: Type.Boolean(),
  head_sha: Type.Optional(Type.String()),
  snapshot_sha: Type.Optional(Type.String()),
  pushed_sha: Type.Optional(Type.String()),
  snapshot_skipped: Type.Optional(Type.Object({ files: Count, bytes: Count })),
});
export type WorkspaceView = Static<typeof WorkspaceView>;

export const MessageView = Type.Object({
  message_id: Ulid,
  dir: Enum(["in", "out"] as const),
  author: Enum(["operator", "coordinator", "projectd"] as const),
  kind: MessageKind,
  text: Type.String(),
  created_at: EpochMs,
  seen_at: Type.Optional(EpochMs),
  /** Inbound: its event. */
  event_id: Type.Optional(Ulid),
  decision_id: Type.Optional(Ulid),
  /** Event ids this post acked (via `events.ack_op_id` = its op). */
  acks: Type.Array(Ulid),
  /** The operator messages of those events. */
  in_reply_to_message_ids: Type.Array(Ulid),
});
export type MessageView = Static<typeof MessageView>;

export const DecisionView = Type.Object({
  decision_id: Ulid,
  thread_id: Type.Optional(Tid),
  origin: Enum(["coordinator", "projectd"] as const),
  question: Type.String(),
  /** A coordinator card has 2-4; a projectd T18 card adds "cancel thread" to a ticket's 4 options (D119). */
  options: Type.Array(Type.String(), { minItems: 2, maxItems: 5 }),
  recommended: Int(0, 4),
  reason: Type.String(),
  status: DecisionStatus,
  answer: Type.Optional(Int(0, 4)),
  resolved_by: Type.Optional(Enum(["operator", "coordinator"] as const)),
  ticket_ids: Type.Array(Str(64)),
  created_at: EpochMs,
});
export type DecisionView = Static<typeof DecisionView>;

export const StatusView = Type.Object({
  project_id: Str(64),
  mode: Type.Object({
    coord_mode: Enum(["normal", "degraded"] as const),
    capped: Type.Boolean(),
    safe: Type.Boolean(),
    fault_class: Type.Optional(Type.String()),
  }),
  coordinator: CoordState,
  /** `models.default.coordinator`; absent when the status is read without projectd (`pp status` read-only). */
  coordinator_model: Type.Optional(Str(200)),
  /** Thread count per state; states with no thread may be absent. */
  threads: Type.Partial(Type.Object(Object.fromEntries(THREAD_STATES.map((s) => [s, Count])))),
  open_cards: Count,
  unseen: Count,
  cost_24h_usd: Usd,
  reserve_24h_usd: Usd,
  push_failing: Type.Boolean(),
  uncertain_ops: Count,
  unkillable_runs: Count,
  /** Hash of an `instructions.md` change that is not in use until `pp instructions confirm` (D202); absent when none. */
  instructions_unconfirmed: Type.Optional(Str(64)),
  /** Open operator requests with their item states (D273); absent when there is none. */
  open_requests: Type.Optional(
    Type.Array(
      Type.Object({
        event_id: Str(64),
        said: Type.String(),
        since: EpochMs,
        blocked_card: Type.Optional(Str(64)),
        items: Type.Array(
          Type.Object({
            n: Count,
            text: Type.String(),
            state: Enum(["open", "done", "not_done", "dropped"] as const),
            note: Type.Optional(Type.String()),
            /** D274: the cited URL/ID/sha of an external write, and "observed" only when projectd's ls-remote saw it. */
            cited: Type.Optional(Type.String()),
            evidence: Type.Optional(Enum(["observed", "cited"] as const)),
          }),
        ),
      }),
    ),
  ),
});
export type StatusView = Static<typeof StatusView>;
