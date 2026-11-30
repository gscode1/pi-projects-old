// `FakeWorkspaceProvider`: the second `WorkspaceProvider` (D24), an in-memory model of a git project with worktrees,
// branches and remotes. The contract suite (test/workspace-contract.test.ts) runs against it and the local provider;
// T1 tests of the workspace operations and the thread runtime use it with fault switches.

import { PpError } from "@pp/protocol";
import type { ThreadType } from "../host/types.ts";
import { hasOpTrailer, opTrailer, worktreeNames } from "../workspace/names.ts";
import type {
  CreateIntent,
  DiffStatQuery,
  DiffStatResult,
  ProbeOp,
  ProbeResult,
  PushIntent,
  RemoveIntent,
  SnapshotIntent,
  SnapshotResult,
  WorkspacePlan,
  WorkspaceProvider,
} from "../workspace/types.ts";
import { testModule } from "./sentinel.ts";

testModule("__pp_test_sentinel__ fake-workspace-provider");

interface FakeCommit {
  parent: string | null;
  message: string;
  /** Files this commit changes (a snapshot: the worktree's dirty files), each counted as one inserted line. */
  files?: string[];
}

interface FakeWorktree {
  branch: string;
  /** path → size in bytes of each uncommitted (tracked or untracked) change. */
  dirty: Map<string, number>;
  /** A crash inside `git worktree add`: the `locked` marker and a partial checkout remain (D68). */
  partial: boolean;
}

export type FakeWorkspaceMethod = "inspect" | "prepare" | "snapshot" | "push" | "cleanup" | "probe" | "diffStat";

export interface FakeWorkspaceCall {
  method: FakeWorkspaceMethod;
  opId?: string;
  threadId?: string;
}

export class FakeWorkspaceProvider implements WorkspaceProvider {
  readonly root: string;
  readonly dir: string;
  readonly vcs: "git" | "none";
  readonly calls: FakeWorkspaceCall[] = [];
  readonly worktrees = new Map<string, FakeWorktree>();
  readonly branches = new Map<string, string>();
  readonly commits = new Map<string, FakeCommit>();
  /** remote → branch → sha; a remote in `brokenRemotes` refuses pushes and probes. */
  readonly remotes = new Map<string, Map<string, string>>();
  readonly brokenRemotes = new Set<string>();
  rootHead: string;
  rootDirty = 0;
  /** The next call of the method rejects with this error (once). */
  private readonly faults = new Map<FakeWorkspaceMethod, Error>();
  /** While set, every probe answers `unknown` (git itself fails). */
  probeFails = false;
  private seq = 0;

  constructor(opts: { root: string; worktreesDir: string; vcs?: "git" | "none" }) {
    this.root = opts.root;
    this.dir = opts.worktreesDir;
    this.vcs = opts.vcs ?? "git";
    this.rootHead = this.commit(null, "initial");
  }

  failNext(method: FakeWorkspaceMethod, error: Error = new PpError("E_GIT", `fake ${method} failure`)): void {
    this.faults.set(method, error);
  }

  addRemote(name: string): void {
    this.remotes.set(name, new Map());
  }

  /** An uncommitted change of `bytes` in the worktree at `path`. */
  write(path: string, file: string, bytes: number): void {
    const wt = this.worktrees.get(path);
    if (wt === undefined) throw new Error(`no fake worktree at ${path}`);
    wt.dirty.set(file, bytes);
  }

  /** What a kill -9 inside `git worktree add` leaves: branch created, worktree registered, locked and partial. */
  crashInsideAdd(intent: CreateIntent): void {
    if (!this.branches.has(intent.branch)) this.branches.set(intent.branch, intent.baseSha);
    this.worktrees.set(intent.path, { branch: intent.branch, dirty: new Map([["<partial>", 1]]), partial: true });
  }

  lastMessage(branch: string): string | undefined {
    const sha = this.branches.get(branch);
    return sha === undefined ? undefined : this.commits.get(sha)?.message;
  }

  inspect(
    t: { threadId: string; type: ThreadType; title: string },
    base: { ref?: string; followsBranch?: string },
  ): Promise<WorkspacePlan> {
    return this.call({ method: "inspect", threadId: t.threadId }, () => {
      if (t.type === "readonly") return { kind: "none", cwd: this.root, baseDirty: false, dirtyCount: 0 };
      if (this.vcs === "none") return { kind: "shared", cwd: this.root, baseDirty: false, dirtyCount: 0 };
      const names = worktreeNames(this.dir, t.threadId, t.title);
      const ref = base.ref ?? base.followsBranch ?? "HEAD";
      const baseSha = ref === "HEAD" ? this.rootHead : (this.branches.get(ref) ?? (this.commits.has(ref) ? ref : null));
      if (baseSha === null) throw new PpError("E_GIT", `base ${ref} does not name a commit`);
      return {
        kind: "worktree",
        cwd: names.path,
        branch: names.branch,
        baseRef: ref,
        baseSha,
        baseDirty: this.rootDirty > 0,
        dirtyCount: this.rootDirty,
      };
    });
  }

  prepare(intent: CreateIntent, opId: string): Promise<void> {
    return this.call({ method: "prepare", opId, threadId: intent.threadId }, () => {
      if (this.createState(intent) === "done") return;
      this.worktrees.delete(intent.path);
      if (!this.branches.has(intent.branch)) this.branches.set(intent.branch, intent.baseSha);
      this.worktrees.set(intent.path, { branch: intent.branch, dirty: new Map(), partial: false });
    });
  }

  snapshot(intent: SnapshotIntent, opId: string): Promise<SnapshotResult> {
    return this.call({ method: "snapshot", opId, threadId: intent.threadId }, () => {
      const wt = this.worktrees.get(intent.path);
      const head = wt === undefined ? undefined : this.branches.get(wt.branch);
      if (wt === undefined || head === undefined) throw new PpError("E_GIT", `no worktree at ${intent.path}`);
      const last = this.commits.get(head);
      if (last !== undefined && hasOpTrailer(last.message, opId)) {
        return { headSha: last.parent ?? head, snapshotSha: head };
      }
      const files = wt.dirty.size;
      if (files === 0) return { headSha: head };
      const bytes = [...wt.dirty.values()].reduce((a, b) => a + b, 0);
      if (files > intent.maxFiles || bytes > intent.maxBytes) return { headSha: head, skipped: { files, bytes } };
      const sha = this.commit(head, `pi-projects snapshot of ${intent.threadId}\n\n${opTrailer(opId)}\n`, [
        ...wt.dirty.keys(),
      ]);
      this.branches.set(wt.branch, sha);
      wt.dirty.clear();
      return { headSha: head, snapshotSha: sha };
    });
  }

  diffStat(q: DiffStatQuery): Promise<DiffStatResult> {
    return this.call({ method: "diffStat" }, () => {
      const files = new Set<string>();
      for (
        let cur: string | null = q.sha;
        cur !== null && cur !== q.baseSha;
        cur = this.commits.get(cur)?.parent ?? null
      ) {
        for (const f of this.commits.get(cur)?.files ?? []) files.add(f);
      }
      const names = [...files].sort();
      return {
        files: names.length,
        insertions: names.length,
        deletions: 0,
        text: names.map((f) => ` ${f} | 1 +`).join("\n"),
      };
    });
  }

  push(intent: PushIntent, opId: string): Promise<{ pushedSha: string }> {
    return this.call({ method: "push", opId, threadId: intent.threadId }, () => {
      const remote = this.remotes.get(intent.remote);
      if (remote === undefined || this.brokenRemotes.has(intent.remote)) {
        throw new PpError("E_GIT", `fake push to ${intent.remote} failed`);
      }
      const current = remote.get(intent.branch);
      if (current !== undefined && current !== intent.sha && !this.descends(intent.sha, current)) {
        throw new PpError("E_PUSH_REJECTED", "non-fast-forward");
      }
      remote.set(intent.branch, intent.sha);
      return { pushedSha: intent.sha };
    });
  }

  cleanup(intent: RemoveIntent, opId: string): Promise<void> {
    return this.call({ method: "cleanup", opId, threadId: intent.threadId }, () => {
      const wt = this.worktrees.get(intent.path);
      if (wt !== undefined && wt.dirty.size > 0) throw new PpError("E_GIT", "worktree contains modified files");
      this.worktrees.delete(intent.path);
      if (intent.deleteBranch) this.branches.delete(intent.branch);
    });
  }

  probe(op: ProbeOp): Promise<ProbeResult> {
    return this.call({ method: "probe", opId: op.opId, threadId: op.intent.threadId }, (): ProbeResult => {
      if (this.probeFails) return "unknown";
      switch (op.kind) {
        case "worktree_create":
          return this.createState(op.intent);
        case "worktree_snapshot":
          return hasOpTrailer(this.lastMessage(op.intent.branch) ?? "", op.opId) ? "done" : "not_done";
        case "worktree_remove":
          return this.worktrees.has(op.intent.path) ? "not_done" : "done";
        case "branch_push": {
          const remote = this.remotes.get(op.intent.remote);
          if (remote === undefined || this.brokenRemotes.has(op.intent.remote)) return "unknown";
          return remote.get(op.intent.branch) === op.intent.sha ? "done" : "not_done";
        }
      }
    });
  }

  private createState(intent: CreateIntent): "done" | "not_done" {
    const wt = this.worktrees.get(intent.path);
    return wt !== undefined && !wt.partial && wt.branch === intent.branch && wt.dirty.size === 0 ? "done" : "not_done";
  }

  private commit(parent: string | null, message: string, files?: string[]): string {
    const sha = (++this.seq).toString(16).padStart(40, "0");
    this.commits.set(sha, { parent, message, ...(files === undefined ? {} : { files }) });
    return sha;
  }

  private descends(sha: string, ancestor: string): boolean {
    for (let cur: string | null = sha; cur !== null; cur = this.commits.get(cur)?.parent ?? null) {
      if (cur === ancestor) return true;
    }
    return false;
  }

  private async call<T>(c: FakeWorkspaceCall, fn: () => T): Promise<T> {
    this.calls.push(c);
    await Promise.resolve();
    const fault = this.faults.get(c.method);
    if (fault !== undefined) {
      this.faults.delete(c.method);
      throw fault;
    }
    return fn();
  }
}
