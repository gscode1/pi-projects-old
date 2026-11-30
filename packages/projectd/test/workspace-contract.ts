// M4-2: one WorkspaceProvider contract (02 §5, §4 step 6; 04 §4; D24, D27, D39, D67, D68) run against
// LocalWorkspaceProvider (a real git fixture) and FakeWorkspaceProvider.

import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { CreateIntent, WorkspacePlan } from "../src/workspace/types.ts";
import { localHarness, type WsHarness } from "./workspace-harness.ts";

const BIG = 1_000_000;

function createIntent(plan: WorkspacePlan, threadId = "t1"): CreateIntent {
  if (plan.branch === undefined || plan.baseSha === undefined) throw new Error("not a worktree plan");
  return { threadId, path: plan.cwd, branch: plan.branch, baseSha: plan.baseSha };
}

export function workspaceContract(makes: readonly ((opts?: { vcs?: "git" | "none" }) => WsHarness)[]): void {
  for (const make of makes) {
    const label = make === localHarness ? "LocalWorkspaceProvider" : "FakeWorkspaceProvider";
    describe(`WorkspaceProvider contract: ${label}`, () => {
      async function prepared(h: WsHarness, title = "Fix the login bug") {
        const plan = await h.provider.inspect({ threadId: "t1", type: "code", title }, {});
        const intent = createIntent(plan);
        await h.provider.prepare(intent, "op-create");
        return { plan, intent };
      }

      it("inspect names a code thread's worktree pp/<tid>-<slug> under the worktrees dir, based on HEAD", async () => {
        const h = make();
        const plan = await h.provider.inspect({ threadId: "t7", type: "code", title: "Fix the Login bug!" }, {});
        expect(plan).toMatchObject({
          kind: "worktree",
          cwd: join(h.dir, "t7-fix-the-login-bug"),
          branch: "pp/t7-fix-the-login-bug",
          baseRef: "HEAD",
          baseDirty: false,
          dirtyCount: 0,
        });
        expect(plan.baseSha).toMatch(/^[0-9a-f]{40}$/u);
        expect(h.exists(plan.cwd)).toBe(false);
      });

      it("a readonly thread gets kind none at the project root; non-git code gets shared", async () => {
        const h = make();
        expect(await h.provider.inspect({ threadId: "t1", type: "readonly", title: "x" }, {})).toEqual({
          kind: "none",
          cwd: h.root,
          baseDirty: false,
          dirtyCount: 0,
        });
        const n = make({ vcs: "none" });
        expect(await n.provider.inspect({ threadId: "t2", type: "code", title: "x" }, {})).toMatchObject({
          kind: "shared",
          cwd: n.root,
        });
      });

      it("a dirty base warns with a count and never refuses (D27)", async () => {
        const h = make();
        h.dirtyRoot();
        const plan = await h.provider.inspect({ threadId: "t1", type: "code", title: "x" }, {});
        expect(plan).toMatchObject({ kind: "worktree", baseDirty: true, dirtyCount: 1 });
        await h.provider.prepare(createIntent(plan), "op-1");
        expect(await h.provider.probe({ kind: "worktree_create", opId: "op-1", intent: createIntent(plan) })).toBe(
          "done",
        );
      });

      it("prepare adds the worktree on its branch at the base sha and is idempotent", async () => {
        const h = make();
        const plan = await h.provider.inspect({ threadId: "t1", type: "code", title: "work" }, {});
        const intent = createIntent(plan);
        expect(await h.provider.probe({ kind: "worktree_create", opId: "op", intent })).toBe("not_done");
        await h.provider.prepare(intent, "op");
        await h.provider.prepare(intent, "op");
        expect(h.exists(plan.cwd)).toBe(true);
        expect(h.branchTip("pp/t1-work")).toBe(plan.baseSha);
        expect(await h.provider.probe({ kind: "worktree_create", opId: "op", intent })).toBe("done");
      });

      it("the stricter worktree_create probe sees a partial, locked add as not done; prepare repairs it (D68)", async () => {
        const h = make();
        const plan = await h.provider.inspect({ threadId: "t1", type: "code", title: "work" }, {});
        const intent = createIntent(plan);
        h.crashInsideAdd(intent);
        expect(await h.provider.probe({ kind: "worktree_create", opId: "op", intent })).toBe("not_done");
        await h.provider.prepare(intent, "op");
        expect(await h.provider.probe({ kind: "worktree_create", opId: "op", intent })).toBe("done");
      });

      it("snapshot: a clean tree makes no commit", async () => {
        const h = make();
        const { intent } = await prepared(h);
        const r = await h.provider.snapshot({ ...intent, maxFiles: 10, maxBytes: BIG }, "op-snap");
        expect(r).toEqual({ headSha: intent.baseSha });
        expect(
          await h.provider.probe({
            kind: "worktree_snapshot",
            opId: "op-snap",
            intent: { ...intent, maxFiles: 10, maxBytes: BIG },
          }),
        ).toBe("not_done");
      });

      it("snapshot commits a dirty tree with the PP-Op trailer and is idempotent per op id", async () => {
        const h = make();
        const { intent } = await prepared(h);
        h.write(intent.path, "a.txt", 10);
        h.write(intent.path, "b.txt", 20);
        const snap = { ...intent, maxFiles: 10, maxBytes: BIG };
        const r = await h.provider.snapshot(snap, "op-snap");
        expect(r.headSha).toBe(intent.baseSha);
        expect(r.snapshotSha).toMatch(/^[0-9a-f]{40}$/u);
        expect(r.snapshotSha).not.toBe(intent.baseSha);
        expect(h.branchTip(intent.branch)).toBe(r.snapshotSha);
        expect(h.lastMessage(intent.branch)).toContain("PP-Op: op-snap");
        expect(await h.provider.probe({ kind: "worktree_snapshot", opId: "op-snap", intent: snap })).toBe("done");
        expect(await h.provider.snapshot(snap, "op-snap")).toEqual(r);
      });

      it("snapshot over the file or byte cap makes no commit and reports the counts", async () => {
        const h = make();
        const { intent } = await prepared(h);
        for (const f of ["a", "b", "c"]) h.write(intent.path, `${f}.txt`, 100);
        const files = await h.provider.snapshot({ ...intent, maxFiles: 2, maxBytes: BIG }, "op-1");
        expect(files).toEqual({ headSha: intent.baseSha, skipped: { files: 3, bytes: 300 } });
        const bytes = await h.provider.snapshot({ ...intent, maxFiles: 10, maxBytes: 299 }, "op-2");
        expect(bytes.skipped).toEqual({ files: 3, bytes: 300 });
        expect(h.branchTip(intent.branch)).toBe(intent.baseSha);
      });

      it("diffStat counts what a snapshot adds over the base, and nothing for the base itself (D194)", async () => {
        const h = make();
        const { intent } = await prepared(h);
        h.write(intent.path, "a.txt", 10);
        h.write(intent.path, "b.txt", 20);
        const { snapshotSha } = await h.provider.snapshot({ ...intent, maxFiles: 10, maxBytes: BIG }, "op-snap");
        if (snapshotSha === undefined) throw new Error("no snapshot");
        const stat = await h.provider.diffStat({ baseSha: intent.baseSha, sha: snapshotSha });
        expect(stat.files).toBe(2);
        expect(stat.insertions).toBeGreaterThanOrEqual(2);
        expect(stat.deletions).toBe(0);
        expect(stat.text).toContain("a.txt");
        expect(stat.text).toContain("b.txt");
        expect(await h.provider.diffStat({ baseSha: intent.baseSha, sha: intent.baseSha })).toEqual({
          files: 0,
          insertions: 0,
          deletions: 0,
          text: "",
        });
      });

      it("push is a plain push of the recorded sha; the probe reads the remote", async () => {
        const h = make();
        const { intent } = await prepared(h);
        h.write(intent.path, "a.txt", 5);
        const { snapshotSha } = await h.provider.snapshot({ ...intent, maxFiles: 10, maxBytes: BIG }, "op-snap");
        if (snapshotSha === undefined) throw new Error("no snapshot");
        const remote = h.addRemote();
        const push = { threadId: "t1", remote, branch: intent.branch, sha: snapshotSha };
        expect(await h.provider.probe({ kind: "branch_push", opId: "op-push", intent: push })).toBe("not_done");
        expect(await h.provider.push(push, "op-push")).toEqual({ pushedSha: snapshotSha });
        expect(await h.provider.probe({ kind: "branch_push", opId: "op-push", intent: push })).toBe("done");
      });

      it("a failing push rejects; a probe that cannot reach the remote is unknown", async () => {
        const h = make();
        const { intent } = await prepared(h);
        const remote = h.addRemote();
        h.breakRemote(remote);
        const push = { threadId: "t1", remote, branch: intent.branch, sha: intent.baseSha };
        await expect(h.provider.push(push, "op-push")).rejects.toThrow();
        expect(await h.provider.probe({ kind: "branch_push", opId: "op-push", intent: push })).toBe("unknown");
      });

      it("cleanup removes the worktree and keeps the branch unless asked; a dirty tree is never forced", async () => {
        const h = make();
        const { intent } = await prepared(h);
        const remove = { threadId: "t1", path: intent.path, branch: intent.branch, deleteBranch: false };
        h.write(intent.path, "left.txt", 3);
        await expect(h.provider.cleanup(remove, "op-rm")).rejects.toThrow();
        expect(h.exists(intent.path)).toBe(true);
        await h.provider.snapshot({ ...intent, maxFiles: 10, maxBytes: BIG }, "op-snap");
        expect(await h.provider.probe({ kind: "worktree_remove", opId: "op-rm", intent: remove })).toBe("not_done");
        await h.provider.cleanup(remove, "op-rm");
        await h.provider.cleanup(remove, "op-rm");
        expect(h.exists(intent.path)).toBe(false);
        expect(await h.provider.probe({ kind: "worktree_remove", opId: "op-rm", intent: remove })).toBe("done");
        expect(h.branchTip(intent.branch)).toBeDefined();
        await h.provider.cleanup({ ...remove, deleteBranch: true }, "op-rm2");
        expect(h.branchTip(intent.branch)).toBeUndefined();
      });

      it("a linked follow-up bases on the parent's branch tip (D11)", async () => {
        const h = make();
        const { intent } = await prepared(h);
        h.write(intent.path, "a.txt", 5);
        const { snapshotSha } = await h.provider.snapshot({ ...intent, maxFiles: 10, maxBytes: BIG }, "op-snap");
        const plan = await h.provider.inspect(
          { threadId: "t2", type: "code", title: "follow up" },
          { followsBranch: intent.branch },
        );
        expect(plan).toMatchObject({ branch: "pp/t2-follow-up", baseSha: snapshotSha });
      });
    });
  }
}
