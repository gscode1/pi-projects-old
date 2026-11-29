// M1-8: the release build carries no testing module (04 §8.6, D53); the test build does, so the check is not vacuous.

import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
// @ts-expect-error -- plain ESM build script without type declarations
import { bundleProjectd, ROOT } from "../scripts/bundle.mjs";

const SENTINEL = "__pp_test_sentinel__";
const dir = mkdtempSync(join(tmpdir(), "pp-bundle-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const build = bundleProjectd as (o: { outfile: string; test: boolean }) => Promise<void>;
const count = (file: string) => readFileSync(file, "utf8").split(SENTINEL).length - 1;

describe("__PP_TEST__ dead-code elimination", () => {
  it("release bundle has 0 sentinels; test bundle has them", async () => {
    await build({ outfile: join(dir, "release.js"), test: false });
    await build({ outfile: join(dir, "test.js"), test: true });
    expect(count(join(dir, "release.js"))).toBe(0);
    expect(count(join(dir, "test.js"))).toBeGreaterThan(0);
  });

  it("fault points compile to nothing in a release build (M5-8, D53)", async () => {
    // The test bundle was built by the test above; build again so this test stands alone.
    await build({ outfile: join(dir, "release-f.js"), test: false });
    await build({ outfile: join(dir, "test-f.js"), test: true });
    const release = readFileSync(join(dir, "release-f.js"), "utf8");
    const testBuild = readFileSync(join(dir, "test-f.js"), "utf8");
    // esbuild keeps an `if (false)` body when it does not minify; what must be gone is the driver and the parser.
    for (const marker of ["class FaultDriver", "class FaultSpecError", "injected fault", "SQLITE_FULL: "]) {
      expect(release, marker).not.toContain(marker);
    }
    const calls = release.split("\n").filter((l) => /\bfault\d*\.(at|beforeStoreWrite)\(/.test(l));
    expect(calls.length).toBeGreaterThan(0);
    for (const l of calls) expect(l.trim(), l).toMatch(/^if \(false\) /);
    for (const marker of ["FaultDriver", "injected fault"]) expect(testBuild, marker).toContain(marker);
  });

  it("every testing module carries the sentinel", () => {
    const testingDirs = readdirSync(join(ROOT as string, "packages"))
      .map((p) => join(ROOT as string, "packages", p, "src", "testing"))
      .filter((d) => statSync(d, { throwIfNoEntry: false })?.isDirectory());
    const files = testingDirs.flatMap((d) => readdirSync(d).map((f) => join(d, f)));
    expect(files.length).toBeGreaterThan(0);
    // The fault driver and parser live beside the release-safe `fault/index.ts`, so they are named here (M5-8).
    files.push(join(ROOT as string, "packages/projectd/src/fault/driver.ts"));
    files.push(join(ROOT as string, "packages/projectd/src/fault/spec.ts"));
    for (const f of files) expect(readFileSync(f, "utf8"), f).toContain(SENTINEL);
  });
});
