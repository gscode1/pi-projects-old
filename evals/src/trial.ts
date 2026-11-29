// One trial of a T2 scenario (06 §1.5: the harness is a projectd client): a throwaway project from
// `createTestProject`, the scenario's pp-faux scripts registered per owner, a test-build projectd driven over the
// operator socket by the scripted operator, then the store read back read-only, the trace exported and every
// `expect` predicate graded. `pp eval run` (M6-7) wraps this; until then the eval tests call it directly.

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { OperatorClient, socketPathFor } from "@pp/cli/client";
import type { CallRecord } from "@pp/faux/stream";
import { CALLS_FILE, type FauxOwner } from "@pp/faux/placement";
import { exportTrace, type TraceRecord } from "@pp/projectd";
import { createTestProject } from "@pp/projectd/testing";
import Database from "better-sqlite3";
import { stringify as toToml } from "smol-toml";
import { grade, type GradeResult } from "./graders.ts";
import type { Scenario } from "./scenario.ts";
import { testModule } from "./sentinel.ts";

testModule("__pp_test_sentinel__ evals/trial");

export interface TrialOptions {
  /** The test-build projectd bundle (the vitest global setup provides it as `projectdBin`). */
  projectdBin: string;
  /** An empty temp dir; the trial's project, state and artefacts live under it and are kept for debugging. */
  dir: string;
  repeat?: number;
  /** Aborting it (vitest's test timeout) ends the trial at once: projectd is killed, the result graded as it stands. */
  signal?: AbortSignal;
}

export interface TrialResult {
  scenario: string;
  repeat: number;
  pass: boolean;
  grades: GradeResult[];
  /** pp-faux `expect(...)` steps that did not hold (06 §2.1); any one fails the trial. */
  fauxExpectFailures: string[];
  /** A harness-level failure (projectd did not start, the trial timed out, a non-zero exit); fails the trial. */
  error?: string;
  /** Coordinator posts in order, for the transcript and the report. */
  replies: string[];
  trace: TraceRecord[];
  wallMs: number;
  dir: string;
}

/**
 * Work projectd still has: coordinator events due now, open dispatches, live or admissible threads. An event held for
 * a waiting thread is not work: nothing delivers it until the thread is made ready again.
 */
const BUSY_SQL = `SELECT
  (SELECT count(*) FROM events WHERE target = 'coordinator' AND status IN ('queued', 'in_digest', 'delivered')
     AND available_at <= ?) +
  (SELECT count(*) FROM dispatches WHERE settled_at IS NULL) +
  (SELECT count(*) FROM thread_runs WHERE role = 'thread' AND run_state <> 'ended') +
  (SELECT count(*) FROM threads WHERE state IN ('queued', 'ready', 'running', 'stalled')) AS busy`;

/** Polls between checks, and how many quiet polls in a row count as settled (a digest flush can lag one tick). */
const POLL_MS = 100;
const QUIET_POLLS = 5;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function fauxExpectFailures(agentsDir: string): string[] {
  if (!existsSync(agentsDir)) return [];
  const out: string[] = [];
  for (const run of readdirSync(agentsDir)) {
    const log = join(agentsDir, run, CALLS_FILE);
    if (!existsSync(log)) continue;
    for (const line of readFileSync(log, "utf8").split("\n")) {
      if (line === "") continue;
      const rec = JSON.parse(line) as CallRecord;
      if (rec.expect_failed !== undefined) out.push(`${run}: ${rec.expect_failed}`);
    }
  }
  return out;
}

export async function runTrial(s: Scenario, o: TrialOptions): Promise<TrialResult> {
  if (s.tier !== "T2" || s.faux === undefined) throw new Error(`${s.id}: runTrial runs T2 scenarios (pp-faux) only`);
  if (s.operator.mode !== "scripted") throw new Error(`${s.id}: the persona operator arrives with M9-8`);
  const reactive = s.operator.turns.find((t) => "on" in t);
  if (reactive !== undefined) throw new Error(`${s.id}: reactive operator rules arrive with M6-7`);

  const started = performance.now();
  const deadline = started + s.limits.wall_min * 60_000;
  // A project id of its own: the operator socket path derives from it (04 §3), so trials can run side by side.
  const project = createTestProject(o.dir, {
    projectId: `ev-${randomBytes(5).toString("hex")}`,
    ...(s.config === undefined ? {} : { toml: toToml(s.config) }),
  });
  for (const [owner, script] of Object.entries(s.faux)) {
    if (script !== undefined) project.writeScript(owner as FauxOwner, script);
  }
  const env = { ...project.env, XDG_RUNTIME_DIR: join(project.dir, "run") };
  mkdirSync(env.XDG_RUNTIME_DIR, { mode: 0o700 });

  const child = spawn(process.execPath, [o.projectdBin, "--project", project.projectId], {
    env,
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
  const exited = new Promise<number | null>((r) => child.once("exit", (code) => r(code)));
  const running = () => child.exitCode === null && child.signalCode === null;
  const onAbort = () => child.kill("SIGKILL");
  o.signal?.addEventListener("abort", onAbort, { once: true });

  let error: string | undefined;
  let client: OperatorClient | undefined;
  let db: Database.Database | undefined;
  const fail = (what: string) => new Error(`${what}; projectd stderr: ${stderr.slice(-800)}`);
  try {
    while (!stderr.includes('"msg":"opsock.listening"')) {
      if (!running() || performance.now() > deadline || o.signal?.aborted === true) {
        throw fail("projectd did not open its socket");
      }
      await sleep(25);
    }
    client = await OperatorClient.connect({ socketPath: socketPathFor(project.projectId, env) });
    db = new Database(project.paths.projectDb, { readonly: true, fileMustExist: true });
    const busy = db.prepare(BUSY_SQL).pluck();
    for (const [i, turn] of s.operator.turns.entries()) {
      if (!("say" in turn)) continue;
      await client.call("message.send", { text: turn.say, client_msg_id: `${s.id}-${i}` });
      // Settled: projectd has nothing left to do for QUIET_POLLS polls in a row.
      for (let quiet = 0; quiet < QUIET_POLLS;) {
        if (!running()) throw fail(o.signal?.aborted === true ? "trial aborted" : "projectd exited during the trial");
        if (performance.now() > deadline) throw fail(`not settled within limits.wall_min (${s.limits.wall_min})`);
        await sleep(POLL_MS);
        quiet = (busy.get(Date.now()) as number) === 0 ? quiet + 1 : 0;
      }
    }
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  } finally {
    client?.close();
    db?.close();
    if (running()) child.kill("SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
    const code = await exited;
    clearTimeout(timer);
    o.signal?.removeEventListener("abort", onAbort);
    if (code !== 0 && error === undefined) error = `projectd exited ${code}; stderr: ${stderr.slice(-800)}`;
  }

  // projectd has stopped: the store and logs are final, so the grading reads exactly what the trial left behind.
  const store = new Database(project.paths.projectDb, { readonly: true, fileMustExist: true });
  try {
    const trace = exportTrace(store, { logsDir: project.paths.logs });
    const grades = grade(s.expect, { trace, db: store, root: project.repo, filesDir: project.paths.files });
    const replies = (
      store.prepare("SELECT text FROM messages WHERE dir = 'out' AND author = 'coordinator' ORDER BY id").all() as {
        text: string;
      }[]
    ).map((m) => m.text);
    const faux = fauxExpectFailures(project.paths.agents);
    const r: TrialResult = {
      scenario: s.id,
      repeat: o.repeat ?? 0,
      pass: error === undefined && faux.length === 0 && grades.every((g) => g.pass),
      grades,
      fauxExpectFailures: faux,
      replies,
      trace,
      wallMs: Math.round(performance.now() - started),
      dir: o.dir,
    };
    if (error !== undefined) r.error = error;
    return r;
  } finally {
    store.close();
  }
}

/** One line per failure, for an assertion message or a report. */
export function failureLines(r: TrialResult): string[] {
  return [
    ...(r.error === undefined ? [] : [`harness: ${r.error}`]),
    ...r.fauxExpectFailures.map((f) => `pp-faux expect: ${f}`),
    ...r.grades.filter((g) => !g.pass).map((g) => `${g.predicate}: ${g.detail}`),
  ];
}
