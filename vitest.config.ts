import { readFileSync } from "node:fs";
import { defineConfig } from "vitest/config";

const pkg = JSON.parse(readFileSync(new URL("./packages/pi-projects/package.json", import.meta.url), "utf8")) as {
  version: string;
};

export default defineConfig({
  define: { __PP_TEST__: "true", __PP_PKG_VERSION__: JSON.stringify(pkg.version) },
  test: {
    projects: [
      {
        extends: true,
        test: {
          // T1 (06 §2): FakeBackend + fake clock, every commit, < 2 min in total (scripts/run-t1.mjs).
          name: "t1",
          include: ["packages/*/test/**/*.test.ts", "test/**/*.test.ts"],
          testTimeout: 10_000,
          hookTimeout: 60_000,
          globalSetup: ["test/setup/test-build.ts"],
        },
      },
    ],
  },
});
