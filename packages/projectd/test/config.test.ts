import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_KEYS, REMOVED_KEYS } from "@pp/protocol";
import { describe, expect, it } from "vitest";
import { ConfigError, defaultsSnapshot, loadConfig } from "../src/config/load.ts";
import { NO_PRICES, stubPriceTable } from "../src/config/prices.ts";
import { tempDir } from "./helpers.ts";

const PRICED = stubPriceTable({
  "anthropic/model-a": { input: 3, output: 15 },
  "free/zero": { input: 0, output: 0 },
});
const MODELS = {
  "models.default.coordinator": "anthropic/model-a",
  "models.default.readonly": "anthropic/model-a",
  "models.default.code": "anthropic/model-a",
};

function settingsOf(values: Record<string, unknown>) {
  return Object.entries(values).map(([key, v]) => ({ key, value: JSON.stringify(v) }));
}

function issuesOf(fn: () => unknown) {
  try {
    fn();
  } catch (e) {
    if (e instanceof ConfigError) return e.issues;
    throw e;
  }
  return [];
}

/** Every key of the 04 §6 table, with `{a,b}` and `/ .suffix` notation expanded. */
function docKeys(): string[] {
  const doc = readFileSync(new URL("../../../docs/design/04-interfaces.md", import.meta.url), "utf8");
  const section = doc.slice(doc.indexOf("## 6. Configuration"), doc.indexOf("## 7. Errors"));
  const keys: string[] = [];
  for (const line of section.split("\n")) {
    const cell = line.split("|")[1]?.trim() ?? "";
    if (!cell.startsWith("`") || cell.startsWith("`Key")) continue;
    const parts = [...cell.matchAll(/`([^`]+)`/g)].map((m) => m[1] ?? "");
    const first = parts[0] ?? "";
    const parent = first.slice(0, first.lastIndexOf("."));
    for (const p of parts) {
      const full = p.startsWith(".") ? parent + p : p;
      const brace = /\{([^}]+)\}/.exec(full);
      if (brace === null) keys.push(full);
      else for (const alt of (brace[1] ?? "").split(",")) keys.push(full.replace(brace[0], alt));
    }
  }
  return keys.sort();
}

describe("config (04 §6)", () => {
  it("the key table matches the 04 §6 table exactly", () => {
    const keys = docKeys();
    expect(keys.length).toBeGreaterThan(90);
    expect(Object.keys(CONFIG_KEYS).sort()).toEqual(keys);
    expect(Object.keys(defaultsSnapshot())).toEqual(keys);
  });

  it("applies precedence: defaults → global → project → settings → env → flags", () => {
    const dir = tempDir();
    const globalFile = join(dir, "global.toml");
    const projectFile = join(dir, "project.toml");
    writeFileSync(globalFile, `[threads]\nmax_running = 3\nstarts_per_24h = 10\n[log]\nlevel = "warn"\n`);
    writeFileSync(projectFile, `[threads]\nmax_running = 4\n[digest]\nwindow = "1m"\n`);
    const cfg = loadConfig({
      globalFile,
      projectFile,
      settings: settingsOf({ ...MODELS, "digest.window": "2m" }),
      env: { PP_LOG_LEVEL: "error", PP_OTHER: "ignored" },
      flags: { "log.level": "debug" },
      prices: PRICED,
    });
    expect(cfg.number("threads.max_running")).toBe(4);
    expect(cfg.sourceOf("threads.max_running")).toBe("project");
    expect(cfg.number("threads.starts_per_24h")).toBe(10);
    expect(cfg.string("digest.window")).toBe("2m");
    expect(cfg.durationMs("digest.window")).toBe(120_000);
    expect(cfg.string("log.level")).toBe("debug");
    expect(cfg.sourceOf("log.level")).toBe("flag");
    expect(cfg.number("events.dead_after_attempts")).toBe(5);
    expect(cfg.sizeBytes("threads.repo_context_max")).toBe(32 * 1024);
    expect(cfg.get("models.allowed.code")).toEqual(["anthropic/model-a"]);
    expect(cfg.sourceOf("models.allowed.code")).toBe("derived");
  });

  it("a missing file is fine; invalid TOML, unknown keys and bad values are named", () => {
    const dir = tempDir();
    const projectFile = join(dir, "p.toml");
    expect(() => loadConfig({ projectFile, settings: settingsOf(MODELS), prices: PRICED })).not.toThrow();

    writeFileSync(projectFile, "[threads\n");
    expect(issuesOf(() => loadConfig({ projectFile, settings: settingsOf(MODELS), prices: PRICED }))[0]).toMatchObject({
      where: projectFile,
      key: "(file)",
    });

    writeFileSync(projectFile, `[limits.code]\nidle_bse = "5m"\nper_tool = 5\n[nonsense]\nx = 1\n`);
    const issues = issuesOf(() => loadConfig({ projectFile, settings: settingsOf(MODELS), prices: PRICED }));
    expect(issues.map((i) => [i.where, i.key])).toEqual([
      [projectFile, "limits.code.idle_bse"],
      [projectFile, "limits.code.per_tool"],
      [projectFile, "nonsense.x"],
    ]);
    expect(issues[0]?.reason).toBe("unknown key; did you mean limits.code.idle_base?");
    expect(issues[2]?.reason).toBe("unknown key");
  });

  it("merges limits.idle_factor field by field and rejects unknown levels", () => {
    const cfg = loadConfig({ settings: settingsOf({ ...MODELS, "limits.idle_factor": { high: 3 } }), prices: PRICED });
    expect(cfg.get("limits.idle_factor")).toEqual({ off: 1, minimal: 1, low: 1, medium: 1, high: 3, xhigh: 2 });
    const issues = issuesOf(() =>
      loadConfig({ settings: settingsOf({ ...MODELS, "limits.idle_factor": { turbo: 2 } }), prices: PRICED }),
    );
    expect(issues.map((i) => i.key)).toEqual(["limits.idle_factor"]);
  });

  it("requires the model map (set by pp init)", () => {
    const issues = issuesOf(() => loadConfig({ prices: PRICED }));
    expect(issues.map((i) => i.key)).toEqual([
      "models.default.coordinator",
      "models.default.readonly",
      "models.default.code",
    ]);
  });

  it("loads an unpriced or $0 model with no token caps (D275), and derives the reserve from a set token cap", () => {
    for (const model of ["unknown/model", "free/zero"]) {
      const settings = settingsOf({ ...MODELS, "models.default.code": model });
      expect(() => loadConfig({ settings, prices: PRICED })).not.toThrow();
    }
    // With token caps set, the operator reserve defaults to 5 % of the project token cap (D72).
    const capped = settingsOf({
      ...MODELS,
      "models.default.code": "unknown/model",
      "cost.project_token_cap": 2_000_000,
      "cost.thread_token_cap": 500_000,
    });
    const cfg = loadConfig({ settings: capped, prices: NO_PRICES });
    expect(cfg.number("cost.operator_reserve_tokens")).toBe(100_000);
  });

  it("takes the literal none for every cap and for the starts budget, and defaults to it (D275, D276)", () => {
    const cfg = loadConfig({ settings: settingsOf(MODELS), prices: PRICED });
    for (const k of [
      "cost.project_cap",
      "cost.thread_cap",
      "cost.project_token_cap",
      "cost.thread_token_cap",
      "threads.starts_per_24h",
    ]) {
      expect(cfg.get(k)).toBe("none");
    }
    expect(cfg.get("cost.operator_reserve_tokens")).toBeUndefined();
    expect(cfg.number("threads.max_running")).toBe(10);
    const set = loadConfig({
      settings: settingsOf({ ...MODELS, "cost.project_cap": 3, "threads.starts_per_24h": 7 }),
      prices: PRICED,
    });
    expect(set.number("cost.project_cap")).toBe(3);
    expect(set.number("threads.starts_per_24h")).toBe(7);
    for (const bad of ["unlimited", "None", -1]) {
      expect(
        issuesOf(() => loadConfig({ settings: settingsOf({ ...MODELS, "cost.thread_cap": bad }), prices: PRICED })),
      ).toHaveLength(1);
    }
    // The schema minimum of max_running stays 1 (D276).
    expect(
      issuesOf(() => loadConfig({ settings: settingsOf({ ...MODELS, "threads.max_running": 0 }), prices: PRICED })),
    ).toHaveLength(1);
  });

  it("checks the cross-field rules", () => {
    const issues = issuesOf(() =>
      loadConfig({
        settings: settingsOf({
          ...MODELS,
          "limits.readonly.checkpoint_lead": "5h",
          "cost.project_cap": 10,
          "cost.thread_cap": 30,
          "coordinator.degraded_window": "40m",
        }),
        prices: PRICED,
      }),
    );
    expect(issues.map((i) => i.key)).toEqual([
      "limits.readonly.checkpoint_lead",
      "cost.thread_cap",
      "coordinator.degraded_window",
    ]);
    // D279: the degraded window must exceed two run deadlines (default 20m), so 41m passes and 40m does not.
    expect(() =>
      loadConfig({ settings: settingsOf({ ...MODELS, "coordinator.degraded_window": "41m" }), prices: PRICED }),
    ).not.toThrow();
    // D275: with no project cap the thread cap has nothing to be compared with.
    expect(() =>
      loadConfig({ settings: settingsOf({ ...MODELS, "cost.thread_cap": 30 }), prices: PRICED }),
    ).not.toThrow();
  });

  it("has the D278 bash keys: stuck_after 10m, stuck_cpu 3s, max_timeout 2h", () => {
    const cfg = loadConfig({ settings: settingsOf(MODELS), prices: PRICED });
    expect([cfg.string("bash.stuck_after"), cfg.string("bash.stuck_cpu"), cfg.string("bash.max_timeout")]).toEqual([
      "10m",
      "3s",
      "2h",
    ]);
  });
});

describe("removed keys (D281)", () => {
  it("a removed key in a project file or a settings row is ignored with one warning naming the decision", () => {
    const dir = tempDir();
    const projectFile = join(dir, "config.toml");
    writeFileSync(projectFile, "[deliver]\npush = true\n");
    const cfg = loadConfig({
      projectFile,
      settings: [...settingsOf(MODELS), ...settingsOf({ "deliver.push": true })],
      prices: PRICED,
    });
    expect(cfg.warnings).toHaveLength(2);
    expect(cfg.warnings.every((w) => w.includes("D280") && w.includes("deliver.push"))).toBe(true);
    expect(() => cfg.get("deliver.push")).toThrow(RangeError);
    expect(loadConfig({ settings: settingsOf(MODELS), prices: PRICED }).warnings).toEqual([]);
  });

  it("bash.default_timeout is ignored with a warning that names D278, in a file and in settings", () => {
    const dir = tempDir();
    const projectFile = join(dir, "config.toml");
    writeFileSync(projectFile, '[bash]\ndefault_timeout = "30m"\n[threads]\nmax_running = 3\n');
    const cfg = loadConfig({
      projectFile,
      settings: [...settingsOf(MODELS), ...settingsOf({ "bash.default_timeout": "20m" })],
      prices: PRICED,
    });
    expect(cfg.number("threads.max_running")).toBe(3);
    expect(cfg.warnings).toHaveLength(2);
    expect(cfg.warnings.every((w) => w.includes("D278") && w.includes("bash.default_timeout"))).toBe(true);
    expect(() => cfg.get("bash.default_timeout")).toThrow(RangeError);
    expect(Object.keys(REMOVED_KEYS)).toContain("bash.default_timeout");
  });

  it("an unknown key is still an error", () => {
    expect(
      issuesOf(() => loadConfig({ settings: settingsOf({ ...MODELS, "deliver.pushh": true }), prices: PRICED })),
    ).toHaveLength(1);
  });
});
