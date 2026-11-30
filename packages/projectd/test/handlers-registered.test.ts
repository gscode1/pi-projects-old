// M4-9 (T1), D77: all 18 role-tool handlers exist by the M4 gate. The tool lists of 03 §2.3/04 §1.2 (`ROLE_TOOLS`) are
// compared with what the production wiring registers (the coordinator's `handlers` map and the thread scheduler's
// handler table), so a tool whose lane never landed answers `E_UNAVAILABLE` here as a failing test, not in a real run.

import { ROLE_TOOLS, TOOL_NAMES, type ToolName } from "@pp/protocol";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/load.ts";
import { PI_CATALOG_PRICES } from "../src/config/pi-catalog.ts";
import { Logger } from "../src/log/logger.ts";
import { Operations } from "../src/ops/operations.ts";
import { FakeChildHost } from "../src/testing/fake-child-host.ts";
import { FakeWorkspaceProvider } from "../src/testing/fake-workspace-provider.ts";
import { ShellRegistry } from "../src/agent/shells.ts";
import { FakeBackend } from "../src/testing/fake-backend.ts";
import { reportRunEnd } from "../src/thread/report/outcomes.ts";
import { ThreadScheduler } from "../src/thread/scheduler.ts";
import { threadWorkspaceHooks } from "../src/thread/workspace-hooks.ts";
import { BUILD, PI_PIN, PKG_VERSION } from "../src/version.ts";
import { WorkspaceService } from "../src/workspace/service.ts";
import { startCoordinator } from "./coord-harness.ts";
import { tempDir } from "./helpers.ts";
import { threadStore } from "./thread-fixture.ts";

const sorted = (names: readonly ToolName[]) => [...names].sort();

describe("D77: every role tool has a handler", () => {
  it("there are 18 tools, each reachable by at least one role", () => {
    expect(TOOL_NAMES).toHaveLength(18);
    const reachable = new Set([...ROLE_TOOLS.coordinator, ...ROLE_TOOLS.readonly, ...ROLE_TOOLS.code]);
    expect(sorted([...reachable])).toEqual(sorted(TOOL_NAMES));
  });

  it("the coordinator registers every tool of its allowlist", async () => {
    const h = await startCoordinator({ steps: [] }, "", {
      threadTools: (s) => ({
        workspace: new WorkspaceService({
          db: s.db,
          txns: s.txns,
          ops: s.ops,
          clock: s.clock,
          ids: s.ids,
          provider: new FakeWorkspaceProvider({ root: s.project.repo, worktreesDir: tempDir("pp-wt-"), vcs: "none" }),
          hooks: threadWorkspaceHooks({
            clock: s.clock,
            ids: s.ids,
            config: loadConfig({ projectFile: s.project.paths.configToml, prices: PI_CATALOG_PRICES, env: {} }),
            onReady: () => undefined,
          }),
          limits: () => ({ snapshotMaxFiles: 1000, snapshotMaxBytes: 1 << 26 }),
        }),
        threads: () => undefined,
      }),
    });
    const missing = ROLE_TOOLS.coordinator.filter((t) => !h.actor.registeredTools().includes(t));
    expect(missing, "coordinator tools with no handler (they answer E_UNAVAILABLE)").toEqual([]);
  });

  it("the thread scheduler registers every readonly and code tool", () => {
    const s = threadStore();
    const host = new FakeChildHost(s.clock);
    const log = new Logger({ clock: s.clock, level: "warn", sinks: [], pid: 1, bootId: "b", component: "test" });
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
      ops: new Operations({ txns: s.txns, clock: s.clock, ids: s.ids }),
      webFetch: { limits: () => ({ maxBytes: 1, timeoutMs: 1, maxRedirects: 0 }) },
      runEnd: reportRunEnd({ config: s.config }),
      onOutbound: () => undefined,
      log,
    });
    const registered = sched.registeredTools();
    for (const role of ["readonly", "code"] as const) {
      const missing = ROLE_TOOLS[role].filter((t) => !registered.includes(t));
      expect(missing, `${role} tools with no handler (they answer E_UNAVAILABLE)`).toEqual([]);
    }
  });
});
