import js from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";
import pp from "./eslint-rules/index.js";

export default tseslint.config(
  {
    ignores: ["**/node_modules/**", "**/dist/**", "**/.test-build/**", "docs/**"],
  },
  js.configs.recommended,
  ...tseslint.configs.strict,
  {
    languageOptions: { globals: { ...globals.node }, ecmaVersion: 2023, sourceType: "module" },
    plugins: { pp },
    rules: {
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/consistent-type-imports": "error",
    },
  },
  {
    // Spike probe harness, not shipped: `!` marks a value the probe has just waited for; a wrong one fails the probe run.
    files: ["tools/probes/**/*.ts"],
    rules: { "@typescript-eslint/no-non-null-assertion": "off" },
  },
  {
    // 04 §8.1: projectd reads time only through Clock; the pi package and the CLI use real time (D60).
    files: ["packages/projectd/**/*.ts"],
    ignores: ["packages/projectd/src/clock/**"],
    rules: { "pp/no-direct-time": "error" },
  },
  {
    // 04 §8.6: test hooks live under src/testing/** and are reachable only inside `if (__PP_TEST__)`.
    files: ["packages/*/src/**/*.ts"],
    ignores: ["packages/*/src/testing/**"],
    rules: { "pp/testing-import-guard": "error" },
  },
  {
    // Plan §5: children reach the state dir only through the agent channel, never through the filesystem.
    files: ["packages/pi-package/src/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: ["fs", "node:fs", "fs/promises", "node:fs/promises"].map((name) => ({
            name,
            message: "The pi package reaches the store and files only through the agent channel (AGENTS.md).",
          })),
        },
      ],
    },
  },
);
