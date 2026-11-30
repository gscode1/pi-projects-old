// Frame payloads of the agent channel (04 §2) and the operator-socket handshake (04 §3). Minor versions are
// additive, so payload objects accept unknown fields; the fields named here are required.

import Type, { type Static } from "typebox";

const Str = (max: number) => Type.String({ minLength: 1, maxLength: max });
const U32 = Type.Integer({ minimum: 0, maximum: 0xffff_ffff });
const Build = Type.Union([Type.Literal("release"), Type.Literal("test")]);

/** Frame names (`m`) of 04 §2's table; role tools use the tool name as `m`. */
export const AGENT_FRAMES = [
  "hello",
  "welcome",
  "ready",
  "run_start",
  "shell_start",
  "shell_exit",
  "shell_output",
  "shell_stop",
  "compaction_blocked",
  "run_label",
  "log",
] as const;
export type AgentFrameName = (typeof AGENT_FRAMES)[number];

export const HelloPayload = Type.Object({
  proto: Str(16),
  pkg_version: Str(64),
  pi_version: Str(64),
  build: Build,
});
export type HelloPayload = Static<typeof HelloPayload>;

export const WelcomeLimits = Type.Object({
  req_timeout_ms: U32,
  req_timeout_ms_by_method: Type.Record(Type.String(), U32),
  gate_ack_timeout_ms: U32,
  bash_max_timeout_s: U32,
  shell_kill_grace_ms: U32,
  log_max_per_run: U32,
  log_max_bytes: U32,
  repo_context_max_bytes: U32,
  summary_max_bytes: U32,
});
export type WelcomeLimits = Static<typeof WelcomeLimits>;

export const WelcomePayload = Type.Object({
  proto: Str(16),
  role: Type.Union([Type.Literal("coordinator"), Type.Literal("thread")]),
  thread_type: Type.Optional(Type.Union([Type.Literal("readonly"), Type.Literal("code")])),
  run_id: Str(64),
  run_gen: U32,
  limits: WelcomeLimits,
  sections: Type.Object({
    role_prompt: Type.String(),
    project_instructions: Type.String(),
    project_memory: Type.String(),
    repo_context: Type.String(),
    /** projectd's generated `<capabilities>` text (D273); absent from an older projectd. */
    capabilities: Type.Optional(Type.String()),
    /** A thread's pinned brief (D300); absent for the coordinator and from an older projectd. */
    brief: Type.Optional(Type.String()),
    /** A follow-up thread's parent: its brief, last report and state of record (D301). */
    parent_thread: Type.Optional(Type.String()),
  }),
  tool_names: Type.Array(Str(64)),
  /** `threads.bash_env_passthrough` for a `code` thread (D274): the names its bash env may carry beyond the fixed list. */
  bash_env_passthrough: Type.Optional(Type.Array(Str(128))),
});
export type WelcomePayload = Static<typeof WelcomePayload>;

export const ReadyPayload = Type.Object({
  active_tools: Type.Array(Str(64)),
  tools: Type.Array(Type.Object({ name: Str(64), source: Type.String() })),
});
export type ReadyPayload = Static<typeof ReadyPayload>;

export const RunStartPayload = Type.Object({
  run_gen: U32,
  delivered: Type.Array(Type.Object({ event_id: Str(64), origin: Str(32) })),
});
export type RunStartPayload = Static<typeof RunStartPayload>;

export const ToolReqParams = Type.Object({
  tool_call_id: Str(128),
  args: Type.Unknown(),
  raw_args: Type.Optional(Type.Unknown()),
});
export type ToolReqParams = Static<typeof ToolReqParams>;

export const ShellStartParams = Type.Object({
  tool_call_id: Str(128),
  pgid: Type.Integer({ minimum: 1 }),
  /** The model's explicit `timeout` (already clamped to `bash.max_timeout`): a declared wait, so the stuck detector is off (D278). */
  timeout_s: Type.Optional(Type.Integer({ minimum: 1 })),
});
export type ShellStartParams = Static<typeof ShellStartParams>;

export const ShellExitPayload = Type.Object({
  pgid: Type.Integer({ minimum: 1 }),
  code: Type.Union([Type.Integer(), Type.Null()]),
  signal: Type.Optional(Type.String()),
});
export type ShellExitPayload = Static<typeof ShellExitPayload>;

/** Child → projectd, at most every 15 s and only when it changed: cumulative stdout+stderr bytes of the shell (D278). */
export const ShellOutputPayload = Type.Object({
  pgid: Type.Integer({ minimum: 1 }),
  bytes: Type.Integer({ minimum: 0 }),
});
export type ShellOutputPayload = Static<typeof ShellOutputPayload>;

/** projectd → child: stop this shell's group (the package does TERM, grace, KILL) and fail the tool (D278). */
export const ShellStopPayload = Type.Object({
  pgid: Type.Integer({ minimum: 1 }),
  reason: Type.Literal("stuck"),
  /** How long the shell was quiet, for the tool error's text (default `bash.stuck_after`, 10 min). */
  quiet_s: Type.Optional(Type.Integer({ minimum: 1 })),
});
export type ShellStopPayload = Static<typeof ShellStopPayload>;

export const CompactionBlockedPayload = Type.Object({ reason: Type.String() });
export type CompactionBlockedPayload = Static<typeof CompactionBlockedPayload>;

export const RunLabelPayload = Type.Object({
  kind: Type.Union([Type.Literal("nudge_fired"), Type.Literal("terminal_reject"), Type.Literal("fetch_to_shell")]),
  tool_call_id: Type.Optional(Str(128)),
  /** `fetch_to_shell` only (D74): sha256 hex of the blocked command and the first URL host in it (untrusted text). */
  command_hash: Type.Optional(Type.String({ pattern: "^[0-9a-f]{64}$" })),
  host: Type.Optional(Str(253)),
});
export type RunLabelPayload = Static<typeof RunLabelPayload>;

export const LogLevel = Type.Union([
  Type.Literal("debug"),
  Type.Literal("info"),
  Type.Literal("warn"),
  Type.Literal("error"),
  Type.Literal("fatal"),
]);
export type LogLevel = Static<typeof LogLevel>;

export const LogPayload = Type.Object({
  level: LogLevel,
  msg: Type.String(),
  attrs: Type.Record(Type.String(), Type.Unknown()),
});
export type LogPayload = Static<typeof LogPayload>;

/** Operator socket handshake (04 §3). */
export const SocketHelloParams = Type.Object({
  proto: Str(16),
  client: Str(64),
  pid: Type.Integer({ minimum: 1 }),
});
export type SocketHelloParams = Static<typeof SocketHelloParams>;

export const SocketHelloResult = Type.Object({
  proto: Str(16),
  project_id: Str(64),
  root: Type.String(),
  pkg_version: Str(64),
  pi_version: Str(64),
  build: Build,
  server_time: Type.Integer(),
  caps: Type.Array(Type.String()),
});
export type SocketHelloResult = Static<typeof SocketHelloResult>;
