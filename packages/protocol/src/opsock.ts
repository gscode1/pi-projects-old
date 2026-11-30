// Operator-socket methods (04 §3); the views they return are in tools/views.ts (04 §1.3). The handshake payloads are in frames.ts.
// Only the methods M3 serves are typed here; later milestones add theirs next to them (additive minors, 04 §2).

import Type, { type Static } from "typebox";
import type { MemoryMethods } from "./opsock-memory.ts";
import type { OperatorVerbMethods } from "./opsock-verbs.ts";
import { Tid } from "./tools/common.ts";
import { DecisionStatus, type DecisionView, type MessageView, type StatusView } from "./tools/views.ts";

/** `"m:<message ULID>"`, opaque to clients (D26). */
export const CURSOR_PATTERN = "^m:[0-9A-HJKMNP-TV-Z]{26}$";

export const StatusParams = Type.Object({});
export type StatusParams = Static<typeof StatusParams>;

export const MessageSendParams = Type.Object({
  text: Type.String({ minLength: 1, maxLength: 8000 }),
  client_msg_id: Type.String({ minLength: 1, maxLength: 128 }),
});
export type MessageSendParams = Static<typeof MessageSendParams>;

export interface MessageSendResult {
  message_id: string;
  event_id: string;
  /** The `client_msg_id` was already stored; the ids are the first send's (02 §1.1 dedupe). */
  duplicate: boolean;
}

export const RepliesPullParams = Type.Object({
  cursor: Type.Optional(Type.String({ pattern: CURSOR_PATTERN })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
  wait_ms: Type.Optional(Type.Integer({ minimum: 0, maximum: 25_000 })),
  mark_seen: Type.Optional(Type.Boolean()),
});
export type RepliesPullParams = Static<typeof RepliesPullParams>;

export interface RepliesPullResult {
  items: MessageView[];
  /** Cursor of the last item returned; the request's cursor when nothing new; null when there is no post yet. */
  cursor: string | null;
  unseen: number;
}

export const DaemonStopParams = Type.Object({});
export type DaemonStopParams = Static<typeof DaemonStopParams>;

export interface DaemonStopResult {
  stopping: true;
}

export const DecisionsListParams = Type.Object({ status: Type.Optional(DecisionStatus) });
export type DecisionsListParams = Static<typeof DecisionsListParams>;

export interface DecisionsListResult {
  decisions: DecisionView[];
}

export const DecisionAnswerParams = Type.Object({
  decision_id: Type.String({ pattern: "^[0-9A-HJKMNP-TV-Z]{26}$" }),
  /** Index into the card's options (0-based). */
  option: Type.Integer({ minimum: 0, maximum: 4 }),
  /** The re-brief or answer text a projectd card option needs (01 §1.6, D66); kept as a note on other options. */
  text: Type.Optional(Type.String({ minLength: 1, maxLength: 8000 })),
});
export type DecisionAnswerParams = Static<typeof DecisionAnswerParams>;

export interface DecisionAnswerResult {
  /** `resolved`: this call answered the card. The others lost the CAS and change nothing (01 §1.5, P4; D121). */
  status: "resolved" | "already_resolved" | "cancelled";
  /** "answered: <option>", "already answered at <time>: <option>", "thread cancelled at <time>". */
  note: string;
}

export const AttachOpenParams = Type.Object({ thread_id: Tid });
export type AttachOpenParams = Static<typeof AttachOpenParams>;

/** The answer of `attach.open`, after its `evt attach.state{thread_id, state}` and `evt attach.output{text}` frames. */
export interface AttachOpenResult {
  /** The thread's state when the stream ended: the client detached, or the thread reached a terminal state. */
  state: string;
}

export const AttachInputParams = Type.Object({
  thread_id: Tid,
  text: Type.String({ minLength: 1, maxLength: 8000 }),
});
export type AttachInputParams = Static<typeof AttachInputParams>;

export interface AttachInputResult {
  /** The `operator_attached` inbox event (D12). */
  event_id: string;
  thread_state: string;
}

/** Params and result per typed method, for `pp/client`'s typed calls. */
export interface OpMethods extends OperatorVerbMethods, MemoryMethods {
  status: { params: StatusParams; result: StatusView };
  "message.send": { params: MessageSendParams; result: MessageSendResult };
  "replies.pull": { params: RepliesPullParams; result: RepliesPullResult };
  "daemon.stop": { params: DaemonStopParams; result: DaemonStopResult };
  "decisions.list": { params: DecisionsListParams; result: DecisionsListResult };
  "attach.open": { params: AttachOpenParams; result: AttachOpenResult };
  "attach.input": { params: AttachInputParams; result: AttachInputResult };
  "decision.answer": { params: DecisionAnswerParams; result: DecisionAnswerResult };
}
export type OpMethodName = keyof OpMethods;

/** Methods whose effect needs the ancestry check (04 §3 "Gate"). */
export type OpGate = "none" | "ancestry";

export interface SocketPathInput {
  platform: string;
  env: Readonly<Record<string, string | undefined>>;
  uid: number;
  projectId: string;
}

/** `sun_path` holds 104 bytes on macOS and 108 on Linux, the terminating NUL included (03 §3.3). */
export function sunPathMax(platform: string): number {
  return (platform === "linux" ? 108 : 104) - 1;
}

const byteLength = (s: string): number => new TextEncoder().encode(s).byteLength;
const trimSlash = (s: string): string => s.replace(/\/+$/, "");

/** FNV-1a, 32 bits, as 8 hex chars: the `<short id>` of the `sun_path` fallback. Stable across builds. */
export function shortProjectId(projectId: string): string {
  let h = 0x811c9dc5;
  for (const b of new TextEncoder().encode(projectId)) {
    h ^= b;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

/**
 * The operator socket path of 02 §6.1 / 03 §3.3: Linux `$XDG_RUNTIME_DIR/pi-projects/<id>/op.sock`, macOS
 * `$TMPDIR/pp-<uid>/<id>/op.sock`; when that is longer than `sun_path` (or the base dir is unset),
 * `/tmp/pp-<uid>/<short id>/op.sock`. projectd and `pp` both call this, so they agree on the path.
 */
export function operatorSocketPath(i: SocketPathInput): string {
  const base =
    i.platform === "linux"
      ? i.env["XDG_RUNTIME_DIR"] && `${trimSlash(i.env["XDG_RUNTIME_DIR"])}/pi-projects`
      : i.env["TMPDIR"] && `${trimSlash(i.env["TMPDIR"])}/pp-${i.uid}`;
  if (base) {
    const p = `${base}/${i.projectId}/op.sock`;
    if (byteLength(p) <= sunPathMax(i.platform)) return p;
  }
  return `/tmp/pp-${i.uid}/${shortProjectId(i.projectId)}/op.sock`;
}
