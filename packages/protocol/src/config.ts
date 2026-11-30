// Configuration keys, defaults and value schemas (04 §6, D46). One flat table keyed by the dotted name the operator
// writes in TOML and in `pp config set`. projectd/src/config owns loading, precedence and the cross-field rules.

import Type, { type TSchema } from "typebox";

export type Reload = "live" | "spawn" | "restart";
export type ConfigValue = string | number | boolean | string[] | Record<string, number>;

export interface ConfigKey {
  schema: TSchema;
  /** `undefined` = no static default: required, optional, or derived at load (`derived` says how). */
  default: ConfigValue | undefined;
  reload: Reload;
  /** A table value whose fields merge over the default field by field (`limits.idle_factor`). */
  mergeTable?: true;
  derived?: string;
  required?: true;
}

export const DURATION_PATTERN = "^\\d+(ms|s|m|h|d)$";
export const SIZE_PATTERN = "^\\d+(B|KiB|MiB|GiB)$";

const Duration = Type.String({ pattern: DURATION_PATTERN });
const Size = Type.String({ pattern: SIZE_PATTERN });
const Durations = Type.Array(Duration, { minItems: 1 });
const Count = (minimum = 0) => Type.Integer({ minimum });
const Pct = (minimum = 0) => Type.Integer({ minimum, maximum: 100 });
const Usd = Type.Number({ minimum: 0 });
/** D275/D276: TOML has no null, so "no limit" is the literal `"none"`, which a project file can set to undo a global cap. */
export const NONE = "none";
const None = Type.Literal(NONE);
const CapUsd = Type.Union([Usd, None]);
const CapCount = (minimum = 1) => Type.Union([Count(minimum), None]);
const Model = Type.String({ minLength: 1, maxLength: 200 });
const Thinking = Type.Union(["off", "minimal", "low", "medium", "high", "xhigh"].map((l) => Type.Literal(l)));
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh"] as const;

const key = (schema: TSchema, def: ConfigValue | undefined, reload: Reload, extra?: Partial<ConfigKey>): ConfigKey => ({
  schema,
  default: def,
  reload,
  ...extra,
});

const perType = <T extends string>(
  types: readonly T[],
  name: string,
  schema: TSchema,
  defs: readonly ConfigValue[] | undefined,
  reload: Reload,
  extra?: Partial<ConfigKey>,
): Record<string, ConfigKey> =>
  Object.fromEntries(types.map((t, i) => [`limits.${t}.${name}`, key(schema, defs?.[i], reload, extra)]));

const ALL = ["readonly", "code", "coordinator"] as const;
const THREADS = ["readonly", "code"] as const;

/**
 * Keys that no longer exist (D281). Load ignores them with one warning naming the decision (a project file or
 * `settings` row that still has one must not stop projectd), `pp doctor` lists them and `pp config set` refuses them.
 * Drop an entry after one release.
 */
export const REMOVED_KEYS: Readonly<Record<string, { decision: string; why: string }>> = {
  "deliver.push": {
    decision: "D280",
    why: "projectd no longer pushes on done; the thread that was asked pushes, or the operator runs `pp deliver <thread>`",
  },
  "bash.default_timeout": {
    decision: "D278",
    why: "bash has no default timeout; a command is stopped only when it shows no output, no CPU and no process change for bash.stuck_after",
  },
  "waits.wake_backoff": { decision: "D292", why: "wake_me has no backoff floor; in_minutes is the caller's" },
  "waits.wake_escalate_after": {
    decision: "D292",
    why: "repeated timer wakes no longer escalate to the coordinator (T16 is gone)",
  },
  "memory.proposal_ttl": {
    decision: "D290",
    why: "propose_fact and its proposals are gone; a thread names a fact in its report and the coordinator saves it",
  },
  "cost.operator_reserve": {
    decision: "D294",
    why: "there is no operator reserve: at a cap nothing runs, the coordinator included, until the cap is raised",
  },
  "cost.operator_reserve_tokens": { decision: "D294", why: "there is no operator reserve" },
  "cost.warn_pct": { decision: "D294", why: "there is no early warning; the one post is at the cap" },
  "cost.exit_pct": { decision: "D294", why: "capped ends as soon as use is under the cap" },
  "digest.window": {
    decision: "D306",
    why: "hints have no timer: a flush trigger wakes the coordinator, others ride along with its next dispatch",
  },
  "digest.max_hints": { decision: "D306", why: "hints have no count limit; they ride along with the next dispatch" },
};

export const CONFIG_KEYS: Readonly<Record<string, ConfigKey>> = {
  ...perType(ALL, "start_window", Duration, ["2m", "2m", "2m"], "live"),
  ...perType(ALL, "idle_base", Duration, ["10m", "10m", "3m"], "live"),
  "limits.idle_factor": key(
    Type.Object(Object.fromEntries(THINKING_LEVELS.map((l) => [l, Type.Optional(Type.Number({ minimum: 1 }))])), {
      additionalProperties: false,
    }),
    { off: 1, minimal: 1, low: 1, medium: 1, high: 1.5, xhigh: 2 },
    "live",
    { mergeTable: true },
  ),
  ...perType(ALL, "per_tool", Duration, ["5m", "20m", "2m"], "live"),
  ...perType(ALL, "span", Duration, ["10m", "10m", "10m"], "live"),
  ...perType(THREADS, "deadline", Duration, ["4h", "8h"], "live"),
  ...perType(THREADS, "checkpoint_lead", Duration, ["10m", "15m"], "live"),
  "limits.coordinator.run_deadline": key(Duration, "20m", "live"),
  "limits.coordinator.turns": key(Count(1), 60, "live"),
  "limits.no_progress_checkpoints": key(Count(1), 3, "live"),
  ...perType(THREADS, "restart_budget", Count(), [2, 2], "live"),
  ...perType(THREADS, "free_resumes", Count(), [3, 3], "live"),
  "limits.deadline_extension_pct": key(Pct(), 50, "live"),
  "bash.stuck_after": key(Duration, "10m", "live"),
  "bash.stuck_cpu": key(Duration, "3s", "live"),
  "bash.max_timeout": key(Duration, "2h", "spawn"),
  "bash.gate_ack_timeout": key(Duration, "10s", "spawn"),
  "threads.max_running": key(Count(1), 10, "live"),
  "threads.starts_per_24h": key(CapCount(), NONE, "live"),
  "threads.ssh_agent": key(Type.Boolean(), true, "spawn"),
  "threads.bash_env_passthrough": key(Type.Array(Type.String({ pattern: "^[A-Za-z_][A-Za-z0-9_]*$" })), [], "spawn"),
  "threads.repo_context_max": key(Size, "32KiB", "spawn"),
  "files.quota_bytes": key(Size, "100MiB", "live"),
  "models.default.coordinator": key(Model, undefined, "spawn", { required: true }),
  "models.default.readonly": key(Model, undefined, "spawn", { required: true }),
  "models.default.code": key(Model, undefined, "spawn", { required: true }),
  "models.allowed.readonly": key(Type.Array(Model, { minItems: 1 }), undefined, "live", {
    derived: "[models.default.readonly]",
  }),
  "models.allowed.code": key(Type.Array(Model, { minItems: 1 }), undefined, "live", {
    derived: "[models.default.code]",
  }),
  "models.thinking.coordinator": key(Thinking, "medium", "spawn"),
  "models.thinking.readonly": key(Thinking, "medium", "spawn"),
  "models.thinking.code": key(Thinking, "medium", "spawn"),
  "web_fetch.max_bytes": key(Size, "256KiB", "live"),
  "web_fetch.timeout": key(Duration, "30s", "live"),
  "web_fetch.max_redirects": key(Count(), 5, "live"),
  "auth.source": key(Type.Union([Type.Literal("auth.json"), Type.Literal("env")]), "auth.json", "spawn"),
  "auth.env_keys": key(Type.Array(Type.String({ pattern: "^[A-Za-z_][A-Za-z0-9_]*$" })), [], "spawn"),
  "cost.project_cap": key(CapUsd, NONE, "live"),
  "cost.window": key(Duration, "24h", "live"),
  "cost.thread_cap": key(CapUsd, NONE, "live"),
  "cost.project_token_cap": key(CapCount(), NONE, "live"),
  "cost.thread_token_cap": key(CapCount(), NONE, "live"),
  "coordinator.rotate_context_pct": key(Pct(1), 80, "live"),
  "coordinator.handoff_messages": key(Count(), 20, "live"),
  "coordinator.idle_stop": key(Duration, "30m", "live"),
  "coordinator.degraded_failures": key(Count(1), 2, "live"),
  "coordinator.degraded_window": key(Duration, "45m", "live"),
  "coordinator.backoff": key(Durations, ["1m", "2m", "5m", "10m"], "live"),
  "waits.coordinator_expiry": key(Duration, "30m", "live"),
  "waits.reminders": key(Durations, ["1h", "4h", "24h"], "live"),
  "waits.timer_max": key(Duration, "24h", "live"),
  "waits.queued_reminder": key(Duration, "1h", "live"),
  "catch_up.silence": key(Duration, "1h", "live"),
  "events.dead_after_attempts": key(Count(1), 5, "live"),
  "faults.provider_down_children": key(Count(1), 2, "live"),
  "faults.window": key(Duration, "10m", "live"),
  "faults.probe_backoff": key(Durations, ["1m", "2m", "5m", "10m"], "live"),
  "faults.provider_down_consecutive": key(Count(1), 2, "live"),
  "safe.crash_starts": key(Count(1), 3, "restart"),
  "safe.crash_window": key(Duration, "30m", "restart"),
  "safe.retry": key(Duration, "30s", "restart"),
  "stop.clear_queue": key(Duration, "5s", "live"),
  "stop.abort": key(Duration, "30s", "live"),
  "stop.term_grace": key(Duration, "10s", "live"),
  "stop.reap_confirm": key(Duration, "5s", "live"),
  "stop.unkillable_after": key(Duration, "60s", "live"),
  "stop.stdin_close": key(Duration, "10s", "live"),
  "clock.gap_threshold": key(Duration, "30s", "restart"),
  "clock.tick": key(Duration, "30s", "restart"),
  "workspace.push_remote": key(Type.String({ minLength: 1 }), undefined, "live", {
    derived: '"origin" if the project has that remote, else "none"',
  }),
  "workspace.retention_days": key(Count(1), 7, "live"),
  "workspace.snapshot_max_files": key(Count(1), 1000, "live"),
  "workspace.snapshot_max_bytes": key(Size, "50MiB", "live"),
  "channels.ntfy.enabled": key(Type.Boolean(), false, "live"),
  "channels.ntfy.url": key(Type.String(), "", "live"),
  "channels.ntfy.topic": key(Type.String(), undefined, "live", { derived: "generated 128-bit topic (pp init)" }),
  "channels.ntfy.token_file": key(Type.String(), "", "live"),
  "log.level": key(Type.Union(["debug", "info", "warn", "error", "fatal"].map((l) => Type.Literal(l))), "info", "live"),
  "log.max_bytes": key(Size, "10MiB", "live"),
  "log.keep": key(Count(1), 5, "live"),
  "log.child_max_bytes": key(Size, "1MiB", "live"),
  "log.rpc_retention_days": key(Count(1), 7, "live"),
  "log.failed_agent_dir_days": key(Count(1), 7, "live"),
  "watchdog.interval": key(Duration, "60s", "restart"),
  "watchdog.hang_after": key(Duration, "3m", "restart"),
};

const UNIT_MS: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
const UNIT_BYTES: Record<string, number> = { B: 1, KiB: 1024, MiB: 1024 ** 2, GiB: 1024 ** 3 };

/** Parses a config duration (`^\d+(ms|s|m|h|d)$`, 04 §0) to milliseconds. */
export function parseDuration(text: string): number {
  const m = /^(\d+)(ms|s|m|h|d)$/.exec(text);
  const unit = m?.[2];
  if (m === null || unit === undefined) throw new RangeError(`invalid duration ${JSON.stringify(text)}`);
  return Number(m[1]) * (UNIT_MS[unit] ?? Number.NaN);
}

/** Parses a config size (`^\d+(B|KiB|MiB|GiB)$`, 04 §0) to bytes. */
export function parseSize(text: string): number {
  const m = /^(\d+)(B|KiB|MiB|GiB)$/.exec(text);
  const unit = m?.[2];
  if (m === null || unit === undefined) throw new RangeError(`invalid size ${JSON.stringify(text)}`);
  return Number(m[1]) * (UNIT_BYTES[unit] ?? Number.NaN);
}
