// The T1 rig of the thread actor tests: ThreadScheduler over FakeChildHost + FakeBackend with a fake clock. The launch
// guard is stood in for (its own tests cover it); everything after it is the production path.

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { HandshakeResult } from "../src/agent/handshake.ts";
import { ShellRegistry } from "../src/agent/shells.ts";
import { enqueueEvent } from "../src/inbox/events.ts";
import { Logger } from "../src/log/logger.ts";
import { Operations } from "../src/ops/operations.ts";
import { FakeBackend } from "../src/testing/fake-backend.ts";
import { FakeChildHost } from "../src/testing/fake-child-host.ts";
import { reportRunEnd } from "../src/thread/report/outcomes.ts";
import type { RunEndPolicy } from "../src/thread/run-end.ts";
import { ThreadScheduler } from "../src/thread/scheduler.ts";
import { ThreadTools } from "../src/thread/tools.ts";
import { BUILD, PI_PIN, PKG_VERSION } from "../src/version.ts";
import { type ThreadStore, threadStore } from "./thread-fixture.ts";

export const WEB_FETCH = { limits: () => ({ maxBytes: 1, timeoutMs: 1, maxRedirects: 0 }) };

export const OK: HandshakeResult = {
  ok: true,
  hello: {} as never,
  ready: { active_tools: [], tools: [] },
};

export interface Rig {
  s: ThreadStore;
  host: FakeChildHost;
  /** The shell registry the actors answer `shell_start` through (D70 tests register groups here). */
  shells: ShellRegistry;
  sched: ThreadScheduler;
  backends: Map<string, FakeBackend>;
  /** The backend of the thread's current child run. */
  backend(tid: string): FakeBackend;
  /** Drains the scheduler and the actors until nothing moves. */
  settle(): Promise<void>;
  runs(tid: string): { run_state: string; proc_status: string; end_cause: string | null }[];
  brief(tid: string, text?: string): string;
}

export function rig(
  o: {
    toml?: string;
    config?: Record<string, unknown>;
    handshake?: () => HandshakeResult | Promise<HandshakeResult>;
    runEnd?: RunEndPolicy;
    onBackend?: (b: FakeBackend) => void;
  } = {},
): Rig {
  const s = threadStore({
    ...(o.toml === undefined ? {} : { toml: o.toml }),
    ...(o.config === undefined ? {} : { config: o.config }),
  });
  const host = new FakeChildHost(s.clock);
  const backends = new Map<string, FakeBackend>();
  const log = new Logger({ clock: s.clock, level: "warn", sinks: [], pid: 1, bootId: "b", component: "test" });
  const shells = new ShellRegistry({ db: s.db, txns: s.txns, clock: s.clock, host });
  const sched = new ThreadScheduler({
    db: s.db,
    txns: s.txns,
    clock: s.clock,
    ids: s.ids,
    config: s.config,
    host,
    paths: s.project.paths,
    bootId: s.bootId,
    spawn: {
      piAgentDir: s.project.piAgentDir,
      ppPackage: "/nonexistent/pkg.js",
      processEnv: s.project.env,
      auth: { authSource: "auth.json" },
    },
    makeBackend: (_res, runId) => {
      mkdirSync(s.project.paths.logs, { recursive: true });
      const b = new FakeBackend(s.clock, { rpcLog: join(s.project.paths.logs, `rpc-${runId}.jsonl`) });
      b.state = { ...b.state, sessionFile: `/sessions/${runId}.jsonl` };
      backends.set(runId, b);
      o.onBackend?.(b);
      return b;
    },
    expect: { pkgVersion: PKG_VERSION, piVersion: PI_PIN, build: BUILD },
    shells,
    tools: new ThreadTools({ webFetch: WEB_FETCH }),
    ops: new Operations({ txns: s.txns, clock: s.clock, ids: s.ids }),
    webFetch: WEB_FETCH,
    runEnd: o.runEnd ?? reportRunEnd({ config: s.config }),
    onOutbound: () => undefined,
    log,
    sleep: () => Promise.resolve(),
    handshake: () => Promise.resolve(o.handshake?.() ?? OK),
  });
  const r: Rig = {
    s,
    host,
    shells,
    sched,
    backends,
    backend(tid) {
      const run = (s.db.prepare("SELECT current_run_id AS r FROM threads WHERE id = ?").get(tid) as { r: string }).r;
      const b = backends.get(run);
      if (b === undefined) throw new Error(`no backend for ${tid}`);
      return b;
    },
    async settle() {
      for (let i = 0; i < 20; i++) {
        await sched.drain();
        await new Promise((res) => setImmediate(res));
      }
    },
    runs: (tid) =>
      s.db
        .prepare(
          "SELECT run_state, proc_status, end_cause FROM thread_runs WHERE thread_id = ? ORDER BY started_at, id",
        )
        .all(tid) as ReturnType<Rig["runs"]>,
    brief(tid, text = "do the thing") {
      const seq = Number(tid.slice(1));
      return s.txns.tx("thread_start", (db) =>
        enqueueEvent({ db, clock: s.clock, ids: s.ids }, { kind: "brief", target: `t${seq}`, payload: { text } }),
      );
    },
  };
  return r;
}
