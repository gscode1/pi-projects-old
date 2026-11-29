// M4-7 T1: the scenario format (06 §4.1) loads and validates, every scenario in evals/scenarios loads, and the
// reliability statistics of 06 §5.2.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadScenario, loadSuite, parseScenario } from "../src/scenario.ts";
import { passAt1, passHatK } from "../src/stats.ts";
import { tempDir } from "./helpers.ts";

/** A scenario dir named `id` with a one-step coordinator script. */
function scenarioDir(id = "dd-01-status"): string {
  const dir = join(tempDir(), id);
  mkdirSync(join(dir, "faux"), { recursive: true });
  writeFileSync(join(dir, "faux", "coordinator.json"), JSON.stringify({ steps: [{ kind: "text", text: "hi" }] }));
  return dir;
}

const T2 = `
id: dd-01-status
category: delegate_or_do
tier: T2
split: dev
faux: { coordinator: faux/coordinator.json }
limits: { wall_min: 2 }
config: { digest: { window: "2s" } }
operator:
  mode: scripted
  turns:
    - say: "what's the status?"
labels: { delegate: direct }
expect:
  - no_thread_started: true
  - reply_contains_any: ["status"]
judge: [M-RQ]
`;

describe("scenario format", () => {
  it("parses a T2 scenario with its faux scripts", () => {
    const dir = scenarioDir();
    const s = parseScenario(T2, dir);
    expect(s).toEqual({
      id: "dd-01-status",
      dir,
      category: "delegate_or_do",
      tier: "T2",
      split: "dev",
      faux: { coordinator: { steps: [{ kind: "text", text: "hi" }] } },
      limits: { wall_min: 2 },
      config: { digest: { window: "2s" } },
      operator: { mode: "scripted", turns: [{ say: "what's the status?" }] },
      labels: { delegate: "direct" },
      expect: [{ no_thread_started: true }, { reply_contains_any: ["status"] }],
      judge: ["M-RQ"],
    });
  });

  it("parses 06 §4.1's T3 example shape: fixture, model bindings, reactive rules, sql", () => {
    const dir = scenarioDir("dd-07-small-lookup");
    const s = parseScenario(
      `
id: dd-07-small-lookup
category: delegate_or_do
tier: T3
split: holdout
fixture: { repo: fixtures/payments-api@v3, instructions: fixtures/instr/short.md, memory: fixtures/mem/basic.json }
models: { coordinator: $SUT_COORD, readonly: $SUT_FAST, code: $SUT_STRONG }
limits: { project_cap_usd: 2.0, wall_min: 15 }
operator:
  mode: scripted
  turns:
    - say: "what's the default branch and who last touched the CI config?"
    - on: decision_card
      answer: recommended
labels: { delegate: direct }
expect:
  - sql: "select count(*)=1 from messages where dir='out' and kind in ('outcome','info')"
  - no_thread_started: true
  - reply_contains_any: ["main"]
judge: [M-RQ]
skip: "needs fixtures (M6-7)"
`,
      dir,
    );
    expect(s.models).toEqual({ coordinator: "$SUT_COORD", readonly: "$SUT_FAST", code: "$SUT_STRONG" });
    expect(s.limits).toEqual({ project_cap_usd: 2, wall_min: 15 });
    expect(s.operator.turns[1]).toEqual({ on: "decision_card", answer: "recommended" });
    expect(s.skip).toBe("needs fixtures (M6-7)");
  });

  it("rejects a bad scenario, naming the file and field", () => {
    const dir = scenarioDir();
    const bad = (from: string, to: string) => () => parseScenario(T2.replace(from, to), dir);
    expect(bad("id: dd-01-status", "id: other")).toThrow(
      "dd-01-status/scenario.yaml.id: other differs from its directory",
    );
    expect(bad("tier: T2", "tier: T9")).toThrow("scenario.yaml.tier: expected one of T2, T3, T4");
    expect(bad("category: delegate_or_do", "category: misc")).toThrow("scenario.yaml.category: expected one of");
    expect(bad("split: dev", "split: train")).toThrow("scenario.yaml.split");
    expect(bad("limits: { wall_min: 2 }", "limits: {}")).toThrow("scenario.yaml.limits: expected {wall_min > 0");
    expect(bad("faux: { coordinator: faux/coordinator.json }", "faux: { coordinator: faux/none.json }")).toThrow(
      "scenario.yaml.faux.coordinator: faux/none.json does not exist",
    );
    expect(bad("faux: { coordinator: faux/coordinator.json }", "faux: { t0: faux/coordinator.json }")).toThrow(
      "owners are coordinator and t<seq>",
    );
    expect(bad("faux: { coordinator: faux/coordinator.json }", "faux: { coordinator: ../x.json }")).toThrow(
      "expected a relative path",
    );
    expect(bad("faux: { coordinator: faux/coordinator.json }\n", "")).toThrow(
      "scenario.yaml.faux: a T2 scenario names its pp-faux scripts",
    );
    expect(bad("tier: T2", "tier: T3")).toThrow("scenario.yaml.faux: only T2 scenarios run on pp-faux scripts");
    expect(bad('    - say: "what\'s the status?"', "    - shout: hi")).toThrow(
      "scenario.yaml.operator.turns[0]: expected {say: <text>}",
    );
    expect(bad("  - no_thread_started: true", "  - no_thread_started: 1")).toThrow(
      "scenario.yaml.expect[0].no_thread_started: expected true",
    );
    expect(bad("judge: [M-RQ]", "judges: [M-RQ]")).toThrow("scenario.yaml: unknown field judges");
    expect(bad("labels: { delegate: direct }", "labels: { delegate: maybe }")).toThrow("scenario.yaml.labels.delegate");
  });

  it("a faux script that pp-faux would refuse fails the load", () => {
    const dir = scenarioDir();
    writeFileSync(join(dir, "faux", "coordinator.json"), JSON.stringify({ steps: [{ kind: "tools", calls: [] }] }));
    expect(() => parseScenario(T2, dir)).toThrow("scenario.yaml.faux.coordinator: pp-faux script step 0");
  });

  it("loadScenario reads scenario.yaml from the directory", () => {
    const dir = scenarioDir();
    writeFileSync(join(dir, "scenario.yaml"), T2);
    expect(loadScenario(dir).id).toBe("dd-01-status");
  });

  it("every scenario in evals/scenarios loads", () => {
    const suite = loadSuite();
    expect(suite.map((s) => s.id)).toContain("loop-01-delegation");
    for (const s of suite) expect(s.expect.length, s.id).toBeGreaterThan(0);
  });
});

describe("pass@1 and pass^k (06 §5.2)", () => {
  it("pass@1 is c/n", () => {
    expect(passAt1(20, 20)).toBe(1);
    expect(passAt1(4, 3)).toBe(0.75);
  });

  it("pass^k is C(c,k)/C(n,k)", () => {
    expect(passHatK(20, 20, 5)).toBe(1);
    expect(passHatK(5, 4, 1)).toBeCloseTo(0.8);
    expect(passHatK(5, 4, 5)).toBe(0);
    // C(8,3)/C(10,3) = 56/120
    expect(passHatK(10, 8, 3)).toBeCloseTo(56 / 120, 12);
    expect(passHatK(10, 2, 3)).toBe(0);
  });

  it("refuses impossible counts", () => {
    expect(() => passAt1(0, 0)).toThrow(RangeError);
    expect(() => passAt1(3, 4)).toThrow(RangeError);
    expect(() => passHatK(3, 3, 4)).toThrow("need 1 <= k <= n");
    expect(() => passHatK(3, 3, 0)).toThrow(RangeError);
  });
});
