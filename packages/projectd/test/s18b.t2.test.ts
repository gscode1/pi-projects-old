// S18b (plan §4 M8-3, D134, D227): memory at a long context. Opt-in (`PP_S18B=1`, nightly), never in `pnpm check`.
// Same production path as S18 (coordinator actor and thread scheduler over real pi 1.7.0 children and pp-faux), but
// the usage is not scripted: pp-faux's core then reports input tokens proportional to the context (chars / 4), so
// pi's own thread auto-compaction and the coordinator's K5 rotation at 80 % of the window fire as they would with a
// real model. One long-lived `code` thread loops pp-faux runs with `bash` (2 KiB of output each) in one session while
// a warm coordinator answers an operator message every 10 s (`PP_S18B_MESSAGE_S`); the model windows are small enough that both fire
// repeatedly in 30 min. RSS (`ps -o rss`) of every live child is sampled every 10 s.
// Pass: 0 protocol errors; at least one thread compaction and one coordinator rotation at 80 %; no coordinator
// failure; one child max RSS <= 300 MB. `PP_S18B_MINUTES` overrides the soak length (default 30). If it fails, the
// budgets are not changed here (D134).

import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { type Step, terminal, text, tool } from "@pp/faux/script";
import { describe, expect, inject, it } from "vitest";
import { ShellRegistry } from "../src/agent/shells.ts";
import { realClock } from "../src/clock/index.ts";
import { loadConfig } from "../src/config/load.ts";
import { PI_CATALOG_PRICES } from "../src/config/pi-catalog.ts";
import { CoordinatorActor } from "../src/coord/actor.ts";
import { piEntry, resolvePiRoot } from "../src/host/launch.ts";
import { LocalChildHost } from "../src/host/local.ts";
import type { SpawnResult } from "../src/host/types.ts";
import { createIdGen } from "../src/ids.ts";
import { acceptOperatorMessage } from "../src/inbox/events.ts";
import { settleDispatch } from "../src/inbox/settle.ts";
import { Logger } from "../src/log/logger.ts";
import { Operations } from "../src/ops/operations.ts";
import { RpcBackend } from "../src/rpc/backend.ts";
import { openProjectDb } from "../src/store/db.ts";
import { Txns } from "../src/store/txn.ts";
import { FakeClock } from "../src/testing/clock.ts";
import { readTestHooks } from "../src/testing/hooks.ts";
import { createTestProject } from "../src/testing/project.ts";
import type { RunEndPolicy } from "../src/thread/run-end.ts";
import { ThreadScheduler } from "../src/thread/scheduler.ts";
import { webFetchLimits } from "../src/webfetch/handler.ts";
import { BUILD, PI_PIN, PKG_VERSION } from "../src/version.ts";
import { tempDir } from "./helpers.ts";

const ON = process.env["PP_S18B"] === "1";
const SOAK_MS = Number(process.env["PP_S18B_MINUTES"] ?? "30") * 60_000;
const SAMPLE_MS = 10_000;
const MESSAGE_MS = Number(process.env["PP_S18B_MESSAGE_S"] ?? "10") * 1000;
const MB = 1024;
/**
 * Small windows so that compaction and rotation fire repeatedly in a soak. The coordinator's window stays above
 * 16384 / 0.2 tokens, so that 80 % is reached before pi's own threshold (window - 16384 reserve tokens).
 */
const THREAD_WINDOW = 64_000;
const COORDINATOR_WINDOW = 100_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Runs of one long-lived thread; no scripted usage, so the reported input tokens follow the context. */
function threadSteps(runs: number): Step[] {
  return Array.from({ length: runs }, (_, i) => [
    tool("bash", { command: "head -c 2000 /dev/zero | tr '\\0' x; sleep 0.3" }, `t1-b${i}`),
    text(`t1 run ${i}`),
  ]).flat();
}

/** Every live child's RSS in KiB by pid (`ps -o rss=`). */
function rssKiB(pids: number[]): Map<number, number> {
  const out = new Map<number, number>();
  if (pids.length === 0) return out;
  let lines: string;
  try {
    lines = execFileSync("ps", ["-o", "pid=,rss=", "-p", pids.join(",")], { encoding: "utf8" });
  } catch {
    return out;
  }
  for (const l of lines.trim().split("\n")) {
    const [pid, rss] = l.trim().split(/\s+/).map(Number);
    if (pid !== undefined && rss !== undefined && Number.isFinite(rss)) out.set(pid, rss);
  }
  return out;
}

describe.skipIf(!ON)("S18b: coordinator + one long-lived thread at a long context", () => {
  it(`2 children for ${SOAK_MS / 1000} s with compaction and rotation`, { timeout: SOAK_MS + 300_000 }, async () => {
    const project = createTestProject(tempDir("pp-s18b-"), { toml: "[threads]\nmax_running = 1\n" });
    project.writeScript("t1", {
      model: { contextWindow: THREAD_WINDOW },
      steps: threadSteps(Math.ceil(SOAK_MS / 500) + 200),
    });
    const messages = Math.ceil(SOAK_MS / MESSAGE_MS) + 20;
    project.writeScript("coordinator", {
      model: { contextWindow: COORDINATOR_WINDOW },
      steps: Array.from({ length: messages }, (_, i) =>
        terminal("reply", { event_ids: "$delivered", text: `ok ${i} ${"y".repeat(3500)}`, kind: "info" }, `r${i}`),
      ),
    });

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
    const backends: RpcBackend[] = [];
    let compactions = 0;
    const makeBackend = (res: SpawnResult, runId: string) => {
      const b = new RpcBackend({
        child: res,
        clock,
        rpcLog: join(project.paths.logs, `rpc-${runId}.jsonl`),
        stderrLog: { path: join(project.paths.logs, `child-${runId}.stderr`), maxBytes: 1 << 20 },
      });
      b.onEvent((e) => {
        if (e.type === "span_start" && e.span === "compaction") compactions++;
      });
      backends.push(b);
      return b;
    };
    const hooks = readTestHooks(project.env);
    const spawn = {
      piAgentDir: project.piAgentDir,
      ppPackage: inject("piPackageEntry"),
      processEnv: project.env,
      auth: { authSource: "auth.json" as const },
      test: { testExtensions: hooks.testExtensions, fauxDir: hooks.fauxDir },
    };
    const expect_ = { pkgVersion: PKG_VERSION, piVersion: PI_PIN, build: BUILD } as const;
    const log = new Logger({ clock, level: "warn", sinks: [], pid: process.pid, bootId: "b", component: "s18b" });
    const coordinator = new CoordinatorActor({
      db,
      txns,
      clock,
      ids,
      ops: new Operations({ txns, clock, ids }),
      config,
      host,
      paths: project.paths,
      root: project.repo,
      bootId,
      spawn,
      makeBackend,
      expect: expect_,
      onOutbound: () => undefined,
      log,
    });

    // The one thread never ends: every run is followed by a `continue` dispatch in the same child and session.
    let threadRuns = 0;
    const runEnd: RunEndPolicy = (i) => {
      threadRuns++;
      i.db
        .prepare("UPDATE events SET status = 'acked', acked_at = ? WHERE delivered_dispatch_id = ?")
        .run(i.clock.wallMs(), i.dispatchId);
      settleDispatch(i, { dispatchId: i.dispatchId, cause: "passed", deadAfterAttempts: i.deadAfterAttempts });
      return { next: "dispatch", mode: "continue" };
    };
    const threads = new ThreadScheduler({
      db,
      txns,
      clock,
      ids,
      config,
      host,
      paths: project.paths,
      bootId,
      spawn,
      makeBackend,
      expect: expect_,
      shells: new ShellRegistry({ db, txns, clock, host }),
      ops: new Operations({ txns, clock, ids }),
      webFetch: { limits: webFetchLimits(() => config) },
      runEnd,
      onOutbound: () => undefined,
      log,
    });

    const now = clock.wallMs();
    const wt = join(project.dir, "wt1");
    mkdirSync(wt);
    db.prepare(
      `INSERT INTO threads (id, seq, title, type, brief, state, state_since, deadline_ms, created_at)
       VALUES ('t1', 1, 'long', 'code', 'long', 'queued', ?, 7200000, ?)`,
    ).run(now, now);
    db.prepare("INSERT INTO workspaces (thread_id, kind, path, status) VALUES ('t1', 'worktree', ?, 'active')").run(wt);

    const send = (t: string) => {
      db.transaction(() =>
        acceptOperatorMessage({ db, clock, ids }, { channel: "cli", externalId: ids(), text: t }),
      ).immediate();
      coordinator.kick();
    };
    const liveChildren = () =>
      db
        .prepare("SELECT id, role, pid FROM thread_runs WHERE run_state <> 'ended' AND proc_status = 'alive'")
        .all() as { id: string; role: string; pid: number }[];
    const diag = () =>
      JSON.stringify({
        threads: db.prepare("SELECT id, state, state_cause FROM threads").all(),
        runs: db.prepare("SELECT role, run_state, proc_status, end_cause FROM thread_runs").all(),
        audit: db.prepare("SELECT action, subject FROM audit WHERE action IN ('launch_rejected', 'fault_set')").all(),
      });
    const samples: { total: number; max: number; coordMax: number; threadMax: number }[] = [];
    try {
      send("warm up");
      threads.kick();
      const start = realClock.monotonicMs();
      let nextSample = start;
      let nextMessage = start + MESSAGE_MS;
      while (realClock.monotonicMs() - start < SOAK_MS) {
        const t = realClock.monotonicMs();
        if (t >= nextSample) {
          const kids = liveChildren();
          const rss = rssKiB(kids.map((k) => k.pid));
          const maxOf = (role: "coordinator" | "thread") =>
            Math.max(
              0,
              ...kids
                .filter((k) => (k.role === "coordinator") === (role === "coordinator"))
                .map((k) => rss.get(k.pid) ?? 0),
            );
          const values = [...rss.values()];
          samples.push({
            total: values.reduce((a, b) => a + b, 0),
            max: Math.max(0, ...values),
            coordMax: maxOf("coordinator"),
            threadMax: maxOf("thread"),
          });
          nextSample += SAMPLE_MS;
        }
        if (t >= nextMessage) {
          send(`ping ${t}`);
          nextMessage += MESSAGE_MS;
        }
        await sleep(100);
      }
    } finally {
      await threads.stop();
      await coordinator.stop();
    }

    const count = (sql: string) => (db.prepare(sql).get() as { n: number }).n;
    const report = {
      soak_min: SOAK_MS / 60_000,
      samples: samples.length,
      child_rss_max_mb: Math.round(Math.max(...samples.map((s) => s.max)) / MB),
      coordinator_rss_max_mb: Math.round(Math.max(...samples.map((s) => s.coordMax)) / MB),
      thread_rss_max_mb: Math.round(Math.max(...samples.map((s) => s.threadMax)) / MB),
      total_rss_max_mb: Math.round(Math.max(...samples.map((s) => s.total)) / MB),
      thread_runs: threadRuns,
      thread_compactions: compactions,
      coordinator_rotations_80pct: count(
        "SELECT count(*) AS n FROM thread_runs WHERE role = 'coordinator' AND end_cause = 'k5_context'",
      ),
      coordinator_rotations_threshold: count(
        "SELECT count(*) AS n FROM thread_runs WHERE role = 'coordinator' AND end_cause = 'k5_compaction'",
      ),
      coordinator_rotations_overflow: count(
        "SELECT count(*) AS n FROM thread_runs WHERE role = 'coordinator' AND end_cause = 'k5_overflow'",
      ),
      coordinator_failures: count("SELECT count(*) AS n FROM coord_failures"),
      protocol_errors: backends.reduce((a, b) => a + b.protocolErrors, 0),
    };
    console.log(`S18b ${JSON.stringify(report)}`);
    if (process.env["PP_S18B_KEEP"] !== undefined)
      cpSync(project.dir, process.env["PP_S18B_KEEP"], { recursive: true });
    expect(report.protocol_errors).toBe(0);
    expect(report.coordinator_failures, diag()).toBe(0);
    expect(report.thread_compactions, "pi compacted the thread's session").toBeGreaterThan(0);
    expect(report.coordinator_rotations_80pct, "the coordinator rotated at 80 %").toBeGreaterThan(0);
    expect(report.child_rss_max_mb).toBeLessThanOrEqual(300);
    expect(count("SELECT count(*) AS n FROM thread_runs WHERE run_state <> 'ended'")).toBe(0);
    db.close();
  });
});
