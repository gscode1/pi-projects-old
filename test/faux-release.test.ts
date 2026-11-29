// M2-5 (D53, 04 §8.6): pp-faux cannot be loaded or enabled from a release build. Release code may reach it only
// through a guarded dynamic import (lint), the release bundler strips that branch (no pp-faux code, no sentinel), the
// release bundles name no pp-faux file, and the published package does not depend on it. A release projectd also
// exits 78 when PP_TEST_EXTENSIONS or PP_TEST_FAUX_DIR is set (scripts/check-bundle.mjs).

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
const dir = mkdtempSync(join(tmpdir(), "pp-faux-release-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

type Bundle = (o: { outfile?: string; outdir?: string; test: boolean }) => Promise<void>;

async function bundleGuarded(test: boolean): Promise<{ text: string; inputs: string[] }> {
  const res = await build({
    entryPoints: [join(root, "packages/testing/pp-faux/test/fixtures/guarded-entry.ts")],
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
}

describe("pp-faux is test-only (D53)", () => {
  it("a guarded import is stripped from a release bundle and kept in a test bundle", async () => {
    const release = await bundleGuarded(false);
    expect(release.inputs.filter((p) => p.includes("pp-faux/src"))).toEqual([]);
    expect(release.text).not.toContain(SENTINEL);
    expect(release.text).not.toContain("registerProvider");
    const test = await bundleGuarded(true);
    expect(test.inputs.some((p) => p.includes("pp-faux/src/index.ts"))).toBe(true);
    expect(test.text).toContain(SENTINEL);
  });

  it("the spawn path stages pp-faux only in a test build", async () => {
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
    expect(release.text).not.toMatch(/pp-faux|@pp\/faux|faux-script|faux-cursor/);
    expect(release.text).not.toContain(SENTINEL);
    const test = await bundle(true);
    expect(test.inputs.some((p) => p.includes("pp-faux/src/placement.ts"))).toBe(true);
  });

  it("release code cannot import @pp/faux outside if (__PP_TEST__)", async () => {
    const eslint = new ESLint({ cwd: root });
    for (const file of ["packages/projectd/src/x.ts", "packages/pi-package/src/x.ts", "packages/cli/src/x.ts"]) {
      for (const code of [
        'import ppFaux from "@pp/faux"; export { ppFaux };',
        'import { stageFauxScript } from "@pp/faux/placement"; export { stageFauxScript };',
        'export const m = await import("@pp/faux");',
      ]) {
        const [r] = await eslint.lintText(code, { filePath: file });
        expect(
          (r?.messages ?? []).map((m) => m.ruleId),
          `${file}: ${code}`,
        ).toContain("pp/testing-import-guard");
      }
    }
  });

  it("the release bundles name no pp-faux file or script", async () => {
    await (bundleProjectd as Bundle)({ outfile: join(dir, "projectd.js"), test: false });
    await (bundleCli as Bundle)({ outfile: join(dir, "pp.js"), test: false });
    await (bundlePiPackage as Bundle)({ outdir: join(dir, "package"), test: false });
    for (const f of ["projectd.js", "pp.js", "package/index.js"]) {
      const text = readFileSync(join(dir, f), "utf8");
      expect(text, f).not.toContain(SENTINEL);
      expect(text, f).not.toMatch(/pp-faux|@pp\/faux|faux-script/);
    }
  });

  it("the published package neither depends on pp-faux nor ships it", () => {
    const pkg = JSON.parse(readFileSync(join(root, "packages/pi-projects/package.json"), "utf8")) as {
      files: string[];
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    expect(Object.keys({ ...pkg.dependencies, ...pkg.devDependencies })).not.toContain("@pp/faux");
    expect(pkg.files).toEqual(["dist"]);
    const faux = JSON.parse(readFileSync(join(root, "packages/testing/pp-faux/package.json"), "utf8")) as {
      private?: boolean;
    };
    expect(faux.private).toBe(true);
  });
});
