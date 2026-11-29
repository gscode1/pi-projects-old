// M4-3 (T2): each coordinator thread tool called by a real pi 1.7.0 coordinator over pp-faux, through the production
// path (`CoordinatorActor` → agent channel → `CoordinatorTools` → the thread-tool handlers) with a `WorkspaceService`
// over `FakeWorkspaceProvider`. Thread children are not admitted here (thread-tools.test.ts covers the runtime side):
// these tests check what the model sees and what the store holds. `thread_start` returns while the worktree add is
// still held (D68).

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type Step, terminal, tool } from "@pp/faux/script";
import { describe, expect, it } from "vitest";
import { FakeWorkspaceProvider } from "../src/testing/fake-workspace-provider.ts";
import { threadWorkspaceHooks } from "../src/thread/workspace-hooks.ts";
import { loadConfig } from "../src/config/load.ts";
import { PI_CATALOG_PRICES } from "../src/config/pi-catalog.ts";
import { WorkspaceService } from "../src/workspace/service.ts";
import type { CreateIntent } from "../src/workspace/types.ts";
import { type CoordHarness, type HarnessStore, startCoordinator } from "./coord-harness.ts";
import { tempDir } from "./helpers.ts";

const reply = (id: string): Step =>
  terminal("reply", { event_ids: "$delivered", text: `done ${id}`, kind: "info" }, id);

class HeldProvider extends FakeWorkspaceProvider {
  private release!: () => void;
  private readonly held = new Promise<void>((r) => (this.release = r));

  open(): void {
    this.release();
  }

  override async prepare(intent: CreateIntent, opId: string): Promise<void> {
    await this.held;
    return super.prepare(intent, opId);
  }
}

interface Wired {
  provider: HeldProvider;
  tasks: Promise<unknown>[];
}

function wiring(w: Partial<Wired> = {}) {
  return (s: HarnessStore) => {
    const provider = new HeldProvider({ root: s.project.repo, worktreesDir: tempDir("pp-wt-"), vcs: "git" });
    w.provider = provider;
    const tasks: Promise<unknown>[] = [];
    w.tasks = tasks;
    const config = loadConfig({ projectFile: s.project.paths.configToml, prices: PI_CATALOG_PRICES, env: {} });
    const workspace = new WorkspaceService({
      db: s.db,
      txns: s.txns,
      ops: s.ops,
      clock: s.clock,
      ids: s.ids,
      provider,
      hooks: threadWorkspaceHooks({ clock: s.clock, ids: s.ids, config }),
      limits: () => ({ snapshotMaxFiles: 1000, snapshotMaxBytes: 1 << 26 }),
    });
    return {
      workspace,
      threads: () => undefined,
      background: (_what: string, p: Promise<unknown>) => void tasks.push(p),
    };
  };
}

function sessionText(h: CoordHarness): string {
  const dir = join(h.project.paths.sessions, "coordinator");
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(".jsonl"))
    .map((f) => readFileSync(join(dir, f), "utf8"))
    .join("");
}

function seedThread(h: CoordHarness, seq: number, state: string, type = "readonly"): void {
  const now = h.clock.wallMs();
  h.db
    .prepare(
      `INSERT INTO threads (id, seq, title, type, brief, state, state_since, deadline_ms, created_at)
     VALUES (?, ?, ?, ?, 'b', ?, ?, 3600000, ?)`,
    )
    .run(`t${seq}`, seq, `thread ${seq}`, type, state, now, now);
  if (type === "readonly") {
    h.db
      .prepare("INSERT INTO workspaces (thread_id, kind, path, status) VALUES (?, 'none', ?, 'active')")
      .run(`t${seq}`, h.project.repo);
  }
}

const state = (h: CoordHarness, tid: string) =>
  (h.db.prepare("SELECT state FROM threads WHERE id = ?").get(tid) as { state: string } | undefined)?.state;

describe("thread tools in a real pi coordinator", () => {
  it("thread_start (both types), thread_list, thread_read, thread_send", { timeout: 60_000 }, async () => {
    const w: Partial<Wired> = {};
    const h = await startCoordinator(
      {
        steps: [
          tool("thread_start", { title: "Read the docs", type: "readonly", brief: "Read them." }, "s1"),
          tool("thread_start", { title: "Fix the parser", type: "code", brief: "Fix it." }, "s2"),
          tool("thread_list", {}, "l1"),
          tool("thread_read", { thread_id: "t2", include_brief: true }, "r1"),
          tool("thread_send", { thread_id: "t1", text: "Also check the index." }, "m1"),
          reply("r0"),
        ],
      },
      "",
      { threadTools: wiring(w) },
    );
    const ev = h.send("look into the parser");
    await h.until(() => h.event(ev).status === "acked" && h.state() === "idle", "reply");
    const provider = w.provider as HeldProvider;
    // The run is over and the worktree add is still held: thread_start returned before it (D68).
    expect(provider.worktrees.size).toBe(0);
    const session = sessionText(h);
    expect(session).not.toContain(`"isError":true`);
    expect(session).toContain('"thread_id":"t1","state":"queued"');
    expect(session).toContain('"kind":"worktree","status":"creating","branch":"pp/t2-fix-the-parser"');
    expect(session).toContain('"brief":"Fix it."');
    expect(h.db.prepare("SELECT id, state, state_cause FROM threads ORDER BY seq").all()).toEqual([
      { id: "t1", state: "queued", state_cause: null },
      { id: "t2", state: "queued", state_cause: "workspace_creating" },
    ]);
    expect(h.db.prepare("SELECT kind, target FROM events WHERE target LIKE 't%' ORDER BY id").all()).toEqual([
      { kind: "brief", target: "t1" },
      { kind: "brief", target: "t2" },
      { kind: "thread_message", target: "t1" },
    ]);
    provider.open();
    await Promise.all(w.tasks ?? []);
    expect(provider.worktrees.size).toBe(1);
    expect(h.db.prepare("SELECT status FROM workspaces WHERE thread_id = 't2'").get()).toEqual({ status: "active" });
    expect(h.db.prepare("SELECT state_cause FROM threads WHERE id = 't2'").get()).toEqual({ state_cause: null });
  });

  it(
    "thread_restart, thread_cancel, thread_close; a terminal thread refuses thread_send",
    { timeout: 60_000 },
    async () => {
      const h = await startCoordinator(
        {
          steps: [
            tool("thread_restart", { thread_id: "t1", reason: "try again" }, "x1"),
            tool("thread_cancel", { thread_id: "t2", reason: "not needed" }, "x2"),
            tool("thread_close", { thread_id: "t2" }, "x3"),
            tool("thread_send", { thread_id: "t2", text: "one more thing" }, "x4"),
            reply("r0"),
          ],
        },
        "",
        { threadTools: wiring() },
      );
      seedThread(h, 1, "waiting_coordinator");
      seedThread(h, 2, "queued");
      const ev = h.send("restart t1, drop t2");
      await h.until(() => h.event(ev).status === "acked" && h.state() === "idle", "reply");
      expect(state(h, "t1")).toBe("ready");
      expect(state(h, "t2")).toBe("closed");
      const session = sessionText(h);
      expect(session).toContain('"thread_id":"t1","state":"ready"');
      expect(session).toContain('"thread_id":"t2","state":"cancelled"');
      expect(session).toContain('"thread_id":"t2","state":"closed"');
      expect(session).toContain('E_STATE: t2 is closed; use thread_start(follows=\\"t2\\")');
      expect(
        h.db.prepare("SELECT tool, status FROM operations WHERE tool LIKE 'thread_%' ORDER BY created_at").all(),
      ).toEqual([
        { tool: "thread_restart", status: "done" },
        { tool: "thread_cancel", status: "done" },
        { tool: "thread_close", status: "done" },
      ]);
    },
  );
});
