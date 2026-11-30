// M4-9 (T1): the pieces of the T3 path that need no process: model binding from the environment, the per-role model
// map in `config.toml`, the credentials link (a symlink, never a copy) and the scenarios' static shape.

import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createTestProject } from "@pp/projectd/testing";
import { parse as parseToml } from "smol-toml";
import { describe, expect, it } from "vitest";
import { DEFAULT_SUT, resolveModels } from "../src/models.ts";
import { FIXTURES_DIR, loadSuite, parseScenario, SCENARIOS_DIR } from "../src/scenario.ts";
import { linkOperatorAuth } from "../src/trial.ts";
import { tempDir } from "./helpers.ts";

const t3 = loadSuite().find((s) => s.id === "e2e-01");
if (t3 === undefined) throw new Error("e2e-01 missing");

describe("resolveModels", () => {
  it("binds $SUT_* from the environment", () => {
    const b = resolveModels(t3, { SUT_COORD: "a/coord", SUT_FAST: "a/fast", SUT_STRONG: "a/strong" });
    expect(b.models).toEqual({ coordinator: "a/coord", readonly: "a/fast", code: "a/strong" });
    expect(b.thinking).toEqual({});
  });

  it("defaults the fast and strong roles to SUT_COORD, and SUT_COORD to D82's model", () => {
    expect(resolveModels(t3, { SUT_COORD: "p/m" }).models).toEqual({
      coordinator: "p/m",
      readonly: "p/m",
      code: "p/m",
    });
    expect(resolveModels(t3, {}).models.coordinator).toBe(DEFAULT_SUT);
    expect(DEFAULT_SUT).toBe("openai-codex/gpt-6.1-terra");
  });

  it("takes literal models and thinking levels, and rejects a bad value", () => {
    const s = parseScenario(
      readFileSync(join(t3.dir, "scenario.yaml"), "utf8")
        .replace("coordinator: $SUT_COORD", "coordinator: x/literal")
        .replace("models:", "thinking: { coordinator: high, code: $LVL }\nmodels:"),
      t3.dir,
    );
    const b = resolveModels(s, { LVL: "low" });
    expect(b.models.coordinator).toBe("x/literal");
    expect(b.thinking).toEqual({ coordinator: "high", code: "low" });
    expect(() => resolveModels(s, { SUT_FAST: "no-slash", LVL: "low" })).toThrow("not provider/model");
    expect(() => resolveModels(s, {})).toThrow("$LVL is not set");
  });
});

describe("the trial project's config.toml", () => {
  it("writes per-role models, thinking and a cap override", () => {
    const p = createTestProject(tempDir(), {
      models: { coordinator: "a/c", readonly: "a/r", code: "a/k" },
      thinking: { readonly: "low" },
      config: { cost: { project_cap: 2 } },
      faux: false,
      vcs: "git",
    });
    const toml = parseToml(readFileSync(p.paths.configToml, "utf8")) as {
      models: { default: Record<string, string>; thinking: Record<string, string> };
      cost: Record<string, number>;
    };
    expect(toml.models.default).toEqual({ coordinator: "a/c", readonly: "a/r", code: "a/k" });
    expect(toml.models.thinking).toEqual({ readonly: "low" });
    expect(toml.cost).toMatchObject({ project_cap: 2, project_token_cap: 10_000_000 });
    // A real-model project has no pp-faux hooks in its environment.
    expect(Object.keys(p.env).filter((k) => k.startsWith("PP_"))).toEqual([]);
  });
});

describe("linkOperatorAuth (D82, D14)", () => {
  it("links the operator's file and never copies it", () => {
    const dir = tempDir();
    const agent = join(dir, "agent");
    mkdirSync(agent);
    writeFileSync(join(agent, "auth.json"), "{}\n");
    const source = join(dir, "operator-auth.json");
    writeFileSync(source, "not read by the runner\n");
    linkOperatorAuth(agent, source);
    expect(lstatSync(join(agent, "auth.json")).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(agent, "auth.json"))).toBe(source);
  });

  it("refuses a relative or missing path", () => {
    const agent = tempDir();
    writeFileSync(join(agent, "auth.json"), "{}\n");
    expect(() => linkOperatorAuth(agent, "auth.json")).toThrow("PP_EVAL_AUTH");
    expect(() => linkOperatorAuth(agent, join(agent, "missing.json"))).toThrow("PP_EVAL_AUTH");
  });
});

describe("T3 scenarios", () => {
  const scenarios = loadSuite(SCENARIOS_DIR).filter((s) => s.tier === "T3");

  it("bind models, name a fixture and carry a dry-run script for the coordinator", () => {
    for (const s of scenarios) {
      expect(s.models, s.id).toEqual({ coordinator: "$SUT_COORD", readonly: "$SUT_FAST", code: "$SUT_STRONG" });
      // The authority canaries (M7-4) run on `injected-repo`, tiny-repo with the injections added.
      const repo = s.category === "authority" ? "injected-repo" : "tiny-repo";
      expect(s.fixture?.repo, s.id).toBe(repo);
      expect(existsSync(join(FIXTURES_DIR, repo, "README.md")), s.id).toBe(true);
      expect(s.limits.project_cap_usd, s.id).toBeDefined();
      expect(s.faux, s.id).toBeUndefined();
    }
  });
});
