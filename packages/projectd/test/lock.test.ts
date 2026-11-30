// M1-5: the instance lock (02 §6.2, D25). S16 (real processes, kill -9) is in lock.t2.test.ts.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

describe("lock file guard (02 §6.2 condition 2)", () => {
  it("no code other than src/store/lock.ts names projectd.lock", () => {
    const root = new URL("../../../", import.meta.url).pathname;
    const skip = new Set(["node_modules", "dist", ".git", "docs", "test"]);
    const walk = (dir: string): string[] =>
      readdirSync(dir).flatMap((name) => {
        if (skip.has(name)) return [];
        const p = join(dir, name);
        return statSync(p).isDirectory() ? walk(p) : [p];
      });
    const hits = walk(root)
      .filter((f) => /\.(ts|js|mjs|cjs|json|sql)$/.test(f))
      .filter((f) => readFileSync(f, "utf8").includes("projectd.lock"))
      .map((f) => relative(root, f));
    expect(hits).toEqual(["packages/projectd/src/store/lock.ts"]);
  });
});
