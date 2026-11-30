// `LocalWorkspaceProvider` (02 §5, 04 §4): git worktrees under `$XDG_DATA_HOME/pi-projects/worktrees/<project-id>/`
// for `code` threads in a git project; the project root itself for `shared` (non-git `code`) and `none` (`readonly`).
// Every git call goes through `git.ts` (hooks off). Each method is idempotent per op id: it first looks at what a
// crashed earlier attempt left behind.

import { existsSync, lstatSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { PpError } from "@pp/protocol";
import type { ThreadType } from "../host/types.ts";
import { git, GitError, gitOk } from "./git.ts";
import { hasOpTrailer, opTrailer, worktreeNames } from "./names.ts";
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
} from "./types.ts";

/** Author and committer of snapshot commits (02 §5). */
const SNAPSHOT_IDENTITY = ["-c", "user.name=pi-projects", "-c", "user.email=pi-projects@localhost"] as const;

/** A ref or remote name passed to git as an argument: never an option. */
const SAFE_NAME = /^[A-Za-z0-9._/@:+^~{}-]+$/u;

function safeName(kind: string, v: string): string {
  if (v.startsWith("-") || !SAFE_NAME.test(v)) throw new PpError("E_SCHEMA", `invalid ${kind} ${JSON.stringify(v)}`);
  return v;
}

/** realpath of the longest existing prefix, so a path compares equal before and after it exists (macOS /var). */
function canon(p: string): string {
  const abs = resolve(p);
  try {
    return realpathSync(abs);
  } catch {
    const parent = dirname(abs);
    return parent === abs ? abs : join(canon(parent), basename(abs));
  }
}

interface WorktreeEntry {
  path: string;
  branch?: string;
  locked: boolean;
}

function parseWorktreeList(out: string): WorktreeEntry[] {
  const entries: WorktreeEntry[] = [];
  let cur: WorktreeEntry | undefined;
  for (const line of out.split("\n")) {
    if (line.startsWith("worktree ")) {
      cur = { path: canon(line.slice("worktree ".length)), locked: false };
      entries.push(cur);
    } else if (cur !== undefined && line.startsWith("branch ")) {
      cur.branch = line.slice("branch ".length);
    } else if (cur !== undefined && (line === "locked" || line.startsWith("locked "))) {
      cur.locked = true;
    }
  }
  return entries;
}

/** `git status --porcelain=v1 -z` → changed paths (a rename's source is skipped). */
function parseStatusZ(out: string): string[] {
  const tokens = out.split("\0").filter((t) => t !== "");
  const paths: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i] ?? "";
    paths.push(t.slice(3));
    if (t[0] === "R" || t[0] === "C") i++;
  }
  return paths;
}

function sizeOf(p: string): number {
  try {
    return lstatSync(p).size;
  } catch {
    return 0;
  }
}

export interface LocalWorkspaceOptions {
  /** The project root (`project.root`). */
  root: string;
  vcs: "git" | "none";
  /** `worktreesDir(dataRoot, projectId)` (names.ts). */
  worktreesDir: string;
}

export class LocalWorkspaceProvider implements WorkspaceProvider {
  private readonly root: string;
  private readonly vcs: "git" | "none";
  private readonly dir: string;

  constructor(opts: LocalWorkspaceOptions) {
    this.root = opts.root;
    this.vcs = opts.vcs;
    this.dir = opts.worktreesDir;
  }

  async inspect(
    t: { threadId: string; type: ThreadType; title: string },
    base: { ref?: string; followsBranch?: string },
  ): Promise<WorkspacePlan> {
    if (t.type === "readonly") return { kind: "none", cwd: this.root, baseDirty: false, dirtyCount: 0 };
    if (this.vcs === "none") return { kind: "shared", cwd: this.root, baseDirty: false, dirtyCount: 0 };
    const names = worktreeNames(this.dir, t.threadId, t.title);
    const baseRef = safeName("base ref", base.ref ?? base.followsBranch ?? "HEAD");
    const sha = await git(this.root, ["rev-parse", "--verify", "--quiet", `${baseRef}^{commit}`]);
    if (sha.code !== 0) throw new PpError("E_GIT", `base ${baseRef} does not name a commit`);
    // D27: uncommitted changes in the project root are never part of the worktree; the caller is warned.
    const dirty = await gitOk(this.root, ["status", "--porcelain", "--untracked-files=no"]);
    const dirtyCount = dirty.split("\n").filter((l) => l !== "").length;
    return {
      kind: "worktree",
      cwd: names.path,
      branch: names.branch,
      baseRef,
      baseSha: sha.stdout.trim(),
      baseDirty: dirtyCount > 0,
      dirtyCount,
    };
  }

  async prepare(intent: CreateIntent): Promise<void> {
    const branch = safeName("branch", intent.branch);
    if ((await this.createState(intent)) === "done") return;
    // Partial or locked (a crash inside `git worktree add`): remove it, prune, add again at the same path (D68).
    const entry = (await this.worktrees()).find((e) => e.path === canon(intent.path));
    if (entry !== undefined) await git(this.root, ["worktree", "remove", "--force", "--force", intent.path]);
    if (existsSync(intent.path) && this.isOurs(intent.path)) rmSync(intent.path, { recursive: true, force: true });
    await gitOk(this.root, ["worktree", "prune"]);
    mkdirSync(dirname(intent.path), { recursive: true, mode: 0o700 });
    const exists = await this.branchExists(branch);
    await gitOk(
      this.root,
      exists
        ? ["worktree", "add", intent.path, branch]
        : ["worktree", "add", "-b", branch, intent.path, safeName("base sha", intent.baseSha)],
    );
  }

  async snapshot(intent: SnapshotIntent, opId: string): Promise<SnapshotResult> {
    const wt = intent.path;
    const last = await gitOk(wt, ["log", "-1", "--format=%B", "HEAD"]);
    if (hasOpTrailer(last, opId)) {
      // A crash after the commit: the snapshot is HEAD and the head before it is its parent.
      const head = (await gitOk(wt, ["rev-parse", "HEAD"])).trim();
      const parent = (await gitOk(wt, ["rev-parse", "HEAD^"])).trim();
      return { headSha: parent, snapshotSha: head };
    }
    const headSha = (await gitOk(wt, ["rev-parse", "HEAD"])).trim();
    // Untracked files count; ignored files do not (02 §5).
    const changed = parseStatusZ(await gitOk(wt, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]));
    if (changed.length === 0) return { headSha };
    const bytes = changed.reduce((n, p) => n + sizeOf(join(wt, p)), 0);
    if (changed.length > intent.maxFiles || bytes > intent.maxBytes) {
      return { headSha, skipped: { files: changed.length, bytes } };
    }
    await gitOk(wt, ["add", "-A"]);
    await gitOk(wt, [
      ...SNAPSHOT_IDENTITY,
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--no-verify",
      "-q",
      "-m",
      `pi-projects snapshot of ${intent.threadId}`,
      "-m",
      opTrailer(opId),
    ]);
    return { headSha, snapshotSha: (await gitOk(wt, ["rev-parse", "HEAD"])).trim() };
  }

  async diffStat(q: DiffStatQuery): Promise<DiffStatResult> {
    const range = `${safeName("base sha", q.baseSha)}..${safeName("sha", q.sha)}`;
    const text = await gitOk(this.root, ["diff", "--stat", "--no-ext-diff", "--no-color", range]);
    const nums = await gitOk(this.root, ["diff", "--numstat", "--no-ext-diff", "--no-color", range]);
    let files = 0;
    let insertions = 0;
    let deletions = 0;
    for (const line of nums.split("\n")) {
      const [add, del] = line.split("\t");
      if (add === undefined || del === undefined) continue;
      files++;
      // `-` marks a binary file: it counts as a file and adds no lines.
      insertions += Number(add) || 0;
      deletions += Number(del) || 0;
    }
    return { files, insertions, deletions, text: text.trimEnd() };
  }

  async push(intent: PushIntent): Promise<{ pushedSha: string }> {
    const remote = safeName("remote", intent.remote);
    const branch = safeName("branch", intent.branch);
    const sha = safeName("sha", intent.sha);
    // Plain push of exactly the recorded sha, never forced (D34, D39).
    const r = await git(this.root, ["push", "--no-verify", remote, `${sha}:refs/heads/${branch}`]);
    if (r.code !== 0) {
      const rejected = /\[rejected\]|non-fast-forward|protected branch/iu.test(r.stderr);
      throw new PpError(rejected ? "E_PUSH_REJECTED" : "E_GIT", new GitError(["push", remote], r).message);
    }
    return { pushedSha: sha };
  }

  async cleanup(intent: RemoveIntent): Promise<void> {
    const branch = safeName("branch", intent.branch);
    const registered = (await this.worktrees()).some((e) => e.path === canon(intent.path));
    // Never forced: after the snapshot the worktree is clean; a dirty one (snapshot skipped) is kept and the op fails.
    if (registered && existsSync(intent.path)) await gitOk(this.root, ["worktree", "remove", intent.path]);
    await gitOk(this.root, ["worktree", "prune"]);
    if (intent.deleteBranch && (await this.branchExists(branch))) await gitOk(this.root, ["branch", "-D", branch]);
  }

  async probe(op: ProbeOp): Promise<ProbeResult> {
    try {
      switch (op.kind) {
        case "worktree_create":
          return await this.createState(op.intent);
        case "worktree_snapshot": {
          const r = await git(this.root, ["log", "-1", "--format=%B", `refs/heads/${op.intent.branch}`]);
          if (r.code !== 0) return "unknown";
          return hasOpTrailer(r.stdout, op.opId) ? "done" : "not_done";
        }
        case "worktree_remove":
          return (await this.worktrees()).some((e) => e.path === canon(op.intent.path)) ? "not_done" : "done";
        case "branch_push": {
          const r = await git(this.root, [
            "ls-remote",
            safeName("remote", op.intent.remote),
            `refs/heads/${op.intent.branch}`,
          ]);
          if (r.code !== 0) return "unknown";
          const remoteSha = r.stdout.split("\t")[0]?.trim() ?? "";
          return remoteSha === op.intent.sha ? "done" : "not_done";
        }
      }
    } catch {
      return "unknown";
    }
  }

  /**
   * D68: proven done only when the path is a registered worktree on the branch, its `git status --porcelain` is empty
   * and no `locked` marker remains (a crash inside `git worktree add` leaves the marker and a partial checkout).
   */
  private async createState(intent: CreateIntent): Promise<"done" | "not_done"> {
    const entry = (await this.worktrees()).find((e) => e.path === canon(intent.path));
    if (entry === undefined || entry.locked || entry.branch !== `refs/heads/${intent.branch}`) return "not_done";
    if (!existsSync(intent.path)) return "not_done";
    const status = await git(intent.path, ["status", "--porcelain"]);
    return status.code === 0 && status.stdout.trim() === "" ? "done" : "not_done";
  }

  private async worktrees(): Promise<WorktreeEntry[]> {
    return parseWorktreeList(await gitOk(this.root, ["worktree", "list", "--porcelain"]));
  }

  private async branchExists(branch: string): Promise<boolean> {
    return (await git(this.root, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`])).code === 0;
  }

  /** Only a path inside this project's worktrees dir is ever deleted by projectd. */
  private isOurs(p: string): boolean {
    const rel = relative(canon(this.dir), canon(p));
    return rel !== "" && !rel.startsWith("..") && !rel.includes(`..${sep}`);
  }
}
