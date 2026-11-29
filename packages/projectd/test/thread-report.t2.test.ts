// M4-4 (T2): the report and wait tools in a real pi 1.7.0 thread over pp-faux, through `ThreadScheduler` →
// `LocalChildHost` → the package → the agent channel → the handlers → `reportRunEnd`. Checks what the model sees (the
// results pass the package's result schemas; `E_NO_OBLIGATION` reaches it as a tool error) and the store after each
// outcome: FS-6 (O7 miss 1 nudge, miss 2 avoided by a valid report after `E_NO_OBLIGATION`) and O5 with a ticket and
// a timer.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type Step, terminal, text, tool } from "@pp/faux/script";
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
import { webFetchLimits } from "../src/webfetch/handler.ts";
import { BUILD, PI_PIN, PKG_VERSION } from "../src/version.ts";
import { tempDir } from "./helpers.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function runThread(steps: Step[], until: (state: string) => boolean) {
  const project = createTestProject(tempDir("pp-report-"));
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
        clock,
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
     VALUES ('t1', 1, 'report', 'readonly', 'b', 'queued', ?, 3600000, ?)`,
  ).run(now, now);
  db.prepare("INSERT INTO workspaces (thread_id, kind, path, status) VALUES ('t1', 'none', ?, 'active')").run(
    project.repo,
  );
  const brief = txns.tx("thread_start", (tx) =>
    enqueueEvent({ db: tx, clock, ids }, { kind: "brief", target: "t1", payload: { text: "look at the repo" } }),
  );
  const state = () => (db.prepare("SELECT state FROM threads WHERE id = 't1'").get() as { state: string }).state;
  const open = () =>
    (db.prepare("SELECT count(*) AS n FROM thread_runs WHERE run_state <> 'ended'").get() as { n: number }).n;
  try {
    threads.kick();
    const deadline = realClock.monotonicMs() + 45_000;
    while (!(until(state()) && open() === 0) && realClock.monotonicMs() < deadline) await sleep(50);
    await threads.drain();
  } finally {
    await threads.stop();
  }
  const sessions = readdirSync(project.paths.sessions, { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(".jsonl"))
    .map((f) => readFileSync(join(project.paths.sessions, f), "utf8"))
    .join("");
  return { db, brief, state: state(), sessions };
}

describe("report outcomes in a real pi thread", () => {
  it.each(Array.from({ length: 10 }, (_, i) => i + 1))(
    "FS-6: no report → nudge re-prompt; report(waiting) → E_NO_OBLIGATION; report(done) → done, %i/10",
    { timeout: 90_000 },
    async () => {
      const r = await runThread(
        [
          // Run 1: two texts (the package's own nudge gets the second one); projectd's O7 miss 1 re-prompts.
          text("thinking"),
          text("still thinking"),
          // Run 2 (nudge): an invalid waiting report, then a valid one.
          tool("report", { kind: "waiting", summary: "waiting" }, "r1"),
          terminal("report", { kind: "done", summary: "looked at it" }, "r2"),
        ],
        (s) => s === "done",
      );
      expect(r.state).toBe("done");
      expect(r.sessions).toContain("E_NO_OBLIGATION");
      expect(r.db.prepare("SELECT mode, outcome FROM dispatches ORDER BY run_gen").all()).toEqual([
        { mode: "initial", outcome: "missed" },
        { mode: "nudge", outcome: "passed" },
      ]);
      expect(r.db.prepare("SELECT status, attempts FROM events WHERE id = ?").get(r.brief)).toEqual({
        status: "acked",
        attempts: 1,
      });
      expect(r.db.prepare("SELECT kind FROM reports").all()).toEqual([{ kind: "done" }]);
    },
  );

  it(
    "O5: ask_coordinator and wake_me, then report(waiting) → waiting_coordinator(ask)",
    { timeout: 90_000 },
    async () => {
      const r = await runThread(
        [
          tool("ask_coordinator", { question: "which module?", options: ["a", "b"] }, "a1"),
          tool("wake_me", { in_minutes: 15, target: "recheck", reason: "look again" }, "w1"),
          terminal("report", { kind: "waiting", summary: "asked which module" }, "r1"),
        ],
        (s) => s === "waiting_coordinator",
      );
      expect(r.state).toBe("waiting_coordinator");
      expect(r.sessions).not.toContain('"isError":true');
      expect(r.sessions).toContain('"replaced":false');
      expect(r.db.prepare("SELECT status FROM tickets").all()).toEqual([{ status: "open" }]);
      expect(r.db.prepare("SELECT status, target_key FROM timers").all()).toEqual([
        { status: "open", target_key: "recheck" },
      ]);
      expect(r.db.prepare("SELECT state_cause FROM threads").get()).toEqual({ state_cause: "ask" });
      expect(r.db.prepare("SELECT status FROM events WHERE id = ?").get(r.brief)).toEqual({ status: "acked" });
    },
  );
});
