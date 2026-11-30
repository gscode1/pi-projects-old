// S18 (plan §2 stage B, the first test of M4-1; profile D134): three concurrent pi children for 30 min. A warm
// coordinator answers an operator message every 10 s while `code` threads, admitted by the thread scheduler
// (`threads.max_running` = 2), each do 5 faux runs that call `bash`, end `done` and free the slot for the next queued
// thread; RSS (`ps -o rss`) of every live child is sampled every 10 s, and every thread spawn is timed (spawn →
// `agent_start`, real time) until at least 50 are measured. One endless session per thread is not the profile: pp-faux
// reports 20 input tokens, so pi never compacts it and the heap tracks a context no real model has (#80, D134).
// Pass: 0 protocol errors; 0 leaked pgids; total RSS ≤ 750 MB and ≤ 300 MB per child; spawn → `agent_start` p95 < 3 s.
//
// The full probe runs nightly (`PP_S18=1`, job `s18`) and gates on the budgets; every T2 run takes a short variant of
// the same code that gates on protocol errors, leaked pgids and completed thread cycles only. The short form has no
// wall window: it runs until SHORT_CYCLES threads have ended `done`, 3 children were seen at once and SPAWNS spawns were
// measured, and fails only when nothing changes for STALL_MS (#162: a fixed 20 s saw too few spawns on a loaded host).
// `PP_S18_MINUTES` overrides the soak length.

import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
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
import type { ChildHost, SpawnResult } from "../src/host/types.ts";
import { createIdGen } from "../src/ids.ts";
import { acceptOperatorMessage } from "../src/inbox/events.ts";
import { settleDispatch } from "../src/inbox/settle.ts";
import { Logger } from "../src/log/logger.ts";
import { Operations } from "../src/ops/operations.ts";
import { systemProcessTable } from "../src/os/proc.ts";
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

const FULL = process.env["PP_S18"] === "1";
const SOAK_MS = FULL ? Number(process.env["PP_S18_MINUTES"] ?? "30") * 60_000 : 20_000;
/** Short form: completed thread cycles (done, next queued thread admitted) to wait for. */
const SHORT_CYCLES = 3;
/** Short form: longest stretch without any state change before it fails; every change restarts it. */
const STALL_MS = 90_000;
const SAMPLE_MS = FULL ? 10_000 : 2_000;
const MESSAGE_MS = FULL ? 10_000 : 4_000;
const SPAWNS = FULL ? 50 : 10;
/** Runs per thread before it ends `done` (D134). */
const RUNS_PER_THREAD = 5;
const MB = 1024;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const USAGE = { usage: { input: 20, output: 5 } };

/** One thread run: a `bash` call, then a final text (the nudge's continuation takes a second pair). */
function threadSteps(owner: string, runs: number): Step[] {
  return Array.from({ length: runs }, (_, i) => [
    tool("bash", { command: "echo s18; sleep 0.3" }, `${owner}-b${i}`, USAGE),
    text(`${owner} run ${i}`, USAGE),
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
    return out; // all gone between the query and ps
  }
  for (const l of lines.trim().split("\n")) {
    const [pid, rss] = l.trim().split(/\s+/).map(Number);
    if (pid !== undefined && rss !== undefined && Number.isFinite(rss)) out.set(pid, rss);
  }
  return out;
}

/**
 * Whether a recorded group of ours is still alive. A 30 min run records thousands of groups, and the OS reuses their
 * numbers: a live group whose leader pid now has another start time is someone else's (a reused pgid has a new leader;
 * it cannot be taken while our group still has members).
 */
function groupAlive(g: { pgid: number; start: number }): boolean {
  try {
    process.kill(-g.pgid, 0);
  } catch {
    return false;
  }
  const leader = systemProcessTable.get(g.pgid);
  return leader === undefined || leader.startMs === g.start;
}

function p95(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil(0.95 * s.length) - 1)] ?? Infinity;
}

describe("S18: coordinator + 2 threads", () => {
  it(
    FULL
      ? `3 concurrent children for ${SOAK_MS / 1000} s, at least ${SPAWNS} spawns`
      : `3 concurrent children, at least ${SHORT_CYCLES} thread cycles, at least ${SPAWNS} spawns`,
    // The hang guard; the short form's own stall bound fires first.
    { timeout: SOAK_MS + 300_000 },
    async () => {
      const project = createTestProject(tempDir("pp-s18-"), { toml: "[threads]\nmax_running = 2\n" });
      // More queued threads than the soak can use (about 0.6 end per second), so two always run.
      const threadCount = Math.ceil(SOAK_MS / 1000) + SPAWNS + 10;
      for (let seq = 1; seq <= threadCount; seq++) {
        project.writeScript(`t${seq}`, { steps: threadSteps(`t${seq}`, 2 * RUNS_PER_THREAD + 2) });
      }
      const messages = Math.ceil(SOAK_MS / MESSAGE_MS) + 5;
      project.writeScript("coordinator", {
        steps: Array.from({ length: messages }, (_, i) =>
          terminal("reply", { event_ids: "$delivered", text: `ok ${i}`, kind: "info" }, `r${i}`, USAGE),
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
      const local = new LocalChildHost({ entry: piEntry(resolvePiRoot()), clock: realClock, pollMs: 50 });

      // Spawn → first `agent_start`, in real time, per child run.
      const spawnedAt = new Map<string, number>();
      const latencies: number[] = [];
      const host: ChildHost = {
        spawn: (spec) => {
          if (spec.role === "thread") spawnedAt.set(spec.runId, realClock.monotonicMs());
          return local.spawn(spec);
        },
        signal: (i, s, t) => local.signal(i, s, t),
        killTree: (i, s, o) => local.killTree(i, s, o),
        reap: (i, s, o) => local.reap(i, s, o),
        isAlive: (i) => local.isAlive(i),
        pollGroup: (g) => local.pollGroup(g),
        sampleGroups: (p) => local.sampleGroups(p),
        forgetObservations: () => local.forgetObservations(),
        describeGroup: (p) => local.describeGroup(p),
        scanOrphans: (d) => local.scanOrphans(d),
      };
      const backends: RpcBackend[] = [];
      const makeBackend = (res: SpawnResult, runId: string) => {
        const b = new RpcBackend({
          child: res,
          clock,
          rpcLog: join(project.paths.logs, `rpc-${runId}.jsonl`),
          stderrLog: { path: join(project.paths.logs, `child-${runId}.stderr`), maxBytes: 1 << 20 },
        });
        let first = true;
        b.onEvent((e) => {
          const t0 = spawnedAt.get(runId);
          if (e.type === "agent_start" && first && t0 !== undefined) {
            latencies.push(realClock.monotonicMs() - t0);
          }
          if (e.type === "agent_start") first = false;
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
      const log = new Logger({ clock, level: "warn", sinks: [], pid: process.pid, bootId: "b", component: "s18" });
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

      // Each thread does RUNS_PER_THREAD runs in one child and ends `done`; the scheduler admits the next queued one.
      let done = false;
      let threadRunsDone = 0;
      const runsOf = new Map<string, number>();
      const runEnd: RunEndPolicy = (i) => {
        threadRunsDone++;
        const runs = (runsOf.get(i.threadId) ?? 0) + 1;
        runsOf.set(i.threadId, runs);
        i.db
          .prepare("UPDATE events SET status = 'acked', acked_at = ? WHERE delivered_dispatch_id = ?")
          .run(i.clock.wallMs(), i.dispatchId);
        settleDispatch(i, { dispatchId: i.dispatchId, cause: "passed", deadAfterAttempts: i.deadAfterAttempts });
        if (done || runs >= RUNS_PER_THREAD) return { next: "stop", row: "T9", to: "done", cause: null };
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
      for (let seq = 1; seq <= threadCount; seq++) {
        const wt = join(project.dir, `wt${seq}`);
        mkdirSync(wt);
        db.prepare(
          `INSERT INTO threads (id, seq, title, type, brief, state, state_since, deadline_ms, created_at)
           VALUES (?, ?, 'loop', 'code', 'loop', 'queued', ?, 3600000, ?)`,
        ).run(`t${seq}`, seq, now, now - threadCount + seq);
        db.prepare("INSERT INTO workspaces (thread_id, kind, path, status) VALUES (?, 'worktree', ?, 'active')").run(
          `t${seq}`,
          wt,
        );
      }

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
          audit: db
            .prepare(
              "SELECT action, subject, detail FROM audit WHERE action IN ('launch_rejected', 'fault_set') OR action LIKE 'wd.%'",
            )
            .all(),
          posts: db.prepare("SELECT text FROM messages WHERE dir = 'out' AND author = 'projectd'").all(),
        });
      const samples: { total: number; max: number; n: number }[] = [];
      try {
        send("warm up");
        threads.kick();
        const start = realClock.monotonicMs();
        let nextSample = start;
        let nextMessage = start + MESSAGE_MS;
        let seenMax = 0;
        let progress = "";
        let progressAt = start;
        const soaked = () =>
          FULL
            ? realClock.monotonicMs() - start >= SOAK_MS
            : runsOf.size >= SHORT_CYCLES && seenMax >= 3 && latencies.length >= SPAWNS;
        while (!soaked()) {
          const t = realClock.monotonicMs();
          if (!FULL) {
            const sig = JSON.stringify([runsOf.size, threadRunsDone, latencies.length, seenMax, liveChildren().length]);
            if (sig !== progress) {
              progress = sig;
              progressAt = t;
            } else if (t - progressAt > STALL_MS) {
              throw new Error(`S18 stalled for ${STALL_MS} ms at ${sig}: ${diag()}`);
            }
          }
          if (t >= nextSample) {
            const kids = liveChildren();
            const rss = rssKiB(kids.map((k) => k.pid));
            const values = [...rss.values()];
            samples.push({ total: values.reduce((a, b) => a + b, 0), max: Math.max(0, ...values), n: values.length });
            seenMax = Math.max(seenMax, values.length);
            nextSample += SAMPLE_MS;
          }
          if (t >= nextMessage) {
            send(`ping ${t}`);
            nextMessage += MESSAGE_MS;
          }
          await sleep(100);
        }
        // Threads end and are replaced all the time, so a slot may be empty between two samples; the queue never is.
        expect(db.prepare("SELECT count(*) AS n FROM threads WHERE state = 'queued'").get(), diag()).not.toEqual({
          n: 0,
        });
        expect(Math.max(...samples.map((s) => s.n))).toBe(3);
        expect(runsOf.size, diag()).toBeGreaterThanOrEqual(FULL ? 3 : SHORT_CYCLES);

        // Spawn latency: every thread spawn of the soak counts; the full soak may still need a few more.
        const deadline = realClock.monotonicMs() + 240_000;
        while (latencies.length < SPAWNS && realClock.monotonicMs() < deadline) {
          await sleep(50);
        }
        done = true;
        await sleep(3000);
      } finally {
        await threads.stop();
        await coordinator.stop();
      }

      const report = {
        soak_min: SOAK_MS / 60_000,
        samples: samples.length,
        total_rss_max_mb: Math.round(Math.max(...samples.map((s) => s.total)) / MB),
        child_rss_max_mb: Math.round(Math.max(...samples.map((s) => s.max)) / MB),
        thread_runs: threadRunsDone,
        threads_done: runsOf.size,
        spawns: latencies.length,
        spawn_p95_ms: Math.round(p95(latencies)),
        spawn_max_ms: Math.round(Math.max(...latencies)),
        protocol_errors: backends.reduce((a, b) => a + b.protocolErrors, 0),
      };
      console.log(`S18 ${JSON.stringify(report)}`);
      expect(report.protocol_errors).toBe(0);
      expect(latencies.length).toBeGreaterThanOrEqual(SPAWNS);
      // The budgets are the probe's verdict (nightly, a dedicated run); a 20 s variant on a shared CI runner checks the
      // loop's correctness and reports the numbers without gating on them (D99).
      if (FULL) {
        expect(report.spawn_p95_ms).toBeLessThan(3000);
        expect(report.total_rss_max_mb).toBeLessThanOrEqual(750);
        expect(report.child_rss_max_mb).toBeLessThanOrEqual(300);
      }
      // 0 leaked pgids: every child and every bash group recorded is gone.
      const groups = [
        ...(db.prepare("SELECT pgid, pid_start AS start FROM thread_runs WHERE pgid IS NOT NULL").all() as {
          pgid: number;
          start: number;
        }[]),
        ...(db.prepare("SELECT pgid, leader_start AS start FROM child_pgids WHERE pgid IS NOT NULL").all() as {
          pgid: number;
          start: number;
        }[]),
      ];
      expect(groups.length).toBeGreaterThan(SPAWNS);
      expect(groups.filter(groupAlive).map((g) => g.pgid)).toEqual([]);
      expect(db.prepare("SELECT count(*) AS n FROM thread_runs WHERE run_state <> 'ended'").get()).toEqual({ n: 0 });
      db.close();
    },
  );
});
