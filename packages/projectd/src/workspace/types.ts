// The `WorkspaceProvider` seam (D24; signatures 04 §4, semantics 02 §5). Every workspace effect goes through it.
// `LocalWorkspaceProvider` is the v1 implementation; `FakeWorkspaceProvider` (src/testing) is the second, and one
// contract suite runs against both.
//
// Shape (D100): the provider performs effects only. Every method that changes something takes the intent that the
// operation row recorded in Txn 1 (02 §1.4), so a re-run after a crash repeats exactly the recorded effect, and
// deterministic names (path, branch, `PP-Op:` trailer) make each method idempotent per op id. Rows and the `shared`
// lease are store state, written by `workspace/rows.ts` inside projectd's transactions (D101).

import type { ThreadType } from "../host/types.ts";

export type WorkspaceKind = "worktree" | "shared" | "none";

/**
 * What a thread's workspace will be, read before `thread_start`'s transaction (D68): `base_sha` and `base_dirty`
 * return to the caller at once while the worktree is added later. A dirty base warns, never refuses (D27).
 */
export interface WorkspacePlan {
  kind: WorkspaceKind;
  /** The worktree path for `worktree`, the project root for `shared` and `none`. */
  cwd: string;
  branch?: string;
  baseRef?: string;
  baseSha?: string;
  baseDirty: boolean;
  dirtyCount: number;
}

/** `worktree_create` (`sys:worktree_create:<tid>`). */
export interface CreateIntent {
  threadId: string;
  path: string;
  branch: string;
  baseSha: string;
}

/** `worktree_snapshot`, inserted `pending` by the terminal transaction (D67); caps from `workspace.snapshot_max_*`. */
export interface SnapshotIntent {
  threadId: string;
  path: string;
  branch: string;
  maxFiles: number;
  maxBytes: number;
}

/** `worktree_remove` (T27 close, superseded parent). */
export interface RemoveIntent {
  threadId: string;
  path: string;
  branch: string;
  deleteBranch: boolean;
}

/** `branch_push` (D34, D39): a plain push of `branch` at `sha`, never forced. */
export interface PushIntent {
  threadId: string;
  remote: string;
  branch: string;
  sha: string;
}

/** `pp deliver` preview (D194): what `sha` adds on top of `baseSha`. */
export interface DiffStatQuery {
  baseSha: string;
  sha: string;
}

export interface DiffStatResult {
  files: number;
  insertions: number;
  deletions: number;
  /** `git diff --stat` text, one line per file. */
  text: string;
}

export interface SnapshotResult {
  headSha: string;
  /** Set when a snapshot commit (with the `PP-Op:` trailer) holds the uncommitted changes. */
  snapshotSha?: string;
  /** The cap was exceeded: no commit, the worktree stays as it is (02 §5, Fable FB25). */
  skipped?: { files: number; bytes: number };
}

export type ProbeKind = "worktree_create" | "worktree_snapshot" | "worktree_remove" | "branch_push";

export type ProbeOp =
  | { kind: "worktree_create"; opId: string; intent: CreateIntent }
  | { kind: "worktree_snapshot"; opId: string; intent: SnapshotIntent }
  | { kind: "worktree_remove"; opId: string; intent: RemoveIntent }
  | { kind: "branch_push"; opId: string; intent: PushIntent };

/** 02 §4 step 6: `unknown` (the probe itself failed) makes the operation `uncertain`. */
export type ProbeResult = "done" | "not_done" | "unknown";

export interface WorkspaceProvider {
  /** Reads only (git rev-parse, git status); called before `thread_start`'s transaction (D68). */
  inspect(
    t: { threadId: string; type: ThreadType; title: string },
    base: { ref?: string; followsBranch?: string },
  ): Promise<WorkspacePlan>;
  /** `git worktree add`, repairing a partial add first (D68). Idempotent per intent. */
  prepare(intent: CreateIntent, opId: string): Promise<void>;
  /** Snapshot commit of a dirty worktree with the trailer `PP-Op: <opId>`; runs only after `int.reaped` (D67). */
  snapshot(intent: SnapshotIntent, opId: string): Promise<SnapshotResult>;
  /** Reads only: the diff stat of `baseSha..sha` (`pp deliver` shows it before asking, D194). */
  diffStat(q: DiffStatQuery): Promise<DiffStatResult>;
  /** Plain push from projectd's own environment (D34); rejects when the push fails. */
  push(intent: PushIntent, opId: string): Promise<{ pushedSha: string }>;
  /** `git worktree remove` (never forced) + prune; deletes the branch only when asked (`--delete-branch`). */
  cleanup(intent: RemoveIntent, opId: string): Promise<void>;
  /** The reconcilers' probes (02 §4 step 6). */
  probe(op: ProbeOp): Promise<ProbeResult>;
}
