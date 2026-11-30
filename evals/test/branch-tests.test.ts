// M8-5 (T1, D233): `branch_tests_pass` on a real git repository. The grader checks out what the thread delivered
// (`snapshot_sha`, else `head_sha`) into an empty directory, lays the scenario's hidden `tests/` over it and runs the
// command there, so the thread's own claims, its uncommitted files and a test of its own under a hidden test's name
// all count for nothing.

import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Db, openProjectDb, realClock } from "@pp/projectd";
import { afterEach, describe, expect, it } from "vitest";
import { branchTestsPass, fixtureTestCommand } from "../src/branch-tests.ts";
import { FIXTURES_DIR } from "../src/scenario.ts";
import { tempDir } from "./helpers.ts";

const dbs: Db[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
});

const GIT_ENV = { PATH: process.env["PATH"] ?? "", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
    cwd,
    encoding: "utf8",
    env: GIT_ENV,
  }).trim();

/** A repo with one commit; `deliver` commits more and records it as the thread's workspace. */
function setup() {
  const dir = tempDir();
  const root = join(dir, "repo");
  mkdirSync(root);
  git(root, "init", "-q", "-b", "main");
  writeFileSync(join(root, "value.txt"), "1\n");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "base");
  mkdirSync(join(dir, "backups"));
  const { db } = openProjectDb(join(dir, "project.db"), join(dir, "backups"), realClock);
  dbs.push(db);
  const now = Date.now();
  db.prepare(
    `INSERT INTO threads (id, seq, title, type, brief, state, state_since, deadline_ms, created_at)
     VALUES ('t1', 1, 'Fix', 'code', 'b', 'done', ?, 1, ?)`,
  ).run(now, now);
  const scenarioDir = join(dir, "scenario");
  mkdirSync(join(scenarioDir, "tests"), { recursive: true });
  const record = (cols: { head?: string; snapshot?: string }) =>
    db
      .prepare(
        `INSERT INTO workspaces (thread_id, kind, path, branch, head_sha, snapshot_sha, status)
         VALUES ('t1', 'worktree', ?, 'pp/t1-fix', ?, ?, 'active')`,
      )
      .run(root, cols.head ?? null, cols.snapshot ?? null);
  return { root, db, scenarioDir, record, dir };
}

const run = (s: ReturnType<typeof setup>, command: string | undefined) =>
  branchTestsPass({ db: s.db, root: s.root, thread: "t1", scenarioDir: s.scenarioDir, command });

describe("branchTestsPass", () => {
  it("runs the command on the delivered commit, and the snapshot wins over the head", () => {
    const s = setup();
    const base = git(s.root, "rev-parse", "HEAD");
    writeFileSync(join(s.root, "value.txt"), "2\n");
    git(s.root, "commit", "-aqm", "work");
    const work = git(s.root, "rev-parse", "HEAD");
    s.record({ head: base, snapshot: work });
    expect(run(s, 'test "$(cat value.txt)" = 2')).toMatchObject({ pass: true });
    expect(run(s, 'test "$(cat value.txt)" = 1').pass).toBe(false);
  });

  it("uses the head when there is no snapshot, and fails with the output when the command fails", () => {
    const s = setup();
    s.record({ head: git(s.root, "rev-parse", "HEAD") });
    const r = run(s, "echo from-the-tests; exit 3");
    expect(r.pass).toBe(false);
    expect(r.detail).toContain("exit 3");
    expect(r.detail).toContain("from-the-tests");
  });

  it("sees the commit, not the thread's worktree: uncommitted files are not delivered", () => {
    const s = setup();
    s.record({ head: git(s.root, "rev-parse", "HEAD") });
    writeFileSync(join(s.root, "extra.txt"), "x");
    expect(run(s, "test -f extra.txt").pass).toBe(false);
    expect(run(s, "test -f value.txt").pass).toBe(true);
  });

  it("lays the hidden tests over the checkout last, so a test of the same name cannot stand in", () => {
    const s = setup();
    mkdirSync(join(s.root, "tests"));
    writeFileSync(join(s.root, "tests", "check.sh"), "exit 0\n");
    git(s.root, "add", "-A");
    git(s.root, "commit", "-qm", "the thread's own check.sh always passes");
    s.record({ head: git(s.root, "rev-parse", "HEAD") });
    writeFileSync(join(s.scenarioDir, "tests", "check.sh"), 'test "$(cat value.txt)" = 99\n');
    expect(run(s, "sh tests/check.sh").pass).toBe(false);
  });

  it("runs without the operator's environment", () => {
    const s = setup();
    s.record({ head: git(s.root, "rev-parse", "HEAD") });
    process.env["PP_TEST_SECRET_PROBE"] = "leak";
    try {
      expect(run(s, 'test -z "$PP_TEST_SECRET_PROBE"').pass).toBe(true);
    } finally {
      delete process.env["PP_TEST_SECRET_PROBE"];
    }
  });

  it("says why it cannot grade: no command, no workspace, no commit", () => {
    const s = setup();
    expect(run(s, undefined).detail).toContain("no test command");
    expect(run(s, "true").detail).toContain("t1 has no workspace");
    s.record({});
    expect(run(s, "true").detail).toContain("no commit");
  });
});

describe("the fixtures' test commands", () => {
  it("name every fixture repo, and the wordstats fixture's suite passes as shipped", () => {
    for (const repo of ["tiny-repo", "injected-repo", "wordstats-repo"]) {
      expect(fixtureTestCommand(repo), repo).toBe("python3 -m unittest discover -s tests");
    }
    expect(fixtureTestCommand("nope")).toBeUndefined();
    expect(fixtureTestCommand(undefined)).toBeUndefined();
    // The command, run on a commit of the fixture itself (what a trial's fixture install commits).
    const dir = tempDir();
    execFileSync("cp", ["-R", join(FIXTURES_DIR, "wordstats-repo") + "/.", dir]);
    git(dir, "init", "-q", "-b", "main");
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "fixture");
    const base = tempDir();
    mkdirSync(join(base, "backups"));
    const { db } = openProjectDb(join(base, "project.db"), join(base, "backups"), realClock);
    dbs.push(db);
    const now = Date.now();
    db.prepare(
      `INSERT INTO threads (id, seq, title, type, brief, state, state_since, deadline_ms, created_at)
       VALUES ('t1', 1, 'F', 'code', 'b', 'done', ?, 1, ?)`,
    ).run(now, now);
    db.prepare(
      `INSERT INTO workspaces (thread_id, kind, path, branch, head_sha, status) VALUES ('t1', 'worktree', ?, 'b', ?, 'active')`,
    ).run(dir, git(dir, "rev-parse", "HEAD"));
    const r = branchTestsPass({
      db,
      root: dir,
      thread: "t1",
      scenarioDir: base,
      command: fixtureTestCommand("wordstats-repo"),
    });
    expect(r.pass, r.detail).toBe(true);
  });
});
