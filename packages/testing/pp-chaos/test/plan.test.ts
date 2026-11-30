// pp-chaos plan, placement and counters (D232), T1: no pi child.
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { bump, PLAN_FILE, readCounters, STATE_FILE, stageChaosPlan, statePathOf } from "../src/placement.ts";
import { parsePlan, providerAction, toolMatches, withoutProviderRules } from "../src/plan.ts";

const dirs: string[] = [];
const temp = () => {
  const d = mkdtempSync(join(tmpdir(), "pp-chaos-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("parsePlan", () => {
  it("accepts provider and tool rules and keeps only the fields given", () => {
    expect(
      parsePlan({
        rules: [
          { provider: "error", at: 3, times: 4, status: 503 },
          { provider: "hang", at: 2 },
          { tool: "bash", action: "hang", at: 1 },
          { tool: "*", action: "kill", at: 2, phase: "after" },
        ],
      }),
    ).toEqual({
      rules: [
        { provider: "error", at: 3, times: 4, status: 503 },
        { provider: "hang", at: 2 },
        { tool: "bash", action: "hang", at: 1 },
        { tool: "*", action: "kill", at: 2, phase: "after" },
      ],
    });
  });

  it.each([
    [{}, "expected {rules"],
    [{ rules: [{}] }, "expected a provider or tool rule"],
    [{ rules: [{ provider: "slow", at: 1 }] }, "hang or error"],
    [{ rules: [{ provider: "hang", at: 0 }] }, "request number"],
    [{ rules: [{ provider: "hang", at: 1, status: 500 }] }, "only for error"],
    [{ rules: [{ provider: "error", at: 1, status: 200 }] }, "HTTP error status"],
    [{ rules: [{ tool: "bash", action: "sleep", at: 1 }] }, "hang or kill"],
    [{ rules: [{ tool: "bash", action: "hang", at: 1, phase: "after" }] }, "always before"],
    [{ rules: [{ tool: "bash", action: "kill", at: 1, extra: 1 }] }, "unknown field extra"],
  ])("rejects %j", (raw, message) => {
    expect(() => parsePlan(raw)).toThrow(message);
  });
});

describe("rules", () => {
  const plan = parsePlan({
    rules: [
      { provider: "hang", at: 2 },
      { provider: "error", at: 4, times: 2 },
      { tool: "bash", action: "kill", at: 1 },
    ],
  });

  it("a provider rule covers `times` consecutive requests from `at`; the default error is 503", () => {
    const seen = [1, 2, 3, 4, 5, 6].map((n) => providerAction(plan, n));
    expect(seen).toEqual([
      undefined,
      { action: "hang" },
      undefined,
      { action: "error", status: 503 },
      { action: "error", status: 503 },
      undefined,
    ]);
  });

  it("tool names match exactly or by *, and a dry run drops the provider rules", () => {
    expect(toolMatches({ tool: "*" }, "read")).toBe(true);
    expect(toolMatches({ tool: "bash" }, "bash")).toBe(true);
    expect(toolMatches({ tool: "bash" }, "read")).toBe(false);
    expect(withoutProviderRules(plan).rules).toEqual([{ tool: "bash", action: "kill", at: 1 }]);
  });
});

describe("placement", () => {
  it("stages the owner's plan and links the counters, which outlive the agent dir", () => {
    const chaosDir = temp();
    const stateDir = temp();
    writeFileSync(join(chaosDir, "t1.json"), JSON.stringify({ rules: [{ tool: "bash", action: "hang", at: 1 }] }));
    const stage = (run: string) => {
      const agentDir = join(temp(), run);
      mkdirSync(agentDir);
      return { agentDir, staged: stageChaosPlan({ chaosDir, stateDir, owner: "t1", agentDir }) };
    };
    const first = stage("run-1");
    expect(first.staged).toBe(true);
    expect(JSON.parse(readFileSync(join(first.agentDir, PLAN_FILE), "utf8"))).toEqual({
      rules: [{ tool: "bash", action: "hang", at: 1 }],
    });
    expect(lstatSync(join(first.agentDir, STATE_FILE)).isSymbolicLink()).toBe(true);
    expect(bump(join(first.agentDir, STATE_FILE), "tool:0")).toBe(1);
    expect(bump(join(first.agentDir, STATE_FILE), "tool:0")).toBe(2);

    // A respawn gets a fresh agent dir and the same counters.
    const second = stage("run-2");
    expect(readCounters(join(second.agentDir, STATE_FILE))).toEqual({ "tool:0": 2 });
    expect(readCounters(statePathOf(stateDir, "t1"))).toEqual({ "tool:0": 2 });
  });

  it("stages nothing for an owner without a plan", () => {
    const agentDir = temp();
    expect(stageChaosPlan({ chaosDir: temp(), stateDir: temp(), owner: "coordinator", agentDir })).toBe(false);
    expect(existsSync(join(agentDir, PLAN_FILE))).toBe(false);
  });
});
