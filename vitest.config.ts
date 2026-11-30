import { readFileSync } from "node:fs";
import { defineConfig } from "vitest/config";

const pkg = JSON.parse(readFileSync(new URL("./packages/pi-projects/package.json", import.meta.url), "utf8")) as {
  version: string;
};

export default defineConfig({
  define: { __PP_TEST__: "true", __PP_PKG_VERSION__: JSON.stringify(pkg.version) },
  test: {
    // `--changed` (PR CI, D285) reruns everything when one of these moves: they change every test, not one module.
    forceRerunTriggers: [
      "**/package.json/**",
      "**/vitest.config.*/**",
      "**/pnpm-lock.yaml/**",
      "**/tsconfig*.json/**",
      "**/test/setup/**",
      "**/scripts/**",
    ],
    projects: [
      {
        extends: true,
        test: {
          // T1 (06 §2): FakeBackend + fake clock, every commit, < 2 min in total (scripts/run-t1.mjs).
          name: "t1",
          include: [
            "packages/*/test/**/*.test.ts",
            "packages/testing/*/test/**/*.test.ts",
            "evals/test/**/*.test.ts",
            "test/**/*.test.ts",
          ],
          exclude: ["**/node_modules/**", "**/*.t2.test.ts", "**/*.t3.test.ts"],
          testTimeout: 10_000,
          hookTimeout: 60_000,
          globalSetup: ["test/setup/test-build.ts"],
        },
      },
      {
        extends: true,
        test: {
          // T2 (06 §2): real pi 1.7.0 children over the pp-faux provider, no real model calls (`pnpm test:t2`).
          name: "t2",
          include: ["packages/**/test/**/*.t2.test.ts", "evals/test/**/*.t2.test.ts"],
          exclude: ["**/node_modules/**"],
          // M-INV after every test (06 §3, M5-6).
          setupFiles: ["packages/projectd/test/m-inv-setup.ts"],
          testTimeout: 60_000,
          hookTimeout: 60_000,
          globalSetup: ["test/setup/test-build.ts"],
        },
      },
      {
        extends: true,
        test: {
          // T3 (06 §2): real models, by hand or nightly, never in `pnpm check` (`pnpm eval:t3`, which needs
          // PP_EVAL_AUTH). Each trial sets its own timeout from the scenario's `limits.wall_min`.
          name: "t3",
          include: ["evals/test/**/*.t3.test.ts"],
          exclude: ["**/node_modules/**"],
          testTimeout: 30 * 60_000,
          hookTimeout: 60_000,
          globalSetup: ["test/setup/test-build.ts"],
        },
      },
    ],
  },
});
