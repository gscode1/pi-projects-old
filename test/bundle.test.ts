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

  it("every testing module carries the sentinel", () => {
    const testingDirs = readdirSync(join(ROOT as string, "packages"))
      .map((p) => join(ROOT as string, "packages", p, "src", "testing"))
      .filter((d) => statSync(d, { throwIfNoEntry: false })?.isDirectory());
    const files = testingDirs.flatMap((d) => readdirSync(d).map((f) => join(d, f)));
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) expect(readFileSync(f, "utf8"), f).toContain(SENTINEL);
  });
});
