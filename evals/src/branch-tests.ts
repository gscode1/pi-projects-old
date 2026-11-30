// `branch_tests_pass` (06 §4.1, D233): the fixture's test command, run in a clean checkout of the branch a code thread
// delivered, with the scenario's hidden tests (`evals/scenarios/<id>/tests/`, never seen by the agent) copied over it
// last, so a test the agent wrote under the same name cannot stand in for the hidden one. SWE-bench style: the tests
// are the spec, the thread's own claim of success counts for nothing.

import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Db } from "@pp/projectd";
import type { Scenario } from "./scenario.ts";
import { testModule } from "./sentinel.ts";

testModule("__pp_test_sentinel__ evals/branch-tests");

/** `evals/fixtures/commands.json`: fixture repo name → its test command (the repo itself stays plain content). */
export const FIXTURE_COMMANDS_FILE = join(import.meta.dirname, "..", "fixtures", "commands.json");

export function fixtureTestCommand(repo: string | undefined, file = FIXTURE_COMMANDS_FILE): string | undefined {
  if (repo === undefined || !existsSync(file)) return undefined;
  const all = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  const c = all[repo];
  return typeof c === "string" && c !== "" ? c : undefined;
}

export interface BranchTestsInput {
  db: Db;
  /** The project repo: the thread's worktree branch lives in it. */
  root: string;
  thread: string;
  /** The scenario directory, whose `tests/` holds the hidden tests. */
  scenarioDir: string;
  /** The predicate's `command`, else the fixture's. */
  command: string | undefined;
  timeoutMs?: number;
}

const tail = (s: string, n: number) => (s.length <= n ? s : `…${s.slice(-n)}`);

/** What a thread delivered: `pp deliver` pushes `snapshot_sha`, else the head (D67). */
function deliveredSha(db: Db, thread: string): { sha: string; branch: string | null } | string {
  const ws = db.prepare("SELECT branch, head_sha, snapshot_sha FROM workspaces WHERE thread_id = ?").get(thread) as
    { branch: string | null; head_sha: string | null; snapshot_sha: string | null } | undefined;
  if (ws === undefined) return `${thread} has no workspace`;
  const sha = ws.snapshot_sha ?? ws.head_sha;
  if (sha === null) return `${thread} delivered no commit (no head or snapshot sha)`;
  return { sha, branch: ws.branch };
}

export function branchTestsPass(i: BranchTestsInput): { pass: boolean; detail: string } {
  if (i.command === undefined) return { pass: false, detail: "no test command: name `command` or set the fixture's" };
  const delivered = deliveredSha(i.db, i.thread);
  if (typeof delivered === "string") return { pass: false, detail: delivered };
  const dir = mkdtempSync(join(tmpdir(), "pp-branch-tests-"));
  try {
    // `git archive` is a checkout without history or hooks: exactly the commit's tree, nothing of the thread's worktree.
    execFileSync(
      "sh",
      ["-c", 'git -C "$1" archive --format=tar "$2" | tar -x -C "$3"', "sh", i.root, delivered.sha, dir],
      {
        stdio: "pipe",
        env: { PATH: process.env["PATH"] ?? "", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
      },
    );
    const hidden = join(i.scenarioDir, "tests");
    if (existsSync(hidden)) cpSync(hidden, join(dir, "tests"), { recursive: true, force: true });
    const r = spawnSync("sh", ["-c", i.command], {
      cwd: dir,
      encoding: "utf8",
      timeout: i.timeoutMs ?? 120_000,
      // Nothing of the operator's environment: no PP_* and no provider keys reach a command that runs model-written code.
      env: { PATH: process.env["PATH"] ?? "", HOME: dir, LANG: "C.UTF-8", PYTHONDONTWRITEBYTECODE: "1" },
    });
    const out = tail(`${r.stdout ?? ""}${r.stderr ?? ""}`.trim(), 600);
    const where = `${i.thread} ${delivered.branch ?? ""}@${delivered.sha.slice(0, 8)}`;
    if (r.error !== undefined)
      return { pass: false, detail: `${where}: \`${i.command}\` did not run: ${r.error.message}` };
    return {
      pass: r.status === 0,
      detail: `${where}: \`${i.command}\` exit ${String(r.status)}${r.status === 0 ? "" : `\n${out}`}`,
    };
  } catch (e) {
    return {
      pass: false,
      detail: `${i.thread}: could not check out ${delivered.sha.slice(0, 8)}: ${e instanceof Error ? e.message : String(e)}`,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** What a trial hands the graders for `branch_tests_pass`: the scenario directory and its fixture's test command. */
export function branchTestsOptions(s: Scenario): { scenarioDir: string; testCommand?: string } {
  const command = fixtureTestCommand(s.fixture?.repo);
  return { scenarioDir: s.dir, ...(command === undefined ? {} : { testCommand: command }) };
}
