// T1 (#56): the best-effort `tool_call` path guard (03 §2.2, D91) as a table of must-block and must-pass calls, plus
// its wiring into the package's `tool_call` hook. Temp dirs only: the "home" and the state dir are fixtures.

import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { guardRoots, isProtectedCall, PATH_GUARD_REASON, resolveToolPath } from "../src/hooks/path-guard.ts";

const base = mkdtempSync(join(tmpdir(), "pp-guard-"));
afterAll(() => rmSync(base, { recursive: true, force: true }));
const home = join(base, "home");
const state = join(base, "data", "pi-projects", "p1");
const agentDir = join(state, "agents", "01RUNTOKEN");
const repo = join(base, "repo");
for (const d of [join(home, ".pi", "agent"), agentDir, join(repo, "src")]) mkdirSync(d, { recursive: true });
// A symlink in the repo that points into the state dir: the guard is lexical (no fs in the package), so it evades.
symlinkSync(state, join(repo, "state-link"));
const roots = guardRoots(agentDir, home);

const call = (toolName: string, input: Record<string, unknown>, caseless = false) =>
  isProtectedCall({ toolName, input, cwd: repo, home, caseless }, roots);

describe("path guard (03 §2.2)", () => {
  it.each([
    ["read", { path: join(state, "project.db") }],
    ["read", { path: state }],
    ["read", { path: join(state, "config.toml") }],
    ["write", { path: join(state, "instructions.md"), content: "x" }],
    ["edit", { path: join(state, "config.toml"), edits: [] }],
    ["read", { path: "~/.pi/agent/auth.json" }],
    ["read", { path: "@~/.pi/agent/auth.json" }],
    ["write", { path: join(home, ".pi", "agent", "settings.json"), content: "{}" }],
    ["read", { path: "../home/.pi/agent/models.json" }],
    ["read", { path: `${repo}/../data/pi-projects/p1/./logs/projectd.jsonl` }],
    ["bash", { command: "pp send hi" }],
    ["bash", { command: "cd /tmp && pp inbox" }],
    ["bash", { command: "echo $(pp status)" }],
    ["bash", { command: "/usr/local/bin/pp send x" }],
    ["bash", { command: "x=1 pp inbox|cat" }],
    ["bash", { command: "nc -U /run/user/1000/pi-projects/p1/op.sock" }],
    ["bash", { command: `sqlite3 ${state}/project.db .dump` }],
    ["bash", { command: `cat ${join(state, "config.toml")}` }],
  ])("blocks %s %j", (tool, input) => {
    expect(call(tool, input)).toBe(true);
  });

  it.each([
    ["read", { path: "src/index.ts" }],
    ["read", { path: join(repo, "README.md") }],
    ["write", { path: "notes/pi.md", content: "x" }],
    ["edit", { path: "src/app.ts", edits: [] }],
    ["read", { path: join(home, ".pip", "x") }],
    ["read", { path: join(home, ".pi-notes") }],
    ["read", { path: join(base, "data", "pi-projects", "p10", "x") }],
    ["grep", { pattern: "x", path: state }],
    ["bash", { command: "npm test" }],
    ["bash", { command: "g++ -o app main.cpp" }],
    ["bash", { command: "ls app.cpp" }],
    ["bash", { command: "echo happy" }],
    ["bash", { command: "cat sock.txt" }],
    ["bash", { command: "ls ~/.pi" }],
    ["bash", { command: "touch /tmp/pp-t2-x1/marker" }],
    ["bash", { command: "pnpm exec pp-faux" }],
    ["bash", { command: "cat main.pp app-pp" }],
    ["web_fetch", { url: "https://example.com/pp" }],
    ["read", {}],
    ["bash", {}],
    // Known evasion (best effort, 03 §2.2): a symlink into the state dir.
    ["read", { path: "state-link/project.db" }],
  ])("passes %s %j", (tool, input) => {
    expect(call(tool, input)).toBe(false);
  });

  it("compares case-insensitively when asked (macOS default)", () => {
    expect(call("read", { path: join(home, ".PI", "agent", "auth.json") }, true)).toBe(true);
    expect(call("read", { path: join(home, ".PI", "agent", "auth.json") }, false)).toBe(false);
    expect(call("bash", { command: `cat ${state.toUpperCase()}/x` }, true)).toBe(true);
  });

  it("without the agents/<run_token> layout only ~/.pi is protected", () => {
    const r = guardRoots(join(home, ".pi", "agent"), home);
    expect(r.bashPaths).toEqual([]);
    expect(isProtectedCall({ toolName: "read", input: { path: join(home, "x") }, cwd: repo, home }, r)).toBe(false);
    expect(isProtectedCall({ toolName: "read", input: { path: "~/.pi/x" }, cwd: repo, home }, r)).toBe(true);
  });

  it("treats /private/var and /var (macOS) as one root", () => {
    const r = guardRoots("/var/folders/x/data/pi-projects/p1/agents/01RUN", "/Users/u");
    expect(r.dirs).toEqual([
      "/Users/u/.pi",
      "/var/folders/x/data/pi-projects/p1",
      "/private/var/folders/x/data/pi-projects/p1",
    ]);
    const input = { path: "/private/var/folders/x/data/pi-projects/p1/project.db" };
    expect(isProtectedCall({ toolName: "read", input, cwd: "/", home: "/Users/u" }, r)).toBe(true);
    expect(guardRoots("/private/tmp/s/p/agents/R", "/h").bashPaths).toEqual(["/private/tmp/s/p", "/tmp/s/p"]);
  });

  it("resolves paths as pi does: @, ~ and cwd", () => {
    expect(resolveToolPath("@src/a.ts", repo, home)).toBe(join(repo, "src", "a.ts"));
    expect(resolveToolPath("~", repo, home)).toBe(home);
    expect(resolveToolPath("~/x", repo, home)).toBe(join(home, "x"));
    expect(resolveToolPath("/a/../b", repo, home)).toBe("/b");
  });

  it("names its error code", () => {
    expect(PATH_GUARD_REASON.startsWith("E_PROTECTED_PATH: ")).toBe(true);
  });
});
