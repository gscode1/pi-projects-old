// T1 (M3-5): the launch contract check (03 §1.6 checks 3-5) as pure tables, the contract read from a real `buildArgv`
// spec, and the RPC half over FakeBackend. The real-pi tests (S10, S10b, S11) are launch-contract.t2.test.ts.

import type { ReadyPayload } from "@pp/protocol";
import { describe, expect, it } from "vitest";
import { checkLaunch, checkReady, checkState, type LaunchContract, launchContract } from "../src/agent/launch-check.ts";
import type { BackendState } from "../src/backend/types.ts";
import { buildArgv, type LaunchRole, packageToolsFor, ROLE_TOOLS, toolsFor } from "../src/host/launch.ts";
import type { SpawnSpec } from "../src/host/types.ts";
import { FakeClock } from "../src/testing/clock.ts";
import { FakeBackend } from "../src/testing/fake-backend.ts";

const PKG = "/opt/pp/package/index.js";
const FAUX = "/opt/pp/pp-faux/index.js";
const SESSIONS = "/state/p/sessions/threads/th1";

function spec(role: LaunchRole, testExtensions: string[] = []): SpawnSpec {
  return {
    runId: "01RUN",
    role: role === "coordinator" ? "coordinator" : "thread",
    ...(role === "coordinator" ? {} : { threadId: "th1", threadType: role }),
    argv: buildArgv({ role, ppPackage: PKG, testExtensions, agentDir: "/state/p/agents/01RUN", sessionDir: SESSIONS }),
    cwd: "/repo",
    env: {},
    agentDir: "/state/p/agents/01RUN",
    sessionDir: SESSIONS,
  };
}

const contract = (role: LaunchRole): LaunchContract => launchContract(spec(role, [FAUX]), "pp-faux/faux-1");

/** What a correct child of `role` reports. */
function goodReady(role: LaunchRole): ReadyPayload {
  return {
    active_tools: toolsFor(role),
    tools: [
      ...toolsFor(role)
        .filter((t) => !packageToolsFor(role).includes(t))
        .map((name) => ({ name, source: `builtin:${name}` })),
      // pi also registers built-ins that `--tools` leaves inactive.
      { name: "ls", source: "builtin:ls" },
      ...packageToolsFor(role).map((name) => ({ name, source: PKG })),
    ],
  };
}

const STATE: BackendState = { model: "pp-faux/faux-1", isStreaming: false, sessionFile: `${SESSIONS}/a.jsonl` };

describe("launchContract (from the spawn spec's own argv)", () => {
  it("reads --tools, the package and the test extensions", () => {
    const c = launchContract(spec("code", [FAUX, "/t/probe.ts"]), "anthropic/m");
    expect(c).toMatchObject({
      role: "code",
      tools: toolsFor("code"),
      packageSources: [PKG],
      testExtensionSources: [FAUX, "/t/probe.ts"],
      model: "anthropic/m",
      sessionDirs: [SESSIONS],
    });
    expect(launchContract(spec("readonly"), "x/y").testExtensionSources).toEqual([]);
  });

  it("coordinator tools == allowlist: read, grep, find and the coordinator role tools", () => {
    expect(contract("coordinator").tools).toEqual(["read", "grep", "find", ...ROLE_TOOLS.coordinator]);
  });
});

describe("checkReady (checks 3-4)", () => {
  it.each(["coordinator", "readonly", "code"] as const)("passes a correct %s child", (role) => {
    expect(checkReady(goodReady(role), contract(role))).toBeNull();
  });

  const cases: [string, LaunchRole, (r: ReadyPayload) => ReadyPayload, string, RegExp][] = [
    [
      "a missing tool",
      "readonly",
      (r) => ({ ...r, active_tools: r.active_tools.slice(1) }),
      "tools",
      /missing \[read\]/,
    ],
    [
      "an extra tool",
      "readonly",
      (r) => ({ ...r, active_tools: [...r.active_tools, "evil"] }),
      "tools",
      /extra \[evil\]/,
    ],
    ["a duplicate", "readonly", (r) => ({ ...r, active_tools: [...r.active_tools, "read"] }), "tools", /differ/],
    [
      "a foreign tool source, even inactive",
      "coordinator",
      (r) => ({ ...r, tools: [...r.tools, { name: "evil", source: "/repo/.pi/extensions/evil.ts" }] }),
      "tools",
      /evil comes from \/repo/,
    ],
    [
      "pi's built-in bash",
      "code",
      (r) => ({ ...r, tools: r.tools.map((t) => (t.name === "bash" ? { name: "bash", source: "builtin:bash" } : t)) }),
      "bash_source",
      /builtin:bash/,
    ],
    [
      "a test extension's bash",
      "code",
      (r) => ({ ...r, tools: r.tools.map((t) => (t.name === "bash" ? { name: "bash", source: FAUX } : t)) }),
      "bash_source",
      /pp-faux/,
    ],
    [
      "two bash entries",
      "code",
      (r) => ({ ...r, tools: [...r.tools, { name: "bash", source: PKG }] }),
      "bash_source",
      /bash/,
    ],
  ];
  it.each(cases)("rejects %s", (_name, role, edit, reason, detail) => {
    const bad = checkReady(edit(goodReady(role)), contract(role));
    expect(bad?.reason).toBe(reason);
    expect(bad?.detail).toMatch(detail);
  });

  it("enforces the role invariants even when the expected set is wrong", () => {
    const wrong = { ...contract("coordinator"), tools: [...toolsFor("coordinator"), "bash"] };
    const ready = { ...goodReady("coordinator"), active_tools: wrong.tools };
    expect(checkReady(ready, wrong)).toEqual({ reason: "tools", detail: "bash is active in a coordinator child" });
    const mcp = { ...contract("readonly"), tools: [...toolsFor("readonly"), "mcp__srv__x"] };
    expect(checkReady({ ...goodReady("readonly"), active_tools: mcp.tools }, mcp)?.detail).toMatch(/mcp__srv__x/);
  });

  it("a test extension may register tools (declared in PP_TEST_EXTENSIONS)", () => {
    const r = goodReady("readonly");
    expect(checkReady({ ...r, tools: [...r.tools, { name: "probe", source: FAUX }] }, contract("readonly"))).toBeNull();
  });
});

describe("checkState (check 5)", () => {
  const c = contract("code");
  it("passes the exact model, idle, with the session under the session dir and only extension commands", () => {
    expect(checkState(STATE, [{ name: "x", source: "extension" }], c)).toBeNull();
  });
  it.each<[string, BackendState, string]>([
    ["a fallback model (S5)", { ...STATE, model: "pp-faux/other" }, "model"],
    ["no model", { ...STATE, model: null }, "model"],
    ["streaming", { ...STATE, isStreaming: true }, "state"],
    ["no session file", { ...STATE, sessionFile: null }, "state"],
    ["a session elsewhere", { ...STATE, sessionFile: "/state/p/sessions/threads/th10/a.jsonl" }, "state"],
  ])("rejects %s", (_n, state, reason) => {
    expect(checkState(state, [], c)?.reason).toBe(reason);
  });
  it.each(["skill", "prompt"])("rejects a %s command", (source) => {
    expect(checkState(STATE, [{ name: "evil", source }], c)).toEqual({
      reason: "commands",
      detail: `get_commands lists ${source} evil`,
    });
  });
});

describe("checkLaunch (RPC half)", () => {
  it("reads get_state and get_commands after a good ready", async () => {
    const b = new FakeBackend(new FakeClock());
    b.state = STATE;
    expect(await checkLaunch(b, goodReady("code"), contract("code"))).toEqual({ ok: true });
    b.commands = [{ name: "skill:evil", source: "skill" }];
    expect(await checkLaunch(b, goodReady("code"), contract("code"))).toMatchObject({ ok: false, reason: "commands" });
  });

  it("a bad ready fails before any RPC; a failed RPC read is a rejection", async () => {
    const calls: string[] = [];
    const backend = {
      getState: () => (calls.push("state"), Promise.reject(new Error("get_state failed: child exited"))),
      getCommands: () => (calls.push("commands"), Promise.resolve([])),
    };
    const bad = { ...goodReady("code"), active_tools: [] };
    expect(await checkLaunch(backend, bad, contract("code"))).toMatchObject({ ok: false, reason: "tools" });
    expect(calls).toEqual([]);
    expect(await checkLaunch(backend, goodReady("code"), contract("code"))).toEqual({
      ok: false,
      reason: "state",
      detail: "get_state failed: child exited",
    });
  });
});
