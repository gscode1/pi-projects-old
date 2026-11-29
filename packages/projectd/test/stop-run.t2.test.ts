// M5-3 (T2): `stop_run` against real pi 1.7.0 children over pp-faux. The first test is S6 (05 §4: a hung provider,
// `clear_queue` + `abort`, settled or killed within 30 s, 10/10); then the resume prompt's completed-call list, checked
// by pp-faux's own `expect` step against the call that reaches it (01 §3.5, S9).

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expectPrompt, hang, type Step, terminal, text, tool } from "@pp/faux/script";
import { describe, expect, inject, it } from "vitest";
import { ShellRegistry } from "../src/agent/shells.ts";
import { realClock } from "../src/clock/index.ts";
import { loadConfig } from "../src/config/load.ts";
import { PI_CATALOG_PRICES } from "../src/config/pi-catalog.ts";
import { piEntry, resolvePiRoot } from "../src/host/launch.ts";
import { LocalChildHost } from "../src/host/local.ts";
import type { SpawnResult } from "../src/host/types.ts";
import { createIdGen } from "../src/ids.ts";
import { enqueueEvent } from "../src/inbox/events.ts";
import { Logger } from "../src/log/logger.ts";
import { Operations } from "../src/ops/operations.ts";
import { RpcBackend } from "../src/rpc/backend.ts";
import { openProjectDb } from "../src/store/db.ts";
import { Txns } from "../src/store/txn.ts";
import { FakeClock } from "../src/testing/clock.ts";
import { readTestHooks } from "../src/testing/hooks.ts";
import { createTestProject } from "../src/testing/project.ts";
import { reportRunEnd } from "../src/thread/report/outcomes.ts";
import { ThreadScheduler } from "../src/thread/scheduler.ts";
import { BUILD, PI_PIN, PKG_VERSION } from "../src/version.ts";
import { webFetchLimits } from "../src/webfetch/handler.ts";
import { tempDir } from "./helpers.ts";
import { startChild } from "./t2-harness.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Real time before the stop: the doc's 5 s, shortened because only the order (hang, then stop) matters. */
const HANG_BEFORE_STOP_MS = 400;

describe("S6: hung provider, clear_queue + abort", () => {
  it("settles (aborted) or the child is killed within 30 s, 10/10", { timeout: 120_000 }, async () => {
    const RUNS = 10;
    const c = await startChild({ steps: Array.from({ length: RUNS }, () => hang()) });
    let settled = 0;
    for (let i = 0; i < RUNS; i++) {
      const from = c.events.length;
      expect(await c.backend.prompt(`go ${i}`)).toEqual({ ok: true });
      await c.waitFor((e) => e.type === "agent_start", 20_000, from);
      await sleep(HANG_BEFORE_STOP_MS);
      const t0 = realClock.monotonicMs();
      expect(await c.backend.clearQueue()).toMatchObject({ ok: true });
      expect(await c.backend.abort()).toEqual({ ok: true });
      try {
        const e = await c.waitFor((x) => x.type === "agent_settled", 30_000, from);
        expect(e).toEqual({ type: "agent_settled", aborted: true });
        expect(realClock.monotonicMs() - t0).toBeLessThan(30_000);
        settled++;
      } catch {
        // The doc's fallback: a child that does not settle is killed, which ends the trial within the budget.
        await c.kill();
        break;
      }
    }
    expect(settled).toBe(RUNS);
  });
});

async function stopAndResume(steps: Step[]) {
  const project = createTestProject(tempDir("pp-stop-"));
  project.writeScript("t1", { steps });
  const clock = new FakeClock({ wallMs: Date.UTC(2026, 10, 29, 12) });
  const { db } = openProjectDb(project.paths.projectDb, project.paths.backups, clock);
  db.prepare("INSERT INTO project (id, root, vcs) VALUES (1, ?, 'git')").run(project.repo);
  const bootId = Number(
    db
      .prepare(
        "INSERT INTO daemon_boots (pid, pid_start, os_boot_id, pkg_version, started_at) VALUES (?, 1, 'b', ?, ?)",
      )
      .run(process.pid, PKG_VERSION, clock.wallMs()).lastInsertRowid,
  );
  const config = loadConfig({ projectFile: project.paths.configToml, prices: PI_CATALOG_PRICES, env: {} });
  const ids = createIdGen(clock);
  const txns = new Txns(db);
  const host = new LocalChildHost({ entry: piEntry(resolvePiRoot()), clock: realClock, pollMs: 50 });
  const hooks = readTestHooks(project.env);
  const log = new Logger({ clock, level: "warn", sinks: [], pid: process.pid, bootId: "b", component: "t2" });
  const threads = new ThreadScheduler({
    db,
    txns,
    clock,
    ids,
    config,
    host,
    paths: project.paths,
    bootId,
    spawn: {
      piAgentDir: project.piAgentDir,
      ppPackage: inject("piPackageEntry"),
      processEnv: project.env,
      auth: { authSource: "auth.json" },
      test: { testExtensions: hooks.testExtensions, fauxDir: hooks.fauxDir },
    },
    makeBackend: (res: SpawnResult, runId: string) =>
      new RpcBackend({
        child: res,
        clock: realClock,
        rpcLog: join(project.paths.logs, `rpc-${runId}.jsonl`),
        stderrLog: { path: join(project.paths.logs, `child-${runId}.stderr`), maxBytes: 1 << 20 },
      }),
    expect: { pkgVersion: PKG_VERSION, piVersion: PI_PIN, build: BUILD },
    shells: new ShellRegistry({ db, txns, clock, host }),
    ops: new Operations({ txns, clock, ids }),
    webFetch: { limits: webFetchLimits(() => config) },
    runEnd: reportRunEnd({ config }),
    onOutbound: () => undefined,
    log,
  });
  const now = clock.wallMs();
  db.prepare(
    `INSERT INTO threads (id, seq, title, type, brief, state, state_since, deadline_ms, created_at)
     VALUES ('t1', 1, 'stop', 'readonly', 'b', 'queued', ?, 3600000, ?)`,
  ).run(now, now);
  db.prepare("INSERT INTO workspaces (thread_id, kind, path, status) VALUES ('t1', 'none', ?, 'active')").run(
    project.repo,
  );
  txns.tx("thread_start", (tx) =>
    enqueueEvent({ db: tx, clock, ids }, { kind: "brief", target: "t1", payload: { text: "list the repo" } }),
  );
  const state = () => (db.prepare("SELECT state FROM threads WHERE id = 't1'").get() as { state: string }).state;
  const open = () =>
    (db.prepare("SELECT count(*) AS n FROM thread_runs WHERE run_state <> 'ended'").get() as { n: number }).n;
  const until = async (pred: () => boolean, what: string, ms = 45_000) => {
    const deadline = realClock.monotonicMs() + ms;
    while (!pred()) {
      if (realClock.monotonicMs() > deadline) {
        const dump = JSON.stringify({
          thread: db.prepare("SELECT state, state_cause, restarts_used FROM threads").all(),
          runs: db.prepare("SELECT id, run_state, pending_action, end_cause FROM thread_runs").all(),
          dispatches: db.prepare("SELECT mode, outcome, run_gen FROM dispatches").all(),
        });
        throw new Error(`T2: ${what} not reached: ${dump}`);
      }
      await sleep(50);
    }
  };
  try {
    threads.kick();
    // The bash call ran (the RPC log has its end), and the provider call after it hangs.
    await until(() => {
      const run = (db.prepare("SELECT current_run_id AS r FROM threads WHERE id = 't1'").get() as { r: string | null })
        .r;
      if (run === null) return false;
      try {
        return readFileSync(join(project.paths.logs, `rpc-${run}.jsonl`), "utf8").includes('"tool_execution_end"');
      } catch {
        return false;
      }
    }, "the first call to end");
    await sleep(HANG_BEFORE_STOP_MS);
    const actor = threads.actor("t1");
    if (actor === undefined) throw new Error("no actor");
    expect(await actor.stopRun({ kind: "resume", rung: "R2", counted: true })).toBe(true);
    await until(() => state() === "done" && open() === 0, "done after the resume");
  } finally {
    await threads.stop();
  }
  const calls = readFileSync(
    join(
      project.paths.agents,
      (db.prepare("SELECT id FROM thread_runs LIMIT 1").get() as { id: string }).id,
      "faux-calls.jsonl",
    ),
    "utf8",
  )
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as { index: number; expect_failed?: string });
  return { db, calls };
}

describe("the resume prompt over real pi (S9, 01 §3.5)", () => {
  it(
    "after a stop of a hung provider the resume prompt lists the completed call (pp-faux expect)",
    { timeout: 90_000 },
    async () => {
      const r = await stopAndResume([
        tool("bash", { command: "echo one" }, "call-one"),
        hang(),
        // The call that carries the resume prompt reaches this step: it must name the completed call and the resume.
        expectPrompt({
          prompt_lists_completed_calls: ["call-one"],
          prompt_contains: ["resumes work that was interrupted", "bash call-one"],
        }),
        terminal("report", { kind: "done", summary: "finished after the resume" }, "rep"),
        text("unused"),
      ]);
      expect(r.calls.filter((c) => c.expect_failed !== undefined)).toEqual([]);
      expect(r.db.prepare("SELECT mode, outcome FROM dispatches ORDER BY run_gen").all()).toEqual([
        { mode: "initial", outcome: "aborted" },
        { mode: "resume", outcome: "passed" },
      ]);
      // The report that follows the resume is valid (O1), which resets the budget (01 §3.6).
      expect(r.db.prepare("SELECT restarts_used, free_resumes FROM threads WHERE id = 't1'").get()).toEqual({
        restarts_used: 0,
        free_resumes: 0,
      });
    },
  );
});
