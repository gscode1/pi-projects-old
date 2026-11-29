// M5-5 FS-16 (T1, 06 §2.2): disk full outside SQLite is never a silent loss. The thread admission is covered here
// (`admit:after_txn1:enospc` strands a committed `launching` run), the effects of a worktree add and a snapshot as
// provider failures that end in a failed op and a post; `files_put` has its real-daemon case in
// `recover-faults.t2.test.ts`.

import { afterEach, describe, expect, it } from "vitest";
import type { HandshakeResult } from "../src/agent/handshake.ts";
import { ShellRegistry } from "../src/agent/shells.ts";
import { FaultDriver } from "../src/fault/driver.ts";
import { installFaultDriver } from "../src/fault/index.ts";
import { parseFaultSpec } from "../src/fault/spec.ts";
import { enqueueEvent } from "../src/inbox/events.ts";
import { Logger } from "../src/log/logger.ts";
import { Operations } from "../src/ops/operations.ts";
import { FakeBackend } from "../src/testing/fake-backend.ts";
import { FakeChildHost } from "../src/testing/fake-child-host.ts";
import { FakeWorkspaceProvider } from "../src/testing/fake-workspace-provider.ts";
import { reportRunEnd } from "../src/thread/report/outcomes.ts";
import { ThreadScheduler } from "../src/thread/scheduler.ts";
import { ThreadTools } from "../src/thread/tools.ts";
import { BUILD, PI_PIN, PKG_VERSION } from "../src/version.ts";
import { errnoOf } from "./fs16-errno.ts";
import { threadStore } from "./thread-fixture.ts";
import { wsStore } from "./workspace-fixture.ts";

afterEach(() => installFaultDriver(undefined));

const WEB_FETCH = { limits: () => ({ maxBytes: 1, timeoutMs: 1, maxRedirects: 0 }) };
const OK: HandshakeResult = { ok: true, hello: {} as never, ready: { active_tools: [], tools: [] } };

describe("FS-16: thread admission when the disk is full", () => {
  it.each(Array.from({ length: 10 }, (_, i) => i + 1))(
    "admit:after_txn1:enospc releases the stranded run, posts once, and the next admission starts the thread, %i/10",
    async () => {
      const s = threadStore();
      const host = new FakeChildHost(s.clock);
      const log = new Logger({ clock: s.clock, level: "error", sinks: [], pid: 1, bootId: "b", component: "t" });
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
        makeBackend: () => new FakeBackend(s.clock),
        expect: { pkgVersion: PKG_VERSION, piVersion: PI_PIN, build: BUILD },
        shells: new ShellRegistry({ db: s.db, txns: s.txns, clock: s.clock, host }),
        tools: new ThreadTools({ webFetch: WEB_FETCH }),
        ops: new Operations({ txns: s.txns, clock: s.clock, ids: s.ids }),
        webFetch: WEB_FETCH,
        runEnd: reportRunEnd({ config: s.config }),
        onOutbound: () => undefined,
        log,
        sleep: () => Promise.resolve(),
        handshake: () => Promise.resolve(OK),
      });
      const t = s.thread(1, { state: "queued", workspace: { kind: "none", status: "active" } });
      s.txns.tx("thread_start", (db) =>
        enqueueEvent({ db, clock: s.clock, ids: s.ids }, { kind: "brief", target: "t1", payload: { text: "go" } }),
      );
      installFaultDriver(new FaultDriver(parseFaultSpec("admit:after_txn1:enospc")));

      sched.kick();
      await sched.drain();

      const runs = () =>
        s.db.prepare("SELECT run_state, proc_status, end_cause FROM thread_runs ORDER BY started_at, id").all();
      expect(runs()).toEqual([{ run_state: "ended", proc_status: "never_started", end_cause: "spawn_failed" }]);
      expect(s.state(t).state).toBe("ready");
      expect(s.state(t).ready_at).toBeGreaterThan(s.clock.wallMs());
      const notices = () =>
        (s.db.prepare("SELECT text FROM messages WHERE dir = 'out'").all() as { text: string }[]).map((m) => m.text);
      expect(notices()).toEqual([expect.stringContaining("ENOSPC")]);
      // No slot is held by the failed admission.
      expect(s.db.prepare("SELECT count(*) AS n FROM thread_runs WHERE run_state <> 'ended'").get()).toEqual({ n: 0 });

      // The fault fired once; when `ready_at` passes the thread is admitted and starts.
      s.clock.advance(10_000);
      sched.kick();
      await sched.drain();
      for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
      expect(s.state(t).state).toBe("running");
      expect(runs()).toHaveLength(2);
      expect(notices()).toHaveLength(1);
    },
  );
});

describe("FS-16: a worktree add or a snapshot that hits ENOSPC", () => {
  it("worktree_create: the op fails, the thread fails (T30) and the operator is told", async () => {
    const p = new FakeWorkspaceProvider({ root: "/proj", worktreesDir: "/data/wt", vcs: "git" });
    const s = wsStore(p, { root: "/proj" });
    const pl = await p.inspect({ threadId: "t1", type: "code", title: "task" }, {});
    const { threadId } = s.start(1, pl);
    p.prepare = () => Promise.reject(errnoOf("ENOSPC", "git worktree add"));
    expect(await s.svc.create(threadId)).toBe("failed");
    expect(s.failed).toEqual([{ threadId, error: expect.stringContaining("ENOSPC") }]);
    expect(s.row(threadId)).toMatchObject({ status: "creating" });
  });

  it("worktree_snapshot: the op fails and says so; the worktree is left as it is", async () => {
    const p = new FakeWorkspaceProvider({ root: "/proj", worktreesDir: "/data/wt", vcs: "git" });
    const s = wsStore(p, { root: "/proj" });
    const pl = await p.inspect({ threadId: "t1", type: "code", title: "task" }, {});
    const { threadId } = s.start(1, pl);
    expect(await s.svc.create(threadId)).toBe("active");
    s.setState(threadId, "done");
    const { snapshotOpId } = s.txns.tx("run_end", (db) => s.svc.terminal(db, threadId));
    p.snapshot = () => Promise.reject(errnoOf("ENOSPC", "git commit"));
    await s.svc.snapshot(threadId);
    expect(s.op(snapshotOpId ?? "")).toMatchObject({ status: "failed", error: expect.stringContaining("ENOSPC") });
    expect(p.worktrees.has(pl.cwd)).toBe(true);
  });
});
