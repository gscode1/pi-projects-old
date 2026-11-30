// M8-2 (T1): the cost checks of `pp doctor` (01 §7, D7, D275). The other doctor checks are M9-1.

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigError, loadConfig, NO_PRICES, stubPriceTable } from "@pp/projectd";
import { describe, expect, it } from "vitest";
import { authTypes, costChecks } from "../src/commands/doctor.ts";

const MODELS = '[models.default]\ncoordinator = "x/m"\nreadonly = "x/m"\ncode = "x/m"\n';
const CAPS = "[cost]\nproject_token_cap = 1000\nthread_token_cap = 100\n";

async function config(toml: string, prices = NO_PRICES) {
  const f = join(mkdtempSync(join(tmpdir(), "pp-doctor-")), "config.toml");
  writeFileSync(f, toml);
  try {
    return loadConfig({ projectFile: f, prices, env: {} });
  } catch (e) {
    if (e instanceof ConfigError) return e;
    throw e;
  }
}

describe("pp doctor: cost checks", () => {
  it("warns that no spending limit is set, with the unpriced note (D275)", async () => {
    const c = await config(MODELS);
    expect(c).not.toBeInstanceOf(ConfigError);
    const checks = costChecks({ config: c, prices: NO_PRICES, auth: new Map() });
    const limit = checks.find((x) => x.name === "cost_limit");
    expect(limit).toMatchObject({ status: "warn" });
    expect(limit?.detail).toContain("No spending limit is set.");
    expect(limit?.detail).toContain("pp config set cost.project_cap <USD per 24 h>");
    expect(limit?.detail).toContain("This model has no price, so dollars read $0; use `cost.project_token_cap`.");
    expect(checks.find((x) => x.name === "unpriced_models")).toMatchObject({ status: "ok" });
  });

  it("is quiet about the limit once a cap is set, and warns when a dollar cap meets an unpriced model", async () => {
    const withTokens = costChecks({ config: await config(MODELS + CAPS), prices: NO_PRICES, auth: new Map() });
    expect(withTokens.find((c) => c.name === "cost_limit")).toMatchObject({ status: "ok" });
    expect(withTokens.find((c) => c.name === "unpriced_models")?.detail).toContain("token caps enforce");
    const dollars = costChecks({
      config: await config(MODELS + "[cost]\nproject_cap = 5\n"),
      prices: NO_PRICES,
      auth: new Map(),
    });
    expect(dollars.find((c) => c.name === "cost_limit")).toMatchObject({ status: "ok" });
    expect(dollars.find((c) => c.name === "unpriced_models")).toMatchObject({ status: "warn" });
    const prices = stubPriceTable({ "x/m": { input: 1, output: 2 } });
    const priced = costChecks({ config: await config(MODELS, prices), prices, auth: new Map() });
    expect(priced.find((c) => c.name === "unpriced_models")).toMatchObject({ status: "ok" });
    expect(priced.find((c) => c.name === "cost_limit")?.detail).not.toContain("no price");
  });

  it("D274: lists what a code thread's shell can reach, names only", async () => {
    const c = await config(MODELS + CAPS + '[threads]\nbash_env_passthrough = ["GH_TOKEN"]\n');
    const check = costChecks({ config: c, prices: NO_PRICES, auth: new Map() }).find(
      (x) => x.name === "thread_credentials",
    );
    expect(check).toMatchObject({ status: "ok" });
    expect(check?.detail).toContain("ssh agent on");
    expect(check?.detail).toContain("env passed: GH_TOKEN");
  });

  it("still reports a config that does not load", async () => {
    const c = await config('[models.default]\ncoordinator = "x/m"\n');
    expect(c).toBeInstanceOf(ConfigError);
    expect(costChecks({ config: c, prices: NO_PRICES, auth: new Map() })[0]).toMatchObject({
      name: "config",
      status: "fail",
    });
  });

  it("warns on a subscription login for a mapped provider, and never reads a credential", async () => {
    const auth = authTypes(
      JSON.stringify({
        x: { type: "oauth", access: "SECRET", refresh: "SECRET" },
        y: { type: "api_key", key: "SECRET" },
      }),
    );
    expect([...auth]).toEqual([
      ["x", "oauth"],
      ["y", "api_key"],
    ]);
    const checks = costChecks({ config: await config(MODELS + CAPS), prices: NO_PRICES, auth });
    const sub = checks.find((c) => c.name === "subscription_login");
    expect(sub).toMatchObject({ status: "warn" });
    expect(sub?.detail).toContain("notional");
    expect(JSON.stringify(checks)).not.toContain("SECRET");
    const apiKey = costChecks({
      config: await config(MODELS + CAPS),
      prices: NO_PRICES,
      auth: new Map([["x", "api_key"]]),
    });
    expect(apiKey.find((c) => c.name === "subscription_login")).toMatchObject({ status: "ok" });
  });

  it("ignores a malformed auth.json", () => {
    expect(authTypes("not json").size).toBe(0);
    expect(authTypes("[1]").size).toBe(0);
  });
});
