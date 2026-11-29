// M4-2: the workspace operations end to end over LocalWorkspaceProvider in a git fixture (02 §5; D27, D39, D67, D68).

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LocalWorkspaceProvider } from "../src/workspace/local.ts";
import { worktreesDir } from "../src/workspace/names.ts";
import type { CreateIntent } from "../src/workspace/types.ts";
import { gitFixture, sh } from "./workspace-harness.ts";
import { wsStore } from "./workspace-fixture.ts";

function setup() {
  const { root, dataRoot } = gitFixture();
  const provider = new LocalWorkspaceProvider({ root, vcs: "git", worktreesDir: worktreesDir(dataRoot, "p1") });
  return { root, dataRoot, s: wsStore(provider, { root }) };
}

describe("LocalWorkspaceProvider through the workspace operations", () => {
  it("code thread: worktree path and branch, dirty base excluded, snapshot with PP-Op trailer, no push", async () => {
    const { root, dataRoot, s } = setup();
    const bare = join(root, "..", "origin.git");
    sh(root, "init", "-q", "--bare", bare);
    sh(root, "remote", "add", "origin", bare);
    writeFileSync(join(root, "README.md"), "uncommitted\n");
    const plan = await s.svc.inspect({ threadId: "t1", type: "code", title: "Add a CLI flag" });
    expect(plan).toMatchObject({
      kind: "worktree",
      cwd: join(dataRoot, "worktrees", "p1", "t1-add-a-cli-flag"),
      branch: "pp/t1-add-a-cli-flag",
      baseDirty: true,
      dirtyCount: 1,
    });
    const { threadId } = s.start(1, plan);
    expect(existsSync(plan.cwd)).toBe(false);
    expect(await s.svc.create(threadId)).toBe("active");
    expect(readFileSync(join(plan.cwd, "README.md"), "utf8")).toBe("hello\n");
    expect(sh(plan.cwd, "rev-parse", "--abbrev-ref", "HEAD")).toBe("pp/t1-add-a-cli-flag");

    writeFileSync(join(plan.cwd, "flag.ts"), "export const flag = 1;\n");
    const run = s.openRun(threadId);
    const { snapshotOpId } = s.txns.tx("run_end", (db) => {
      db.prepare(`UPDATE threads SET state = 'done', terminal_at = ? WHERE id = ?`).run(s.clock.wallMs(), threadId);
      return s.svc.terminal(db, threadId);
    });
    s.endRun(run);
    const snap = await s.svc.snapshot(threadId);
    expect(snap?.headSha).toBe(plan.baseSha);
    expect(sh(root, "log", "-1", "--format=%B", "pp/t1-add-a-cli-flag")).toContain(`PP-Op: ${snapshotOpId}`);
    expect(sh(root, "log", "-1", "--format=%an", "pp/t1-add-a-cli-flag")).toBe("pi-projects");
    expect(sh(plan.cwd, "status", "--porcelain")).toBe("");
    expect(sh(root, "ls-remote", "origin")).toBe("");

    expect(await s.svc.deliver(threadId, { remote: "origin", actor: "operator" })).toMatchObject({
      pushedSha: snap?.snapshotSha,
    });
    expect(sh(root, "ls-remote", "origin", "refs/heads/pp/t1-add-a-cli-flag")).toContain(snap?.snapshotSha ?? "?");

    s.txns.tx("snapshot", (db) => s.svc.close(db, threadId, { deleteBranch: false }));
    expect(await s.svc.remove(threadId)).toBe("removed");
    expect(existsSync(plan.cwd)).toBe(false);
    expect(sh(root, "rev-parse", "--verify", "pp/t1-add-a-cli-flag")).toBe(snap?.snapshotSha);
  });

  it("the reconciler repairs a worktree add killed mid-checkout (D68)", async () => {
    const { root, s } = setup();
    const plan = await s.svc.inspect({ threadId: "t1", type: "code", title: "work" });
    const { opId } = s.start(1, plan);
    const intent = JSON.parse(s.op(opId ?? "").intent ?? "") as CreateIntent;
    sh(root, "worktree", "add", "-q", "-b", intent.branch, intent.path, intent.baseSha);
    writeFileSync(join(root, ".git", "worktrees", "t1-work", "locked"), "initializing");
    sh(intent.path, "rm", "-q", "README.md");
    expect(await s.svc.reconcile()).toEqual({ done: 1, failed: 0, uncertain: 0 });
    expect(s.row("t1")).toMatchObject({ status: "active" });
    expect(readFileSync(join(intent.path, "README.md"), "utf8")).toBe("hello\n");
    expect(sh(root, "worktree", "list", "--porcelain")).not.toContain("locked");
  });

  it("repository hooks never run in projectd's git calls", async () => {
    const { root, s } = setup();
    const marker = join(root, "..", "hook-ran");
    for (const hook of ["post-checkout", "pre-commit", "commit-msg", "post-commit"]) {
      writeFileSync(join(root, ".git", "hooks", hook), `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 });
    }
    const plan = await s.svc.inspect({ threadId: "t1", type: "code", title: "hooks" });
    s.start(1, plan);
    await s.svc.create("t1");
    writeFileSync(join(plan.cwd, "x"), "x");
    s.txns.tx("run_end", (db) => {
      db.prepare(`UPDATE threads SET state = 'done' WHERE id = 't1'`).run();
      return s.svc.terminal(db, "t1");
    });
    expect((await s.svc.snapshot("t1"))?.snapshotSha).toBeDefined();
    expect(existsSync(marker)).toBe(false);
  });
});
