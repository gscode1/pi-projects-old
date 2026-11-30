// M6-6 (T1): the verbs threads, thread, deliver, run forget, op resolve, logs, config and trace export against an
// in-process projectd (real store, real operator socket, real git for deliver). Each verb has a happy path, an error
// path and a `--json` shape test; the exit codes are those of 04 §5.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startVerbDaemon, type VerbDaemon } from "@pp/projectd/testing";
import { ReportView, ThreadView, WorkspaceView } from "@pp/protocol";
import { Value } from "typebox/value";
import { afterEach, describe, expect, it, onTestFinished } from "vitest";
import { run } from "../src/cli.ts";

function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pp-verbs-")));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

interface Ran {
  code: number;
  out: string[];
  err: string[];
  /** Questions `ctx.confirm` was asked. */
  asked: string[];
  /** The one `--json` object, when there is one. */
  json?:
    | { ok: boolean; data?: Record<string, unknown>; error?: { code: string; message: string; retryable: boolean } }
    | undefined;
}

interface Harness {
  d: VerbDaemon;
  /** `pp --project repo --socket <sock> <argv>`; `answers` feed `ctx.confirm` in order (default: no). */
  pp(argv: string[], answers?: boolean[]): Promise<Ran>;
  /** The same without a socket, so the verb falls back to the store or reports projectd unreachable. */
  ppOffline(argv: string[]): Promise<Ran>;
}

let daemons: VerbDaemon[] = [];
afterEach(async () => {
  for (const d of daemons) await d.stop();
  daemons = [];
});

async function harness(opts: Parameters<typeof startVerbDaemon>[1] = {}): Promise<Harness> {
  const d = await startVerbDaemon(tempDir(), opts);
  daemons.push(d);
  const exec = async (argv: string[], answers: boolean[]): Promise<Ran> => {
    const out: string[] = [];
    const err: string[] = [];
    const asked: string[] = [];
    const queue = [...answers];
    const code = await run(argv, d.project.env, d.project.repo, {
      out: (t) => out.push(t),
      err: (t) => err.push(t),
      confirm: (q) => {
        asked.push(q);
        return Promise.resolve(queue.shift() ?? false);
      },
    });
    const ran: Ran = { code, out, err, asked };
    if (argv.includes("--json") && out.length === 1) ran.json = JSON.parse(out[0] ?? "") as Ran["json"];
    return ran;
  };
  return {
    d,
    pp: (argv, answers = []) => exec(["--project", "repo", "--socket", d.socketPath, ...argv], answers),
    ppOffline: (argv) => exec(["--project", "repo", "--socket", join(d.dir, "none.sock"), ...argv], []),
  };
}

const errorCode = (r: Ran): string | undefined => r.json?.error?.code;

describe("pp threads", () => {
  it("lists the non-closed threads, newest first, and --all adds the closed ones", async () => {
    const { d, pp } = await harness();
    d.thread(1, "running");
    d.thread(2, "closed");
    d.thread(3, "failed", { cause: "provider_error" });
    const r = await pp(["threads"]);
    expect(r.code).toBe(0);
    expect(r.out[0]).toMatch(/^ID\s+STATE\s+TYPE\s+COST\s+SINCE\s+TITLE$/u);
    expect(r.out.slice(1).map((l) => l.split(/\s+/u)[0])).toEqual(["t3", "t1"]);
    expect(r.out.join("\n")).toContain("failed(provider_error)");
    const all = await pp(["threads", "--all"]);
    expect(all.out.slice(1).map((l) => l.split(/\s+/u)[0])).toEqual(["t3", "t2", "t1"]);
    const failed = await pp(["threads", "--state", "failed"]);
    expect(failed.out).toHaveLength(2);
  });

  it("falls back to the store when projectd is not reachable, and never starts it", async () => {
    const { d, ppOffline } = await harness();
    d.thread(1, "queued");
    const r = await ppOffline(["threads"]);
    expect(r.code).toBe(0);
    expect(r.out[1]).toMatch(/^t1\s+queued/u);
  });

  it("rejects an unknown state with exit 2", async () => {
    const { pp } = await harness();
    const r = await pp(["--json", "threads", "--state", "bogus"]);
    expect(r.code).toBe(2);
    expect(errorCode(r)).toBe("E_USAGE");
  });

  it("--json is { threads: ThreadView[] }", async () => {
    const { d, pp } = await harness();
    d.thread(1, "ready");
    const r = await pp(["--json", "threads"]);
    expect(r.json?.ok).toBe(true);
    expect(Object.keys(r.json?.data ?? {})).toEqual(["threads"]);
    const rows = r.json?.data?.["threads"] as unknown[];
    expect(rows).toHaveLength(1);
    for (const t of rows) expect(Value.Check(ThreadView, t)).toBe(true);
  });
});

describe("pp thread", () => {
  it("show prints the thread, its workspace and a skipped-snapshot warning", async () => {
    const h = await harness({ snapshotMaxFiles: 1 });
    await h.d.doneThread(1, { "a.txt": "a", "b.txt": "b" });
    const r = await h.pp(["thread", "show", "t1"]);
    expect(r.code).toBe(0);
    const text = r.out.join("\n");
    expect(text).toContain("t1  done  code");
    expect(text).toContain("workspace    worktree active pp/t1-task-1");
    expect(text).toContain("snapshot skipped: 2 uncommitted files not included");
    expect((await h.pp(["thread", "show", "1"])).code).toBe(0);
  });

  it("show of an unknown thread is exit 4, a bad id is exit 2", async () => {
    const { pp } = await harness();
    const missing = await pp(["--json", "thread", "show", "t9"]);
    expect(missing.code).toBe(4);
    expect(errorCode(missing)).toBe("E_NOT_FOUND");
    expect((await pp(["thread", "show", "banana"])).code).toBe(2);
    expect((await pp(["thread", "frobnicate", "t1"])).code).toBe(2);
    expect((await pp(["thread", "cancel", "t1", "--delete-branch"])).code).toBe(2);
  });

  it("cancel moves a thread to cancelled, audits it and tells the coordinator; a second cancel is exit 5", async () => {
    const { d, pp } = await harness();
    d.thread(1, "ready");
    const r = await pp(["thread", "cancel", "t1"]);
    expect(r.code).toBe(0);
    expect(r.out).toEqual(["t1 cancelled"]);
    await d.settle();
    expect(d.db.prepare("SELECT state, state_cause FROM threads WHERE id = 't1'").get()).toEqual({
      state: "cancelled",
      state_cause: "operator",
    });
    expect(d.db.prepare("SELECT actor, origin, subject FROM audit WHERE action = 'thread_cancel'").get()).toEqual({
      actor: "operator",
      origin: "operator",
      subject: "t1",
    });
    const hint = d.db.prepare("SELECT payload FROM events WHERE kind = 'hint' AND target = 'coordinator'").get() as {
      payload: string;
    };
    expect(hint.payload).toContain("cancelled by the operator");
    const again = await pp(["--json", "thread", "cancel", "t1"]);
    expect(again.code).toBe(5);
    expect(errorCode(again)).toBe("E_STATE");
  });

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

  it("restart sends a failed thread back to ready and closes its restart card; other states are exit 5", async () => {
    const { d, pp } = await harness();
    d.thread(1, "failed", { cause: "restart_budget" });
    d.thread(2, "running");
    const r = await pp(["thread", "restart", "t1"]);
    expect(r.out).toEqual(["t1 restarted"]);
    expect(d.db.prepare("SELECT state FROM threads WHERE id = 't1'").get()).toEqual({ state: "ready" });
    const note = d.db.prepare("SELECT payload FROM events WHERE kind = 'notice' AND target = 't1'").get() as {
      payload: string;
    };
    expect(note.payload).toContain("operator: restart");
    expect((await pp(["thread", "restart", "t2"])).code).toBe(5);
  });

  it("--json shapes: show is the thread.get result, the others are { thread_id, state }", async () => {
    const { d, pp } = await harness();
    d.thread(1, "failed");
    d.thread(2, "ready");
    const show = await pp(["--json", "thread", "show", "t1"]);
    expect(Object.keys(show.json?.data ?? {}).sort()).toEqual(["obligations", "reports", "thread", "workspace"]);
    expect(Value.Check(ThreadView, show.json?.data?.["thread"])).toBe(true);
    expect(Value.Check(WorkspaceView, show.json?.data?.["workspace"])).toBe(true);
    for (const r of show.json?.data?.["reports"] as unknown[]) expect(Value.Check(ReportView, r)).toBe(true);
    expect((await pp(["--json", "thread", "restart", "t1"])).json?.data).toEqual({ thread_id: "t1", state: "ready" });
    expect((await pp(["--json", "thread", "cancel", "t2"])).json?.data).toEqual({
      thread_id: "t2",
      state: "cancelled",
    });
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

describe("pp run forget", () => {
  function unkillable(d: VerbDaemon, state = "ending", proc = "unkillable"): string {
    const id = d.ids();
    d.thread(1, "failed");
    d.db
      .prepare(
        `INSERT INTO thread_runs (id, role, thread_id, run_state, proc_status, agent_dir, daemon_boot_id, started_at)
         VALUES (?, 'thread', 't1', ?, ?, '/tmp/x', 1, ?)`,
      )
      .run(id, state, proc, d.clock.wallMs());
    d.db
      .prepare(
        `INSERT INTO child_pgids (thread_run_id, kind, pgid, os_boot_id, status, registered_at)
         VALUES (?, 'shell', 123, 'b', 'unkillable', ?)`,
      )
      .run(id, d.clock.wallMs());
    return id;
  }

  it("asks, then ends an ending unkillable run and audits it; the pgid rows stay unkillable", async () => {
    const { d, pp } = await harness();
    const id = unkillable(d);
    const r = await pp(["run", "forget", id, "--reason", "host rebooted the shell"], [true]);
    expect(r.code).toBe(0);
    expect(r.out).toEqual([`run ${id} forgotten; its slot is free`]);
    expect(r.asked).toHaveLength(1);
    expect(r.asked[0]).toContain(id);
    expect(d.db.prepare("SELECT run_state, proc_status FROM thread_runs WHERE id = ?").get(id)).toEqual({
      run_state: "ended",
      proc_status: "unkillable",
    });
    expect(d.db.prepare("SELECT status FROM child_pgids WHERE thread_run_id = ?").get(id)).toEqual({
      status: "unkillable",
    });
    const audit = d.db.prepare("SELECT actor, subject, detail FROM audit WHERE action = 'run_forget'").get() as {
      actor: string;
      subject: string;
      detail: string;
    };
    expect(audit).toMatchObject({ actor: "operator", subject: id });
    expect(JSON.parse(audit.detail)).toMatchObject({ reason: "host rebooted the shell", thread_id: "t1" });
  });

  it("declining leaves the run as it was (exit 1); --yes skips the question", async () => {
    const { d, pp } = await harness();
    const id = unkillable(d);
    const no = await pp(["--json", "run", "forget", id, "--reason", "r"], [false]);
    expect(no.code).toBe(1);
    expect(errorCode(no)).toBe("E_DECLINED");
    expect(d.db.prepare("SELECT run_state FROM thread_runs WHERE id = ?").get(id)).toEqual({ run_state: "ending" });
    // No terminal, no answers: the question is still asked (no TTY gate) and refused.
    expect((await pp(["run", "forget", id, "--reason", "r"])).code).toBe(1);
    const yes = await pp(["run", "forget", id, "--reason", "r", "--yes"]);
    expect(yes.code).toBe(0);
    expect(yes.asked).toEqual([]);
  });

  it("only an ending, unkillable run: others are exit 5 and unasked, an unknown run is exit 4", async () => {
    const { d, pp } = await harness();
    const streaming = unkillable(d, "streaming", "alive");
    const r = await pp(["--json", "run", "forget", streaming, "--reason", "r"], [true]);
    expect(r.code).toBe(5);
    expect(errorCode(r)).toBe("E_STATE");
    expect(r.asked).toEqual([]);
    expect((await pp(["run", "forget", "nope", "--reason", "r"], [true])).code).toBe(4);
    expect((await pp(["run", "forget", streaming])).code).toBe(2);
    expect((await pp(["run", "remember", streaming])).code).toBe(2);
  });

  it("--json is { run_id, run_state: 'ended', thread_id }", async () => {
    const { d, pp } = await harness();
    const id = unkillable(d);
    const r = await pp(["--json", "run", "forget", id, "--reason", "r", "--yes"]);
    expect(r.json).toEqual({ ok: true, data: { run_id: id, run_state: "ended", thread_id: "t1" } });
  });
});

describe("pp op resolve", () => {
  it("--done records the effect as confirmed, --not-done lets it run again", async () => {
    const { d, pp } = await harness();
    const a = d.uncertainOp("branch_push");
    const b = d.uncertainOp("worktree_snapshot");
    const done = await pp(["op", "resolve", a, "--done"]);
    expect(done.out).toEqual([`operation ${a} resolved: done`]);
    expect(d.db.prepare("SELECT status, result, resolved_by FROM operations WHERE id = ?").get(a)).toMatchObject({
      status: "done",
      result: '{"operator_confirmed":true}',
      resolved_by: expect.stringMatching(/^operator:[0-9A-Z]{26}$/u),
    });
    await pp(["op", "resolve", b, "--not-done"]);
    expect(d.db.prepare("SELECT status FROM operations WHERE id = ?").get(b)).toEqual({ status: "failed" });
    const cmd = d.db.prepare("SELECT author, kind, text FROM messages WHERE kind = 'command'").all();
    expect(cmd).toHaveLength(2);
    expect(d.db.prepare("SELECT actor FROM audit WHERE action = 'op_resolved'").all()).toHaveLength(2);
  });

  it("errors: not uncertain is exit 5 (and leaves no command row), unknown is exit 4, flags are exit 2", async () => {
    const { d, pp } = await harness();
    const a = d.uncertainOp("branch_push");
    await pp(["op", "resolve", a, "--done"]);
    const again = await pp(["--json", "op", "resolve", a, "--not-done"]);
    expect(again.code).toBe(5);
    expect(errorCode(again)).toBe("E_STATE");
    expect(d.db.prepare("SELECT count(*) AS n FROM messages WHERE kind = 'command'").get()).toEqual({ n: 1 });
    expect((await pp(["op", "resolve", "0".repeat(26), "--done"])).code).toBe(4);
    expect((await pp(["op", "resolve", a])).code).toBe(2);
    expect((await pp(["op", "resolve", a, "--done", "--not-done"])).code).toBe(2);
    expect((await pp(["op", "resolve", "short", "--done"])).code).toBe(1);
  });

  it("--json is { op_id, status }", async () => {
    const { d, pp } = await harness();
    const a = d.uncertainOp("branch_push");
    expect((await pp(["--json", "op", "resolve", a, "--done"])).json).toEqual({
      ok: true,
      data: { op_id: a, status: "done" },
    });
  });
});

describe("pp logs", () => {
  function writeLog(d: VerbDaemon, records: Record<string, unknown>[]): void {
    mkdirSync(d.project.paths.logs, { recursive: true });
    const base = { component: "projectd", pid: 1, boot_id: "b" };
    writeFileSync(
      d.project.paths.projectdLog,
      `${records.map((r) => JSON.stringify({ ...base, ...r })).join("\n")}\n{not json}\n`,
    );
  }
  const T0 = Date.UTC(2026, 10, 29, 12);

  it("prints the records, filtered by level, thread and run, and --since", async () => {
    const { d, pp } = await harness();
    writeLog(d, [
      { ts: T0, level: "info", msg: "started" },
      { ts: T0 + 1, level: "warn", msg: "slow", thread_id: "t1", run_id: "r1" },
      { ts: T0 + 2, level: "error", msg: "boom", thread_id: "t2", run_id: "r2", err: { message: "bad" } },
    ]);
    const all = await pp(["logs"]);
    expect(all.code).toBe(0);
    expect(all.out).toHaveLength(3);
    expect(all.out[1]).toMatch(/WARN\s+projectd slow thread_id=t1 run_id=r1$/u);
    expect((await pp(["logs", "--level", "warn"])).out).toHaveLength(2);
    expect((await pp(["logs", "--thread", "t2"])).out).toHaveLength(1);
    expect((await pp(["logs", "--thread", "2"])).out[0]).toContain("boom");
    expect((await pp(["logs", "--run", "r1"])).out[0]).toContain("slow");
    // Newer than a minute ago: the fixed records are years old on the real clock's side of --since.
    expect((await pp(["logs", "--since", "1m"])).out).toEqual([]);
  });

  it("reads the same files itself when projectd is not running", async () => {
    const { d, ppOffline } = await harness();
    writeLog(d, [{ ts: T0, level: "info", msg: "started" }]);
    const r = await ppOffline(["logs"]);
    expect(r.code).toBe(0);
    expect(r.out[0]).toContain("started");
  });

  it("--child shows a child's stderr with control characters made harmless", async () => {
    const { d, pp } = await harness();
    mkdirSync(d.project.paths.logs, { recursive: true });
    writeFileSync(
      join(d.project.paths.logs, "child-r7.stderr"),
      "hello\n\u001b[31mred\u001b]0;title\u0007\nbidi ‮evil\n",
    );
    const r = await pp(["logs", "--child", "r7"]);
    expect(r.out).toEqual(["hello", "red", "bidi evil"]);
    expect((await pp(["logs", "--child", "../x"])).code).toBe(2);
  });

  it("-f follows new records until the client goes away", async () => {
    const { d } = await harness();
    writeLog(d, [{ ts: T0, level: "info", msg: "first" }]);
    const { OperatorClient } = await import("@pp/cli/client");
    const client = await OperatorClient.connect({ socketPath: d.socketPath });
    const seen: string[] = [];
    const waiting = client.call(
      "logs.tail",
      { follow: true, limit: 10 },
      { onEvent: (_m, p) => seen.push(String(p["msg"])) },
    );
    waiting.catch(() => undefined);
    const until = async (n: number): Promise<void> => {
      for (let i = 0; i < 100 && seen.length < n; i++) await new Promise((r) => setTimeout(r, 50));
    };
    await until(1);
    writeFileSync(
      d.project.paths.projectdLog,
      `${readFileSync(d.project.paths.projectdLog, "utf8")}${JSON.stringify({ ts: T0 + 5, level: "info", msg: "second", component: "x" })}\n`,
    );
    await until(2);
    client.close();
    expect(seen).toEqual(["first", "second"]);
  });

  it("errors: a bad level or duration is exit 2; --json prints one record per line", async () => {
    const { d, pp } = await harness();
    expect((await pp(["logs", "--level", "loud"])).code).toBe(2);
    expect((await pp(["logs", "--since", "soon"])).code).toBe(2);
    expect((await pp(["logs", "extra"])).code).toBe(2);
    writeLog(d, [
      { ts: T0, level: "info", msg: "a" },
      { ts: T0 + 1, level: "info", msg: "b" },
    ]);
    const r = await pp(["--json", "logs"]);
    expect(r.out.map((l) => (JSON.parse(l) as { msg: string }).msg)).toEqual(["a", "b"]);
    expect(Object.keys(JSON.parse(r.out[0] ?? "") as object).sort()).toEqual([
      "boot_id",
      "component",
      "level",
      "msg",
      "pid",
      "ts",
    ]);
  });
});

describe("pp config", () => {
  it("show --defaults needs no projectd and prints every key; --source adds the column", async () => {
    const { ppOffline } = await harness();
    const r = await ppOffline(["config", "show", "--defaults"]);
    expect(r.code).toBe(0);
    expect(r.out.some((l) => l.startsWith("threads.max_running"))).toBe(true);
    const src = await ppOffline(["config", "show", "--defaults", "--source"]);
    expect(src.out[0]).toMatch(/SOURCE$/u);
  });

  it("get, set and show agree with the daemon; set is revisioned, audited and effective at once", async () => {
    const { d, pp } = await harness();
    expect((await pp(["config", "get", "threads.max_running"])).out).toEqual(["10"]);
    const set = await pp(["config", "set", "threads.max_running", "3"]);
    expect(set.out).toEqual(["threads.max_running set (revision 1); in effect now"]);
    expect(d.config.get("threads.max_running")).toBe(3);
    expect(d.config.sourceOf("threads.max_running")).toBe("settings");
    expect((await pp(["config", "get", "threads.max_running"])).out).toEqual(["3"]);
    expect(
      d.db.prepare("SELECT value, revision, updated_by FROM settings WHERE key = 'threads.max_running'").get(),
    ).toEqual({
      value: "3",
      revision: 1,
      updated_by: "operator",
    });
    expect(
      JSON.parse(
        (d.db.prepare("SELECT detail FROM audit WHERE action = 'config_set'").get() as { detail: string }).detail,
      ),
    ).toMatchObject({
      revision: 1,
      value: 3,
    });
    const again = await pp(["config", "set", "threads.max_running", "4"]);
    expect(again.out[0]).toContain("revision 2");
    const shown = await pp(["config", "show", "--source"]);
    expect(shown.out.find((l) => l.startsWith("threads.max_running"))).toMatch(/4\s+settings$/u);
    // A string key takes the bare word; a spawn-class key says so.
    expect((await pp(["config", "set", "log.level", "debug"])).out[0]).toContain("in effect now");
    expect((await pp(["config", "set", "threads.ssh_agent", "true"])).out[0]).toContain("applies to the next child");
    expect((await pp(["config", "set", "clock.tick", "20s"])).out[0]).toContain("pp daemon restart");
  });

  it("errors: an unknown key is exit 4 for get and exit 1 for set; an invalid value keeps the old config", async () => {
    const { d, pp } = await harness();
    expect((await pp(["--json", "config", "get", "no.such"])).code).toBe(4);
    const unknown = await pp(["--json", "config", "set", "threads.max_runing", "3"]);
    expect(unknown.code).toBe(1);
    expect(errorCode(unknown)).toBe("E_CONFIG");
    expect(unknown.json?.error?.message).toContain("did you mean threads.max_running");
    const bad = await pp(["--json", "config", "set", "threads.max_running", "many"]);
    expect(bad.code).toBe(1);
    expect(errorCode(bad)).toBe("E_CONFIG");
    expect(d.config.get("threads.max_running")).toBe(10);
    // Cross-field rules hold: the thread cap may not exceed the project cap, once both are numbers (D275).
    expect((await pp(["config", "set", "cost.thread_cap", "500"])).code).toBe(0);
    expect((await pp(["config", "set", "cost.project_cap", "20"])).code).toBe(1);
    expect((await pp(["config", "set", "cost.thread_cap", "none"])).code).toBe(0);
    expect((await pp(["config", "set", "cost.project_cap", "20"])).code).toBe(0);
    expect((await pp(["config", "set", "cost.thread_cap", "500"])).code).toBe(1);
    expect(d.db.prepare("SELECT count(*) AS n FROM settings").get()).toEqual({ n: 2 });
    expect((await pp(["config", "set", "threads.max_running"])).code).toBe(2);
    expect((await pp(["config", "frob"])).code).toBe(2);
  });

  it("a stale revision is exit 5", async () => {
    const { d, pp } = await harness();
    await pp(["config", "set", "threads.max_running", "3"]);
    const { OperatorClient } = await import("@pp/cli/client");
    const c = await OperatorClient.connect({ socketPath: d.socketPath });
    await expect(
      c.call("config.set", { key: "threads.max_running", value: 5, expected_revision: 0 }),
    ).rejects.toMatchObject({ code: "E_STALE_REVISION" });
    c.close();
  });

  it("reload re-reads the files and reports what changed", async () => {
    const { d, pp } = await harness();
    expect((await pp(["config", "reload"])).out).toEqual(["config reloaded; nothing changed"]);
    writeFileSync(
      d.project.paths.configToml,
      `${readFileSync(d.project.paths.configToml, "utf8")}\n[threads]\nmax_running = 4\n`,
    );
    const r = await pp(["config", "reload"]);
    expect(r.out).toEqual(["config reloaded; changed: threads.max_running"]);
    expect(d.config.get("threads.max_running")).toBe(4);
    writeFileSync(d.project.paths.configToml, "[threads]\nmax_running = 'many'\n");
    const bad = await pp(["--json", "config", "reload"]);
    expect(bad.code).toBe(1);
    expect(errorCode(bad)).toBe("E_CONFIG");
    expect(d.config.get("threads.max_running")).toBe(4);
  });

  it("validate checks the project file or a given one; path prints the project file", async () => {
    const { d, ppOffline } = await harness();
    const ok = await ppOffline(["config", "validate"]);
    expect(ok.out).toEqual([`config valid: ${d.project.paths.configToml}`]);
    const bad = join(d.dir, "bad.toml");
    writeFileSync(bad, "[threads]\nmax_runing = 3\n");
    const r = await ppOffline(["--json", "config", "validate", bad]);
    expect(r.code).toBe(1);
    expect(r.json?.error?.code).toBe("E_CONFIG");
    expect(r.json?.error?.message).toContain("did you mean threads.max_running");
    expect((await ppOffline(["config", "validate", join(d.dir, "missing.toml")])).code).toBe(4);
    expect((await ppOffline(["config", "path"])).out).toEqual([d.project.paths.configToml]);
  });

  it("--json shapes: show { entries }, get one entry, set { key, revision, reload }, reload { changed, reload }", async () => {
    const { pp } = await harness();
    const show = await pp(["--json", "config", "show"]);
    const entries = show.json?.data?.["entries"] as Record<string, unknown>[];
    expect(Object.keys(entries[0] ?? {}).sort()).toEqual(["key", "reload", "revision", "source", "value"]);
    const get = await pp(["--json", "config", "get", "cost.project_cap"]);
    expect(get.json?.data).toEqual({
      key: "cost.project_cap",
      value: "none",
      source: "default",
      reload: "live",
      revision: 0,
    });
    expect((await pp(["--json", "config", "set", "cost.project_cap", "30"])).json?.data).toEqual({
      key: "cost.project_cap",
      revision: 1,
      reload: "live",
    });
    expect((await pp(["--json", "config", "reload"])).json?.data).toEqual({ changed: [], reload: "live" });
    expect((await pp(["--json", "config", "path"])).json?.data).toMatchObject({
      project: expect.stringContaining("config.toml"),
    });
    expect((await pp(["--json", "config", "validate"])).json?.data).toMatchObject({ valid: true });
  });
});

describe("pp trace export", () => {
  async function withActivity(h: Harness): Promise<void> {
    h.d.thread(1, "ready");
    await h.pp(["thread", "cancel", "t1"]);
    await h.d.settle();
  }

  it("prints the trace as JSON lines ordered by time, through the socket and from the store", async () => {
    const h = await harness();
    await withActivity(h);
    for (const r of [await h.pp(["trace", "export"]), await h.ppOffline(["trace", "export"])]) {
      expect(r.code).toBe(0);
      expect(r.out.length).toBeGreaterThan(0);
      const recs = r.out.map(
        (l) => JSON.parse(l) as { schema_version: number; seq: number; time_unix_nano: string; name: string },
      );
      expect(recs.every((x) => x.schema_version === 1)).toBe(true);
      expect(recs.map((x) => x.seq)).toEqual(recs.map((_, i) => i));
      expect(recs.some((x) => x.name === "state.thread")).toBe(true);
    }
    const socket = (await h.pp(["trace", "export"])).out;
    expect((await h.ppOffline(["trace", "export"])).out).toEqual(socket);
  });

  it("filters by thread, and -o writes the file instead of stdout", async () => {
    const h = await harness();
    await withActivity(h);
    h.d.thread(2, "ready");
    await h.pp(["thread", "cancel", "t2"]);
    await h.d.settle();
    const t2 = await h.pp(["trace", "export", "--thread", "t2"]);
    const names = t2.out.map((l) => JSON.parse(l) as { thread_id?: string });
    expect(names.length).toBeGreaterThan(0);
    expect(names.every((x) => x.thread_id === "t2")).toBe(true);
    const file = join(h.d.dir, "trace.jsonl");
    const w = await h.pp(["trace", "export", "--thread", "t2", "-o", file]);
    expect(w.out).toEqual([`${t2.out.length} records written to ${file}`]);
    expect(readFileSync(file, "utf8").trimEnd().split("\n")).toEqual(t2.out);
  });

  it("errors: the filters are alternatives, formats other than jsonl are refused (exit 2)", async () => {
    const { pp } = await harness();
    expect((await pp(["trace", "export", "--run", "r", "--thread", "t1"])).code).toBe(2);
    expect((await pp(["trace", "export", "--format", "csv"])).code).toBe(2);
    expect((await pp(["trace", "dump"])).code).toBe(2);
    expect((await pp(["trace"])).code).toBe(2);
  });

  it("--json lines are the same records; -o under --json is { records, path }", async () => {
    const h = await harness();
    await withActivity(h);
    const plain = await h.pp(["trace", "export"]);
    const json = await h.pp(["--json", "trace", "export"]);
    expect(json.out).toEqual(plain.out);
    const file = join(h.d.dir, "t.jsonl");
    const w = await h.pp(["--json", "trace", "export", "-o", file]);
    expect(w.json).toEqual({ ok: true, data: { records: plain.out.length, path: file } });
  });
});
