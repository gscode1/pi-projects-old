// M1-3 / M1-8: the custom lint rules (plan §5) fail on planted violations and pass where allowed.

import { ESLint } from "eslint";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const cwd = fileURLToPath(new URL("..", import.meta.url));
const eslint = new ESLint({ cwd });

async function ruleIds(code: string, filePath: string): Promise<string[]> {
  const [result] = await eslint.lintText(code, { filePath });
  return (result?.messages ?? []).map((m) => m.ruleId ?? m.message);
}

describe("no direct time reads in packages/projectd/** outside clock/ (04 §8.1)", () => {
  const planted = [
    "export const t = Date.now();",
    "export const t = performance.now();",
    "export const t = new Date();",
    "export const t = process.hrtime.bigint();",
    "export const t = Date();",
  ];

  it("fails on a planted read in projectd source and tests", async () => {
    for (const code of planted) {
      expect(await ruleIds(code, "packages/projectd/src/watchdog/x.ts")).toEqual(["pp/no-direct-time"]);
    }
    expect(await ruleIds(planted[0] ?? "", "packages/projectd/test/x.test.ts")).toEqual(["pp/no-direct-time"]);
  });

  it("passes in projectd/src/clock, the pi package and the CLI, and for non-reads", async () => {
    for (const file of ["packages/projectd/src/clock/x.ts", "packages/pi-package/src/x.ts", "packages/cli/src/x.ts"]) {
      expect(await ruleIds(planted[0] ?? "", file)).toEqual([]);
    }
    const ok =
      "export const a = new Date(0); export const b = Date.parse('2026-01-01'); export const c = Date.UTC(2026, 0);";
    expect(await ruleIds(ok, "packages/projectd/src/x.ts")).toEqual([]);
  });
});

describe("testing modules only inside if (__PP_TEST__) (04 §8.6)", () => {
  it("rejects static and unguarded imports of testing modules", async () => {
    const file = "packages/projectd/src/main2.ts";
    expect(await ruleIds('import { FakeClock } from "./testing/clock.ts"; export { FakeClock };', file)).toEqual([
      "pp/testing-import-guard",
    ]);
    expect(await ruleIds('export * from "./testing/index.ts";', file)).toEqual(["pp/testing-import-guard"]);
    expect(await ruleIds('export const m = await import("./testing/hooks.ts");', file)).toEqual([
      "pp/testing-import-guard",
    ]);
    expect(await ruleIds('if (!__PP_TEST__) { await import("./testing/hooks.ts"); }', file)).toEqual([
      "pp/testing-import-guard",
    ]);
  });

  it("accepts a dynamic import inside if (__PP_TEST__), and any import from tests or testing/ itself", async () => {
    expect(
      await ruleIds(
        'if (__PP_TEST__) { const m = await import("./testing/hooks.ts"); void m; }',
        "packages/projectd/src/a.ts",
      ),
    ).toEqual([]);
    const stat = 'import { FakeClock } from "../src/testing/clock.ts"; export { FakeClock };';
    expect(await ruleIds(stat, "packages/projectd/test/a.test.ts")).toEqual([]);
    expect(
      await ruleIds(
        'import { testModule } from "./sentinel.ts"; void testModule;',
        "packages/projectd/src/testing/a.ts",
      ),
    ).toEqual([]);
  });
});

describe("the pi package has no fs access (plan §5)", () => {
  it("rejects fs imports in packages/pi-package", async () => {
    expect(
      await ruleIds('import { readFileSync } from "node:fs"; void readFileSync;', "packages/pi-package/src/a.ts"),
    ).toEqual(["no-restricted-imports"]);
  });
});
