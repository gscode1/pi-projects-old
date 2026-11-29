// S18 memory probe (issue #80): where the RSS of the S18 soak goes. Opt-in only (`PP_S18_MEM=1`), never in the T2
// gate or the nightly jobs; the starting point for S18b (M8-3, D134). Findings: ADR 0001, "S18 memory investigation". The same production path as s18.t2.test.ts (coordinator actor + ThreadScheduler with `max_running` 2 over
// pp-faux), plus the `memprobe-ext.ts` test extension in every child, which logs the child's own memory after a full
// GC. Modes (`PP_S18_MEM_MODE`):
//   soak       every thread run continues in the same child and session (S18's soak);
//   respawn:N  a thread's child stops after N runs and the thread is admitted again (pi resumes the same session);
//   fresh:N    every thread does N runs, then ends (`done`); queued threads take its slot (a fresh child and session);
//   idle       one coordinator run, and each thread child blocked in one long `bash` call (the per-child floor).
// `PP_S18_MEM_MINUTES` (default 5) sets the length; `PP_S18_MEM_OUT` the directory for `samples.jsonl` (ps RSS of
// every live child and projectd's own memory, every `PP_S18_MEM_SAMPLE_S` s) and the children's `mem-<run>.jsonl`.

import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, writeFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import v8 from "node:v8";
import vm from "node:vm";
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

const ON = process.env["PP_S18_MEM"] === "1";
const MODE = process.env["PP_S18_MEM_MODE"] ?? "soak";
const SOAK_MS = Number(process.env["PP_S18_MEM_MINUTES"] ?? "5") * 60_000;
const SAMPLE_MS = Number(process.env["PP_S18_MEM_SAMPLE_S"] ?? "10") * 1000;
const MESSAGE_MS = 10_000;
const USAGE = { usage: { input: 20, output: 5 } };
const MEMPROBE = fileURLToPath(new URL("./fixtures/memprobe-ext.ts", import.meta.url));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

v8.setFlagsFromString("--expose-gc");
const gc = vm.runInNewContext("gc") as () => void;

function threadSteps(owner: string, runs: number): Step[] {
  return Array.from({ length: runs }, (_, i) => [
    tool("bash", { command: "echo s18; sleep 0.3" }, `${owner}-b${i}`, USAGE),
    text(`${owner} run ${i}`, USAGE),
  ]).flat();
}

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

describe.runIf(ON)(`S18 memory probe (${MODE})`, () => {
  it(`${MODE} for ${SOAK_MS / 60_000} min`, { timeout: SOAK_MS + 300_000 }, async () => {
    const [kind, nStr] = MODE.split(":");
    const n = Number(nStr ?? "0");
    const project = createTestProject(tempDir("pp-s18-mem-"), { toml: "[threads]\nmax_running = 2\n" });
    writeFileSync(
      join(project.paths.stateDir, "memprobe.json"),
      JSON.stringify({
        every: Number(process.env["PP_S18_MEM_EVERY"] ?? (kind === "soak" ? "250" : "1")),
        snapshots: (process.env["PP_S18_MEM_SNAPSHOTS"] ?? "").split(",").filter(Boolean).map(Number),
      }),
    );
    // About 2 thread runs per second per child (S18: 7618 runs in 30 min over two children).
    const totalRuns = Math.ceil((SOAK_MS / 1000) * 5) + 50;
    const threadCount = kind === "fresh" ? Math.ceil(totalRuns / n) + 2 : 2;
    const perThread = kind === "fresh" ? n + 2 : totalRuns;
    for (let s = 1; s <= threadCount; s++) {
      // `idle`: one bash call that outlasts the probe, so each thread child sits after its handshake and first turn.
      const steps =
        kind === "idle"
          ? [tool("bash", { command: "sleep 3600" }, `t${s}-idle`, USAGE)]
          : threadSteps(`t${s}`, perThread);
      project.writeScript(`t${s}`, { steps });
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
    const host = new LocalChildHost({ entry: piEntry(resolvePiRoot()), clock: realClock, pollMs: 50 });
    const makeBackend = (res: SpawnResult, runId: string) =>
      new RpcBackend({
        child: res,
        clock,
        rpcLog: join(project.paths.logs, `rpc-${runId}.jsonl`),
        stderrLog: { path: join(project.paths.logs, `child-${runId}.stderr`), maxBytes: 1 << 20 },
      });
    const hooks = readTestHooks(project.env);
    const spawn = {
      piAgentDir: project.piAgentDir,
      ppPackage: inject("piPackageEntry"),
      processEnv: project.env,
      auth: { authSource: "auth.json" as const },
      test: { testExtensions: [...hooks.testExtensions, MEMPROBE], fauxDir: hooks.fauxDir },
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

    let stopping = false;
    const runsOf = new Map<string, number>();
    let threadRuns = 0;
    const runEnd: RunEndPolicy = (i) => {
      threadRuns++;
      const r = (runsOf.get(i.threadId) ?? 0) + 1;
      runsOf.set(i.threadId, r);
      i.db
        .prepare("UPDATE events SET status = 'acked', acked_at = ? WHERE delivered_dispatch_id = ?")
        .run(i.clock.wallMs(), i.dispatchId);
      settleDispatch(i, { dispatchId: i.dispatchId, cause: "passed", deadAfterAttempts: i.deadAfterAttempts });
      if (stopping) return { next: "stop", row: "T9", to: "done", cause: null };
      if (kind === "respawn" && r % n === 0) return { next: "stop", row: "T9", to: "ready", cause: "s18" };
      if (kind === "fresh" && r >= n) return { next: "stop", row: "T9", to: "done", cause: null };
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
    for (let s = 1; s <= threadCount; s++) {
      const wt = join(project.dir, `wt${s}`);
      mkdirSync(wt);
      db.prepare(
        `INSERT INTO threads (id, seq, title, type, brief, state, state_since, deadline_ms, created_at)
         VALUES (?, ?, 'loop', 'code', 'loop', 'queued', ?, 3600000, ?)`,
      ).run(`t${s}`, s, now, now - 100_000 + s);
      db.prepare("INSERT INTO workspaces (thread_id, kind, path, status) VALUES (?, 'worktree', ?, 'active')").run(
        `t${s}`,
        wt,
      );
    }
    const send = (t: string) => {
      db.transaction(() =>
        acceptOperatorMessage({ db, clock, ids }, { channel: "cli", externalId: ids(), text: t }),
      ).immediate();
      coordinator.kick();
    };
    const live = () =>
      db
        .prepare(
          "SELECT id, role, thread_id, pid FROM thread_runs WHERE run_state <> 'ended' AND proc_status = 'alive'",
        )
        .all() as { id: string; role: string; thread_id: string | null; pid: number }[];

    // Inside the test: `tempDir` registers its cleanup with the running test.
    const OUT = process.env["PP_S18_MEM_OUT"] ?? tempDir("pp-s18-mem-out-");
    mkdirSync(OUT, { recursive: true });
    const samplesFile = join(OUT, "samples.jsonl");
    let peakTotal = 0;
    let peakChild = 0;
    try {
      send("warm up");
      threads.kick();
      const start = realClock.monotonicMs();
      let nextSample = start;
      let nextMessage = start + MESSAGE_MS;
      while (realClock.monotonicMs() - start < SOAK_MS) {
        const t = realClock.monotonicMs();
        if (t >= nextSample) {
          const kids = live();
          const rss = rssKiB([process.pid, ...kids.map((k) => k.pid)]);
          gc();
          const m = process.memoryUsage();
          const children = kids.map((k) => ({
            role: k.role,
            thread: k.thread_id,
            pid: k.pid,
            rss_kib: rss.get(k.pid),
          }));
          const total = children.reduce((a, c) => a + (c.rss_kib ?? 0), 0);
          peakTotal = Math.max(peakTotal, total);
          peakChild = Math.max(peakChild, ...children.map((c) => c.rss_kib ?? 0));
          appendFileSync(
            samplesFile,
            `${JSON.stringify({
              s: Math.round((t - start) / 1000),
              thread_runs: threadRuns,
              children,
              total_kib: total,
              projectd: { rss_kib: rss.get(process.pid), heap_used: m.heapUsed, external: m.external },
            })}\n`,
          );
          nextSample += SAMPLE_MS;
        }
        if (t >= nextMessage && kind !== "idle") {
          send(`ping ${t}`);
          nextMessage += MESSAGE_MS;
        }
        await sleep(100);
      }
      stopping = true;
      await sleep(3000);
    } finally {
      await threads.stop();
      await coordinator.stop();
    }
    // Every child's own log, named by its run id.
    for (const run of readdirSync(project.paths.agents)) {
      const f = join(project.paths.agents, run, "mem.jsonl");
      if (existsSync(f)) copyFileSync(f, join(OUT, `mem-${run}.jsonl`));
      for (const h of readdirSync(join(project.paths.agents, run)).filter((x) => x.endsWith(".heapsnapshot"))) {
        copyFileSync(join(project.paths.agents, run, h), join(OUT, `${run}-${h}`));
      }
    }
    const report = {
      mode: MODE,
      minutes: SOAK_MS / 60_000,
      thread_runs: threadRuns,
      threads_used: runsOf.size,
      total_rss_max_mb: Math.round(peakTotal / 1024),
      child_rss_max_mb: Math.round(peakChild / 1024),
      out: OUT,
    };
    console.log(`S18MEM ${JSON.stringify(report)}`);
    writeFileSync(join(OUT, "report.json"), JSON.stringify(report));
    if (kind !== "idle") expect(threadRuns).toBeGreaterThan(0);
    db.close();
  });
});
