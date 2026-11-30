// Operator-socket methods behind the M6-6 `pp` verbs (04 §3, §5): thread views and lifecycle, deliver, run forget, op
// resolve, config, logs and trace. Kept apart from `opsock.ts` so lanes that add methods do not touch the same lines;
// `OpMethods` extends `OperatorVerbMethods` there.

import Type, { type Static } from "typebox";
import type { Reload } from "./config.ts";
import type { ObligationView, ReportView, ThreadView, WorkspaceView } from "./tools/views.ts";
import { ThreadState } from "./tools/views.ts";

const Tid = Type.String({ pattern: "^t[1-9][0-9]*$" });
const Ulid = Type.String({ pattern: "^[0-9A-HJKMNP-TV-Z]{26}$" });

export const ThreadsListParams = Type.Object({
  states: Type.Optional(Type.Array(ThreadState)),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000 })),
});
export type ThreadsListParams = Static<typeof ThreadsListParams>;
export interface ThreadsListResult {
  threads: ThreadView[];
}

export const ThreadGetParams = Type.Object({
  thread_id: Tid,
  reports: Type.Optional(Type.Integer({ minimum: 0, maximum: 20 })),
});
export type ThreadGetParams = Static<typeof ThreadGetParams>;
export interface ThreadGetResult {
  thread: ThreadView;
  reports: ReportView[];
  obligations: ObligationView[];
  workspace: WorkspaceView;
}

export const ThreadCancelParams = Type.Object({ thread_id: Tid });
export type ThreadCancelParams = Static<typeof ThreadCancelParams>;
export const ThreadCloseParams = Type.Object({ thread_id: Tid, delete_branch: Type.Optional(Type.Boolean()) });
export type ThreadCloseParams = Static<typeof ThreadCloseParams>;
export const ThreadRestartParams = Type.Object({ thread_id: Tid });
export type ThreadRestartParams = Static<typeof ThreadRestartParams>;
/** The state the thread is in after the call (`closed` also names the kept `branch`). */
export interface ThreadLifecycleResult {
  thread_id: string;
  state: ThreadView["state"];
  branch?: string;
}

export const DeliverPreviewParams = Type.Object({
  thread_id: Tid,
  remote: Type.Optional(Type.String({ minLength: 1 })),
});
export type DeliverPreviewParams = Static<typeof DeliverPreviewParams>;
export interface DiffStat {
  files: number;
  insertions: number;
  deletions: number;
  /** `git diff --stat` text, one line per file. */
  text: string;
}
export interface DeliverPreviewResult {
  thread_id: string;
  branch: string;
  remote: string;
  base_sha: string;
  /** The commit a `deliver` call with this value pushes. */
  snapshot_sha: string;
  diff_stat: DiffStat;
  /** The snapshot cap skipped the uncommitted files (02 §5): they are not in `snapshot_sha`. */
  snapshot_skipped?: { files: number; bytes: number };
  /** Already pushed at this sha: a deliver is a replay. */
  pushed_sha?: string;
}

export const DeliverParams = Type.Object({
  thread_id: Tid,
  remote: Type.Optional(Type.String({ minLength: 1 })),
  /** What `deliver.preview` showed; a deliverable that moved since is `E_CONFLICT`. */
  snapshot_sha: Type.String({ minLength: 7, maxLength: 64 }),
});
export type DeliverParams = Static<typeof DeliverParams>;
export interface DeliverResult {
  thread_id: string;
  branch: string;
  remote: string;
  pushed_sha: string;
  replayed: boolean;
}

export const RunForgetParams = Type.Object({
  run_id: Type.String({ minLength: 1, maxLength: 64 }),
  reason: Type.String({ minLength: 1, maxLength: 500 }),
  /** Check the preconditions and change nothing (`pp` validates before it asks for confirmation). */
  dry_run: Type.Optional(Type.Boolean()),
});
export type RunForgetParams = Static<typeof RunForgetParams>;
export interface RunForgetResult {
  run_id: string;
  /** `ended` once forgotten; `ending` for a dry run that found the run forgettable. */
  run_state: "ended" | "ending";
  thread_id?: string;
  dry_run?: true;
}

export const OpResolveParams = Type.Object({
  op_id: Ulid,
  outcome: Type.Union([Type.Literal("done"), Type.Literal("not_done")]),
});
export type OpResolveParams = Static<typeof OpResolveParams>;
export interface OpResolveResult {
  op_id: string;
  status: "done" | "failed";
}

export const InstructionsShowParams = Type.Object({});
export type InstructionsShowParams = Static<typeof InstructionsShowParams>;
export interface InstructionsVersion {
  hash: string;
  seen_at: number;
  confirmed_at: number | null;
}
export interface InstructionsShowResult {
  /** sha256 of `instructions.md` as it is on disk now (of the empty text when the file is missing). */
  hash: string;
  /** The text on disk now: what `confirm` would pin. */
  text: string;
  /** The hash children are given; null before projectd has pinned a first version. */
  pinned_hash: string | null;
  pinned_text: string;
  /** The on-disk hash while it differs from the pinned one (unused until confirmed), else null. */
  pending_hash: string | null;
  versions: InstructionsVersion[];
}

export const InstructionsConfirmParams = Type.Object({ hash: Type.String({ minLength: 8, maxLength: 64 }) });
export type InstructionsConfirmParams = Static<typeof InstructionsConfirmParams>;
export interface InstructionsConfirmResult {
  hash: string;
  confirmed_at: number;
  /** false when `hash` was already the pinned one (a repeat confirm changes nothing). */
  changed: boolean;
}

export const ConfigGetParams = Type.Object({
  key: Type.Optional(Type.String({ minLength: 1 })),
  defaults: Type.Optional(Type.Boolean()),
});
export type ConfigGetParams = Static<typeof ConfigGetParams>;
export interface ConfigEntry {
  key: string;
  /** `null`: no value (required and unset, or optional). */
  value: unknown;
  source: string;
  reload: Reload;
  /** The `settings` row's revision (0 when `pp config set` never wrote the key). */
  revision: number;
}
export interface ConfigGetResult {
  entries: ConfigEntry[];
}

export const ConfigSetParams = Type.Object({
  key: Type.String({ minLength: 1 }),
  value: Type.Unknown(),
  expected_revision: Type.Integer({ minimum: 0 }),
});
export type ConfigSetParams = Static<typeof ConfigSetParams>;
export interface ConfigSetResult {
  key: string;
  revision: number;
  reload: Reload;
}

export const ConfigReloadParams = Type.Object({});
export type ConfigReloadParams = Static<typeof ConfigReloadParams>;
export interface ConfigReloadResult {
  /** Keys whose effective value changed. */
  changed: string[];
  /** The strictest reload class among them (`live` when none changed). */
  reload: Reload;
}

export const LOG_LEVELS = ["debug", "info", "warn", "error", "fatal"] as const;
export const LogsTailParams = Type.Object({
  /** Wall ms: records at or after it. Without it, the last `limit` records. */
  since: Type.Optional(Type.Integer({ minimum: 0 })),
  level: Type.Optional(Type.Union(LOG_LEVELS.map((l) => Type.Literal(l)))),
  follow: Type.Boolean(),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 10_000 })),
  filter: Type.Optional(
    Type.Object({ thread_id: Type.Optional(Tid), run_id: Type.Optional(Type.String({ minLength: 1 })) }),
  ),
  /** A child run's stderr file instead of projectd's log. */
  child: Type.Optional(Type.String({ pattern: "^[A-Za-z0-9_-]{1,64}$" })),
});
export type LogsTailParams = Static<typeof LogsTailParams>;
export interface LogsTailResult {
  records: number;
}

export const TraceExportParams = Type.Object({
  run_id: Type.Optional(Type.String({ minLength: 1 })),
  thread_id: Type.Optional(Tid),
  since: Type.Optional(Type.Integer({ minimum: 0 })),
});
export type TraceExportParams = Static<typeof TraceExportParams>;
export interface TraceExportResult {
  records: number;
}

export interface OperatorVerbMethods {
  "threads.list": { params: ThreadsListParams; result: ThreadsListResult };
  "thread.get": { params: ThreadGetParams; result: ThreadGetResult };
  "thread.cancel": { params: ThreadCancelParams; result: ThreadLifecycleResult };
  "thread.close": { params: ThreadCloseParams; result: ThreadLifecycleResult };
  "thread.restart": { params: ThreadRestartParams; result: ThreadLifecycleResult };
  "deliver.preview": { params: DeliverPreviewParams; result: DeliverPreviewResult };
  deliver: { params: DeliverParams; result: DeliverResult };
  "run.forget": { params: RunForgetParams; result: RunForgetResult };
  "op.resolve": { params: OpResolveParams; result: OpResolveResult };
  "instructions.show": { params: InstructionsShowParams; result: InstructionsShowResult };
  "instructions.confirm": { params: InstructionsConfirmParams; result: InstructionsConfirmResult };
  "config.get": { params: ConfigGetParams; result: ConfigGetResult };
  "config.set": { params: ConfigSetParams; result: ConfigSetResult };
  "config.reload": { params: ConfigReloadParams; result: ConfigReloadResult };
  "logs.tail": { params: LogsTailParams; result: LogsTailResult };
  "trace.export": { params: TraceExportParams; result: TraceExportResult };
}
