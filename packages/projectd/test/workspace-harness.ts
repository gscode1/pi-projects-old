// Harnesses for the WorkspaceProvider contract (D24): a real git fixture for LocalWorkspaceProvider and the in-memory
// FakeWorkspaceProvider, behind one interface.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { FakeWorkspaceProvider } from "../src/testing/fake-workspace-provider.ts";
import { LocalWorkspaceProvider } from "../src/workspace/local.ts";
import { worktreesDir } from "../src/workspace/names.ts";
import type { CreateIntent, WorkspaceProvider } from "../src/workspace/types.ts";
import { tempDir } from "./helpers.ts";

export interface WsHarness {
  name: string;
  provider: WorkspaceProvider;
  root: string;
  dir: string;
  /** A tracked change in the project root (D27). */
  dirtyRoot(): void;
  /** An uncommitted file of `bytes` in a worktree. */
  write(path: string, file: string, bytes: number): void;
  crashInsideAdd(intent: CreateIntent): void;
  /** Adds a reachable remote and returns its name. */
  addRemote(): string;
  breakRemote(name: string): void;
  branchTip(branch: string): string | undefined;
  lastMessage(branch: string): string | undefined;
  exists(path: string): boolean;
}

const ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));

export function sh(cwd: string, ...args: string[]): string {
  return execFileSync(
    "git",
    ["-C", cwd, "-c", "user.name=test", "-c", "user.email=test@localhost", "-c", "commit.gpgsign=false", ...args],
    { encoding: "utf8", env: ENV, stdio: ["ignore", "pipe", "pipe"] },
  ).trim();
}

/** A git repository with one commit (`README.md`), in a temp dir. */
export function gitFixture(): { root: string; dataRoot: string } {
  const base = tempDir("pp-ws-");
  const root = join(base, "project");
  mkdirSync(root);
  sh(root, "init", "-q", "-b", "main");
  writeFileSync(join(root, "README.md"), "hello\n");
  sh(root, "add", "README.md");
  sh(root, "commit", "-q", "-m", "initial");
  return { root, dataRoot: join(base, "data", "pi-projects") };
}

export function localHarness(opts: { vcs?: "git" | "none" } = {}): WsHarness {
  const { root, dataRoot } = gitFixture();
  const vcs = opts.vcs ?? "git";
  if (vcs === "none") rmSync(join(root, ".git"), { recursive: true, force: true });
  const dir = worktreesDir(dataRoot, "p1");
  const provider = new LocalWorkspaceProvider({ root, vcs, worktreesDir: dir });
  let remotes = 0;
  return {
    name: "LocalWorkspaceProvider",
    provider,
    root,
    dir,
    dirtyRoot: () => writeFileSync(join(root, "README.md"), "changed\n"),
    write: (path, file, bytes) => writeFileSync(join(path, file), "x".repeat(bytes)),
    crashInsideAdd: (intent) => {
      mkdirSync(dir, { recursive: true });
      sh(root, "worktree", "add", "-q", "-b", intent.branch, intent.path, intent.baseSha);
      // What a kill -9 during checkout leaves: the `locked` marker and files missing from the tree.
      const gitdir = join(root, ".git", "worktrees", basename(intent.path));
      writeFileSync(join(gitdir, "locked"), "initializing");
      for (const f of readdirSync(intent.path)) if (f !== ".git") rmSync(join(intent.path, f), { recursive: true });
    },
    addRemote: () => {
      const name = `r${++remotes}`;
      const bare = join(root, "..", `${name}.git`);
      execFileSync("git", ["init", "-q", "--bare", bare], { env: ENV });
      sh(root, "remote", "add", name, bare);
      return name;
    },
    breakRemote: (name) => sh(root, "remote", "set-url", name, join(root, "..", "missing.git")),
    branchTip: (branch) => {
      try {
        return sh(root, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`);
      } catch {
        return undefined;
      }
    },
    lastMessage: (branch) => {
      try {
        return sh(root, "log", "-1", "--format=%B", `refs/heads/${branch}`);
      } catch {
        return undefined;
      }
    },
    exists: (path) => existsSync(path),
  };
}

export function fakeHarness(opts: { vcs?: "git" | "none" } = {}): WsHarness {
  const root = "/fake/project";
  const dir = "/fake/data/pi-projects/worktrees/p1";
  const provider = new FakeWorkspaceProvider({ root, worktreesDir: dir, vcs: opts.vcs ?? "git" });
  let remotes = 0;
  return {
    name: "FakeWorkspaceProvider",
    provider,
    root,
    dir,
    dirtyRoot: () => (provider.rootDirty = 1),
    write: (path, file, bytes) => provider.write(path, file, bytes),
    crashInsideAdd: (intent) => provider.crashInsideAdd(intent),
    addRemote: () => {
      const name = `r${++remotes}`;
      provider.addRemote(name);
      return name;
    },
    breakRemote: (name) => provider.brokenRemotes.add(name),
    branchTip: (branch) => provider.branches.get(branch),
    lastMessage: (branch) => provider.lastMessage(branch),
    exists: (path) => provider.worktrees.has(path),
  };
}
