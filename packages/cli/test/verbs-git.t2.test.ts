// M6-6 (T2 since #164): the verbs that drive real git (thread close, deliver) against an in-process projectd.
// Real git worktrees and pushes are the slowest part of the old verbs.test.ts; the other verbs stay in T1.

import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { errorCode, harness } from "./verbs-harness.ts";

describe("pp thread (git)", () => {
  it("close keeps the branch, or deletes it with --delete-branch; a running thread is exit 5", async () => {
    const h = await harness();
    const one = await h.d.doneThread(1, { "a.txt": "a" });
    const kept = await h.pp(["thread", "close", "t1"]);
    expect(kept.out).toEqual([`t1 closed; branch ${one.branch} kept`]);
    await h.d.settle();
    expect(existsSync(one.cwd)).toBe(false);
    expect(
      execFileSync("git", ["-C", h.d.project.repo, "branch", "--list", one.branch], { encoding: "utf8" }),
    ).toContain(one.branch);
    const two = await h.d.doneThread(2, { "b.txt": "b" });
    const gone = await h.pp(["thread", "close", "t2", "--delete-branch"]);
    expect(gone.out).toEqual([`t2 closed; branch ${two.branch} deleted`]);
    await h.d.settle();
    expect(execFileSync("git", ["-C", h.d.project.repo, "branch", "--list", two.branch], { encoding: "utf8" })).toBe(
      "",
    );
    h.d.thread(3, "running");
    expect((await h.pp(["thread", "close", "t3"])).code).toBe(5);
  });
});

describe("pp deliver", () => {
  it("shows the diff stat, asks, then plain-pushes the snapshot to the bare remote", async () => {
    const { d, pp } = await harness();
    const bare = d.addRemote("origin");
    const t = await d.doneThread(1, { "feature.txt": "one\ntwo\n" });
    const r = await pp(["deliver", "t1", "--remote", "origin"], [true]);
    expect(r.code).toBe(0);
    const text = r.out.join("\n");
    expect(text).toContain(`t1: ${t.branch} (${t.sha.slice(0, 12)}) -> origin`);
    expect(text).toContain("feature.txt");
    expect(text).toContain("delivered");
    expect(r.asked).toHaveLength(1);
    expect(r.asked[0]).toContain("never forced");
    expect(d.remoteTip("origin", t.branch)).toBe(t.sha);
    expect(existsSync(bare)).toBe(true);
    // The operation records a plain push of exactly that sha (D100, D102).
    const op = d.db.prepare("SELECT scope, actor, args FROM operations WHERE tool = 'branch_push'").get() as {
      scope: string;
      actor: string;
      args: string;
    };
    expect(op.scope).toBe(`sys:deliver:t1:${t.sha}`);
    expect(op.actor).toBe("operator");
    expect(JSON.parse(op.args)).toEqual({ remote: "origin", branch: t.branch, sha: t.sha });
    expect(d.db.prepare("SELECT pushed_sha, push_remote FROM workspaces WHERE thread_id = 't1'").get()).toEqual({
      pushed_sha: t.sha,
      push_remote: "origin",
    });
    // Delivering again is a replay and asks nothing.
    const again = await pp(["deliver", "t1", "--remote", "origin"]);
    expect(again.asked).toEqual([]);
    expect(again.out.at(-1)).toContain("already on the remote");
  });

  it("declining the question pushes nothing (exit 1); without any way to ask it fails closed", async () => {
    const { d, pp } = await harness();
    d.addRemote("origin");
    const t = await d.doneThread(1, { "f.txt": "x" });
    const no = await pp(["--json", "deliver", "t1", "--remote", "origin"], [false]);
    expect(no.code).toBe(1);
    expect(errorCode(no)).toBe("E_DECLINED");
    expect(d.remoteTip("origin", t.branch)).toBeUndefined();
    expect(d.db.prepare("SELECT count(*) AS n FROM operations WHERE tool = 'branch_push'").get()).toEqual({ n: 0 });
    // No answers queued behaves as end of input: no.
    expect((await pp(["deliver", "t1", "--remote", "origin"])).code).toBe(1);
  });

  it("--yes skips the question; a closed thread whose branch exists is delivered", async () => {
    const { d, pp } = await harness();
    d.addRemote("origin");
    const t = await d.doneThread(1, { "f.txt": "x" });
    expect((await pp(["thread", "close", "t1"])).code).toBe(0);
    await d.settle();
    const r = await pp(["deliver", "t1", "--remote", "origin", "--yes"]);
    expect(r.code).toBe(0);
    expect(r.asked).toEqual([]);
    expect(d.remoteTip("origin", t.branch)).toBe(t.sha);
  });

  it("warns when the snapshot cap left uncommitted files out, and pushes the head without them", async () => {
    const { d, pp } = await harness({ snapshotMaxFiles: 1 });
    d.addRemote("origin");
    const t = await d.doneThread(1, { "a.txt": "a", "b.txt": "b", "c.txt": "c" });
    const r = await pp(["deliver", "t1", "--remote", "origin", "--yes"]);
    expect(r.code).toBe(0);
    expect(r.err).toEqual(["pp: warning: snapshot skipped: 3 uncommitted files not included"]);
    expect(r.out.join("\n")).toContain("no changes against the base");
    expect(d.remoteTip("origin", t.branch)).toBe(t.sha);
    const quiet = await pp(["--quiet", "deliver", "t1", "--remote", "origin", "--yes"]);
    expect(quiet.err).toEqual([]);
  });

  it("never forces: a branch that moved on the remote is rejected and the remote keeps its commit", async () => {
    const { d, pp } = await harness();
    d.addRemote("origin");
    const t = await d.doneThread(1, { "f.txt": "x" });
    expect((await pp(["deliver", "t1", "--remote", "origin", "--yes"])).code).toBe(0);
    d.pushFromElsewhere("origin", t.branch, "other.txt");
    const theirs = d.remoteTip("origin", t.branch);
    expect(theirs).not.toBe(t.sha);
    // A second deliverable on the same branch: the thread is restarted-like work, so make a new snapshot sha.
    writeFileSync(join(t.cwd, "later.txt"), "later\n");
    execFileSync("git", ["-C", t.cwd, "add", "-A"]);
    execFileSync("git", [
      "-C",
      t.cwd,
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@l",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-q",
      "-m",
      "x",
    ]);
    const head = execFileSync("git", ["-C", t.cwd, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    d.db.prepare("UPDATE workspaces SET snapshot_sha = ?, head_sha = ? WHERE thread_id = 't1'").run(head, head);
    const r = await pp(["--json", "deliver", "t1", "--remote", "origin", "--yes"]);
    expect(r.code).toBe(1);
    expect(errorCode(r)).toBe("E_PUSH_REJECTED");
    expect(d.remoteTip("origin", t.branch)).toBe(theirs);
    expect(
      (
        d.db.prepare("SELECT text FROM messages WHERE kind = 'notice' ORDER BY id DESC LIMIT 1").get() as {
          text: string;
        }
      ).text,
    ).toContain("retry with `pp deliver t1`");
  });

  it("errors: not done is exit 5, no remote is exit 6, an unknown thread is exit 4, a bad call is exit 2", async () => {
    const { d, pp } = await harness();
    await d.doneThread(1, { "f.txt": "x" });
    d.db.prepare("UPDATE threads SET state = 'running' WHERE id = 't1'").run();
    const notDone = await pp(["--json", "deliver", "t1", "--remote", "origin"]);
    expect(notDone.code).toBe(5);
    d.addRemote("origin");
    await d.doneThread(2, { "f.txt": "x" });
    const readonly = d.thread(3, "done", { type: "readonly" });
    expect((await pp(["deliver", readonly, "--remote", "origin", "--yes"])).code).toBe(6);
    const noRemote = await pp(["--json", "deliver", "t2", "--yes"]);
    expect(noRemote.code).toBe(6);
    expect(noRemote.json?.error?.message).toContain("workspace.push_remote");
    expect((await pp(["deliver", "t9", "--remote", "origin", "--yes"])).code).toBe(4);
    expect((await pp(["deliver"])).code).toBe(2);
  });

  it("--json is the deliver result plus the diff stat", async () => {
    const { d, pp } = await harness();
    d.addRemote("origin");
    const t = await d.doneThread(1, { "f.txt": "x\n" });
    const r = await pp(["--json", "deliver", "t1", "--remote", "origin", "--yes"]);
    expect(r.out).toHaveLength(1);
    expect(r.json?.ok).toBe(true);
    expect(r.json?.data).toMatchObject({
      thread_id: "t1",
      branch: t.branch,
      remote: "origin",
      pushed_sha: t.sha,
      replayed: false,
      diff_stat: { files: 1, insertions: 1, deletions: 0, text: expect.stringContaining("f.txt") },
    });
    expect(Object.keys(r.json?.data ?? {}).sort()).toEqual([
      "branch",
      "diff_stat",
      "pushed_sha",
      "remote",
      "replayed",
      "thread_id",
    ]);
    // The preview went to stderr, so stdout held only the one object.
    expect(r.err.join("\n")).toContain("f.txt");
  });
});
