// M8-5 (D53, D232, 04 §8.6): pp-chaos cannot be loaded or enabled from a release build, as pp-faux cannot. The spawn path
// reaches it only through a guarded dynamic import, the release bundler strips that branch, no release bundle names a
// pp-chaos file, release code cannot import it outside `if (__PP_TEST__)`, and a release projectd exits 78 when
// PP_TEST_CHAOS_DIR is set (scripts/check-bundle.mjs).

import { build } from "esbuild";
import { ESLint } from "eslint";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
// @ts-expect-error -- plain ESM build script without type declarations
import { bundleCli, bundlePiPackage, bundleProjectd, ROOT } from "../scripts/bundle.mjs";

const SENTINEL = "__pp_test_sentinel__";
const root = ROOT as string;
const dir = mkdtempSync(join(tmpdir(), "pp-chaos-release-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

type Bundle = (o: { outfile?: string; outdir?: string; test: boolean }) => Promise<void>;

describe("pp-chaos is test-only (D53)", () => {
  it("the spawn path stages pp-chaos only in a test build", async () => {
    const bundle = async (test: boolean) => {
      const res = await build({
        entryPoints: [join(root, "packages/projectd/src/host/spawn-spec.ts")],
        bundle: true,
        write: false,
        metafile: true,
        platform: "node",
        format: "esm",
        target: "node22",
        external: ["@earendil-works/*"],
        define: { __PP_TEST__: String(test) },
        logLevel: "silent",
      });
      return { text: res.outputFiles.map((f) => f.text).join("\n"), inputs: Object.keys(res.metafile.inputs) };
    };
    const release = await bundle(false);
    expect(release.text).not.toMatch(/pp-chaos|@pp\/chaos|chaos-plan|chaos-state/);
    expect(release.text).not.toContain(SENTINEL);
    const test = await bundle(true);
    expect(test.inputs.some((p) => p.includes("pp-chaos/src/placement.ts"))).toBe(true);
  });

  it("release code cannot import @pp/chaos outside if (__PP_TEST__)", async () => {
    const eslint = new ESLint({ cwd: root });
    for (const file of ["packages/projectd/src/x.ts", "packages/pi-package/src/x.ts", "packages/cli/src/x.ts"]) {
      for (const code of [
        'import ppChaos from "@pp/chaos"; export { ppChaos };',
        'import { stageChaosPlan } from "@pp/chaos/placement"; export { stageChaosPlan };',
        'export const m = await import("@pp/chaos/proxy");',
      ]) {
        const [r] = await eslint.lintText(code, { filePath: file });
        expect(
          (r?.messages ?? []).map((m) => m.ruleId),
          `${file}: ${code}`,
        ).toContain("pp/testing-import-guard");
      }
    }
  });

  it("the release bundles name no pp-chaos file or plan", async () => {
    await (bundleProjectd as Bundle)({ outfile: join(dir, "projectd.js"), test: false });
    await (bundleCli as Bundle)({ outfile: join(dir, "pp.js"), test: false });
    await (bundlePiPackage as Bundle)({ outdir: join(dir, "package"), test: false });
    for (const f of ["projectd.js", "pp.js", "package/index.js"]) {
      const text = readFileSync(join(dir, f), "utf8");
      expect(text, f).not.toContain(SENTINEL);
      expect(text, f).not.toMatch(/pp-chaos|@pp\/chaos|chaos-plan|chaos-state/);
    }
  });

  it("the published package neither depends on pp-chaos nor ships it", () => {
    const pkg = JSON.parse(readFileSync(join(root, "packages/pi-projects/package.json"), "utf8")) as {
      files: string[];
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    expect(Object.keys({ ...pkg.dependencies, ...pkg.devDependencies })).not.toContain("@pp/chaos");
    expect(pkg.files).toEqual(["dist"]);
    const chaos = JSON.parse(readFileSync(join(root, "packages/testing/pp-chaos/package.json"), "utf8")) as {
      private?: boolean;
    };
    expect(chaos.private).toBe(true);
  });
});
