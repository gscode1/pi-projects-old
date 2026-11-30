// An in-process projectd for the `pp` verb tests (M6-6, T1): a real project store and operator socket, the card,
// core and operator-verb methods, and a `WorkspaceService` over a real git project (`LocalWorkspaceProvider`) or the
// fake provider. No child process and no scheduler, so threads are rows a test creates; time is a `FakeClock`.

import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { addCardMethods } from "../cards/methods.ts";
import { type Clock } from "../clock/index.ts";
import { type EffectiveConfig, loadConfig } from "../config/load.ts";
import { PI_CATALOG_PRICES } from "../config/pi-catalog.ts";
import { createIdGen, type IdGen } from "../ids.ts";
import { Operations } from "../ops/operations.ts";
import { coreMethods } from "../opsock/core.ts";
import type { MethodTable } from "../opsock/methods.ts";
import { OperatorSocket } from "../opsock/server.ts";
import { addOperatorVerbMethods, type OperatorVerbEnv } from "../opverbs/index.ts";
import { systemProcessTable } from "../os/proc.ts";
import { type Db, openProjectDb } from "../store/db.ts";
import { Txns } from "../store/txn.ts";
import { threadWorkspaceHooks } from "../thread/workspace-hooks.ts";
import { LocalWorkspaceProvider } from "../workspace/local.ts";
import { WorkspaceService } from "../workspace/service.ts";
import { worktreesDir } from "../workspace/names.ts";
import type { WorkspaceProvider } from "../workspace/types.ts";
import { FakeClock } from "./clock.ts";
import { FakeWorkspaceProvider } from "./fake-workspace-provider.ts";
import { createTestProject, type TestProject } from "./project.ts";
import { testModule } from "./sentinel.ts";

testModule("__pp_test_sentinel__ verb-daemon");

const GIT_ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));

/** `git -C <cwd> …` with a fixed identity and no hooks or signing. */
export function gitIn(cwd: string, ...args: string[]): string {
  return execFileSync(
    "git",
    ["-C", cwd, "-c", "user.name=test", "-c", "user.email=test@localhost", "-c", "commit.gpgsign=false", ...args],
    { encoding: "utf8", env: GIT_ENV, stdio: ["ignore", "pipe", "pipe"] },
  ).trim();
}

export interface VerbDaemonOptions {
  /** `git` (default): the project root is a real repository and pushes go to real bare remotes. `fake`: in memory. */
  workspace?: "git" | "fake";
  snapshotMaxFiles?: number;
}

export interface DoneThread {
  threadId: string;
  seq: number;
  branch: string;
  /** The snapshot commit, or the head when the cap skipped the snapshot. */
  sha: string;
  cwd: string;
}

export interface VerbDaemon {
  dir: string;
  project: TestProject;
  /** `--socket` for `pp`. */
  socketPath: string;
  db: Db;
  clock: FakeClock;
  ids: IdGen;
  txns: Txns;
  ops: Operations;
  config: EffectiveConfig;
  workspace: WorkspaceService;
  provider: WorkspaceProvider;
  sock: OperatorSocket;
  verbEnv: OperatorVerbEnv;
  /** Post-commit tasks started by the verbs (cancel, close); `settle` awaits them. */
  settle(): Promise<void>;
  /** A thread row in `state`, without a workspace. */
  thread(seq: number, state: string, opts?: { type?: "code" | "readonly"; title?: string; cause?: string }): string;
  /** A code thread with a worktree whose `files` were written, ended `done` and snapshotted (D67). */
  doneThread(seq: number, files: Record<string, string>): Promise<DoneThread>;
  /** A bare repository registered as remote `name` of the project root (git workspaces only). */
  addRemote(name: string): string;
  /** Another clone's push to the bare remote: makes the remote's branch diverge from ours. */
  pushFromElsewhere(remote: string, branch: string, file: string): void;
  /** The tip of `branch` in the bare remote, if any. */
  remoteTip(remote: string, branch: string): string | undefined;
  /** An `uncertain` operation, as a failed probe leaves it (02 §1.5). */
  uncertainOp(tool: string): string;
  stop(): Promise<void>;
}

export async function startVerbDaemon(dir: string, opts: VerbDaemonOptions = {}): Promise<VerbDaemon> {
  const useGit = (opts.workspace ?? "git") === "git";
  const clock = new FakeClock({ wallMs: Date.UTC(2026, 10, 29, 12) });
  const project = createTestProject(dir, { projectId: "repo", vcs: "git", clock: clock as Clock });
  const { repo, paths } = project;
  if (useGit) {
    gitIn(repo, "init", "-q", "-b", "main");
    gitIn(repo, "add", "README.md");
    gitIn(repo, "commit", "-q", "-m", "initial");
  }
  const db = openProjectDb(paths.projectDb, paths.backups, clock).db;
  db.prepare("INSERT INTO project (id, root, vcs) VALUES (1, ?, 'git')").run(repo);
  db.prepare("INSERT INTO meta (k, v) VALUES ('project_id', 'repo') ON CONFLICT (k) DO NOTHING").run();
  db.prepare(
    "INSERT INTO daemon_boots (pid, pid_start, os_boot_id, pkg_version, started_at) VALUES (?, 1, 'b', '0', ?)",
  ).run(process.pid, clock.wallMs());
  const buildConfig = (settings: { key: string; value: string }[]): EffectiveConfig =>
    loadConfig({ projectFile: paths.configToml, settings, prices: PI_CATALOG_PRICES, env: {} });
  const config = buildConfig([]);
  const ids = createIdGen(clock);
  const txns = new Txns(db);
  const ops = new Operations({ txns, clock, ids });
  const wtDir = worktreesDir(paths.dataRoot, "repo");
  const provider: WorkspaceProvider = useGit
    ? new LocalWorkspaceProvider({ root: repo, vcs: "git", worktreesDir: wtDir })
    : new FakeWorkspaceProvider({ root: repo, worktreesDir: wtDir, vcs: "git" });
  const limits = { snapshotMaxFiles: opts.snapshotMaxFiles ?? 1000, snapshotMaxBytes: 50 * 1024 * 1024 };
  const workspace = new WorkspaceService({
    db,
    txns,
    ops,
    clock,
    ids,
    provider,
    hooks: threadWorkspaceHooks({ clock, ids, config }),
    limits: () => limits,
  });
  const tasks: Promise<unknown>[] = [];
  const verbEnv: OperatorVerbEnv = {
    db,
    txns,
    clock,
    ids,
    ops,
    config,
    workspace,
    threads: () => undefined,
    paths,
    buildConfig,
    background: (_what, task) => void tasks.push(task),
  };
  const runDir = join(dir, "sock");
  mkdirSync(runDir, { mode: 0o700 });
  chmodSync(runDir, 0o700);
  const socketPath = join(runDir, "repo", "op.sock");
  const methods: MethodTable = addOperatorVerbMethods(
    addCardMethods(coreMethods(), () => verbEnv),
    () => verbEnv,
  );
  const sock = await OperatorSocket.open({
    socketPath,
    ownedDirs: [join(runDir, "repo")],
    deps: { db, clock, ids, projectId: "repo" },
    methods,
    server: { root: repo, pkgVersion: "0.0.0", piVersion: "1.7.0", build: "test" },
    procs: systemProcessTable,
    liveChildren: () => ({ pids: new Set(), pgids: new Set(), shellPgids: new Set() }),
  });

  const insertThread = (seq: number, state: string, o: { type?: string; title?: string; cause?: string } = {}) => {
    const threadId = `t${seq}`;
    const now = clock.wallMs();
    db.prepare(
      `INSERT INTO threads (id, seq, title, type, brief, state, state_cause, state_since, deadline_ms, created_at)
       VALUES (?, ?, ?, ?, 'brief', ?, ?, ?, 3600000, ?)`,
    ).run(threadId, seq, o.title ?? `task ${seq}`, o.type ?? "code", state, o.cause ?? null, now, now);
    return threadId;
  };

  let remotes = 0;
  const d: VerbDaemon = {
    dir,
    project,
    socketPath,
    db,
    clock,
    ids,
    txns,
    ops,
    config,
    workspace,
    provider,
    sock,
    verbEnv,
    settle: async () => {
      await Promise.all(tasks.splice(0));
    },
    thread: (seq, state, o) => insertThread(seq, state, o),
    doneThread: async (seq, files) => {
      const threadId = `t${seq}`;
      const plan = await workspace.inspect({ threadId, type: "code", title: `task ${seq}` }, {});
      txns.tx("thread_start", (tx) => {
        const now = clock.wallMs();
        tx.prepare(
          `INSERT INTO threads (id, seq, title, type, brief, state, state_since, deadline_ms, created_at)
           VALUES (?, ?, ?, 'code', 'brief', 'queued', ?, 3600000, ?)`,
        ).run(threadId, seq, `task ${seq}`, now, now);
        workspace.register(tx, threadId, plan);
      });
      await workspace.create(threadId);
      for (const [name, text] of Object.entries(files)) {
        if (provider instanceof FakeWorkspaceProvider) provider.write(plan.cwd, name, text.length);
        else writeFileSync(join(plan.cwd, name), text);
      }
      txns.tx("run_end", (tx) => {
        tx.prepare("UPDATE threads SET state = 'done', terminal_at = ? WHERE id = ?").run(clock.wallMs(), threadId);
        workspace.terminal(tx, threadId);
      });
      const snap = await workspace.snapshot(threadId);
      return {
        threadId,
        seq,
        branch: plan.branch ?? "",
        sha: snap?.snapshotSha ?? snap?.headSha ?? "",
        cwd: plan.cwd,
      };
    },
    addRemote: (name) => {
      if (provider instanceof FakeWorkspaceProvider) {
        provider.addRemote(name);
        return name;
      }
      const bare = join(dir, `${name}-${++remotes}.git`);
      execFileSync("git", ["init", "-q", "--bare", bare], { env: GIT_ENV });
      gitIn(repo, "remote", "add", name, bare);
      return bare;
    },
    pushFromElsewhere: (remote, branch, file) => {
      const bare = gitIn(repo, "remote", "get-url", remote);
      const clone = join(dir, `clone-${++remotes}`);
      execFileSync("git", ["clone", "-q", bare, clone], { env: GIT_ENV, stdio: "ignore" });
      gitIn(clone, "checkout", "-q", "-B", branch, `origin/${branch}`);
      writeFileSync(join(clone, file), "elsewhere\n");
      gitIn(clone, "add", file);
      gitIn(clone, "commit", "-q", "-m", "elsewhere");
      gitIn(clone, "push", "-q", "origin", `${branch}:refs/heads/${branch}`);
    },
    remoteTip: (remote, branch) => {
      if (provider instanceof FakeWorkspaceProvider) return provider.remotes.get(remote)?.get(branch);
      const bare = gitIn(repo, "remote", "get-url", remote);
      try {
        return gitIn(bare, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`);
      } catch {
        return undefined;
      }
    },
    uncertainOp: (tool) => {
      const id = ids();
      db.prepare(
        `INSERT INTO operations (id, scope, actor, tool, class, identity_digest, args_digest, args, status, created_at)
         VALUES (?, ?, 'projectd', ?, 'external', ?, 'a', '{}', 'uncertain', ?)`,
      ).run(id, `sys:${tool}:t1`, tool, id, clock.wallMs());
      return id;
    },
    stop: async () => {
      await sock.close();
      db.close();
    },
  };
  return d;
}
